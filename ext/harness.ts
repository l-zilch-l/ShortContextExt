/**
 * 上下文治理扩展（阶段 1–5）。
 *
 *   阶段 1  tool_result        准入控制：按 ceiling 精确截断工具结果
 *   阶段 2  context_with_system 删掉系统提示词里的 docs / skills 段
 *   阶段 3  tool_call          过线时拦下工具调用
 *   阶段 4  session_before_compact  自己序列化（含 thinking）+ 自己生成摘要
 *   阶段 5  turn_end           过线时直接写 compaction draft（抢先压，不 abort）
 *
 * 记账不用 pi 的 `getContextUsage()`——它把锚点之后的尾巴按 chars/4 估，
 * 中文/日志低估 30%~70%。这里用 `lib/accounting.js` 自己数（锚点 + 分词表）。
 *
 * 导出形式必须是**默认导出一个函数**（loader.js:507-515）。
 */
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { admitToolResult, narrowerRetryHint } from "./lib/admission.js";
import { countPayloadTokens, countSystemExtras, findCutEntryId, measureContext, messagesBefore } from "./lib/accounting.js";
import { harnessConfigFor, harnessThresholds, loadHarnessConfig } from "./lib/harness-config.js";
import { configureLog, logDebug, logError, logFilePath, logInfo, logWarn, setDebugLogging } from "./lib/log.js";
import { buildSummaryPrompt, clampSummary, contentText, serializeConversation, SUMMARIZATION_SYSTEM_PROMPT } from "./lib/serialize.js";
import { detectPrePattern } from "./lib/pre-detect.js";
import { countToolResultTokens, loadTokenizer, readGgufRanks, setPrePatternOverride } from "./lib/tokenizer.js";
import { isHttpSource, normalizeTokenizerBase, resolveTokenizerUrl, selfCheckTokenizer } from "./lib/tokenizer-http.js";

const TAG = "[harness]";
/** pi 默认的 reserveTokens（docs/04-inherited-facts.md §9）。配置没写时用它兜底。 */
const DEFAULT_RESERVE_TOKENS = 16384;

// ---------------------------------------------------------------------------
// 输出纪律：**不写 stdout/stderr**，日志进文件，界面只弹一次性通知
// ---------------------------------------------------------------------------
/** 已经提示过的 key：同一个问题只弹一次，其余只进日志。 */
const notified = new Set<string>();

function logFileHint(): string {
	const path = logFilePath();
	return path ? `（详见 ${path}）` : "";
}

/**
 * 一次性 UI 提示。
 *
 * 为什么需要：日志改到文件以后，配置错了不会再有 `[harness]` 行打在终端上，
 * 用户需要一个看得见的信号。pi 的 `ui.notify` 由 TUI 自己渲染，不会盖住界面；
 * 但重复弹窗同样烦人，所以按 key 去重（一次进程内同一问题只弹一次）。
 */
function notifyOnce(
	ctx: ExtensionContext | undefined,
	key: string,
	message: string,
	level: "info" | "warning" | "error" = "warning",
): void {
	if (notified.has(key))
		return;
	notified.add(key);
	try {
		if (ctx?.hasUI && typeof ctx.ui?.notify === "function")
			ctx.ui.notify(`${TAG} ${message}`, level);
	}
	catch {
		// UI 不可用（`-p` / JSON 模式）时只留日志
	}
}

/** 钩子里的异常统一处理：写日志 + 弹一次提示（提示里带日志路径）。 */
function reportHookError(ctx: ExtensionContext | undefined, what: string, error: unknown): void {
	const detail = error instanceof Error ? error.stack ?? error.message : String(error);
	logErrorDeduped(what, detail);
	notifyOnce(ctx, `hook-error:${what}`, `${what}${logFileHint()}`, "error");
}

/** 同一异常（按"位置 + 首行"）重复出现时，每 {@link ERROR_REPEAT_LOG} 次才记一条。 */
const errorSeen = new Map<string, number>();
const ERROR_REPEAT_LOG = 50;

/**
 * 会重复触发的错误：钩子每轮都失败时（例如配置一直是坏的），
 * 每次都写完整 stack 会把日志刷成几 MB，也会把真正有用的行挤掉。
 * 第一次记完整内容，之后每 50 次记一条汇总。
 */
function logErrorDeduped(what: string, detail: string): void {
	const key = `${what}:${detail.split("\n")[0]}`;
	const count = (errorSeen.get(key) ?? 0) + 1;
	errorSeen.set(key, count);
	if (count === 1)
		logError(`${TAG} ${what}：${detail}`);
	else if (count % ERROR_REPEAT_LOG === 0)
		logError(`${TAG} ${what}：同一异常已重复 ${count} 次（首行同上），之后每 ${ERROR_REPEAT_LOG} 次记一条`);
}

// ---------------------------------------------------------------------------
// tokenizer 写成 http://ip:port 时：启动时解析一次，热路径仍然读本地表
// ---------------------------------------------------------------------------
/** url → 本机 GGUF 路径 */
const httpTokenizerPaths = new Map<string, string>();
/** url → 正在解析的 promise */
const httpTokenizerPending = new Map<string, Promise<string>>();
/** 解析失败过的 url，不重复重试，避免每轮请求都打日志 */
const httpTokenizerFailed = new Set<string>();

/** 把配置里的 tokenizer 值解析成"可以交给 loadTokenizer 的路径"。 */
function resolvedTokenizerSource(source: string | null | undefined): string | undefined {
	if (!source)
		return undefined;
	if (!isHttpSource(source))
		return source;
	return httpTokenizerPaths.get(source);
}

/**
 * 端口写法的一次性预热：`/props` 拿 model_path → 存起来 → 作废 state 让它重载。
 * 顺便用 `/tokenize` 抽样自检，确认本地表的 pre 规则没选错。
 */
async function ensureHttpTokenizer(model: any, ctx?: ExtensionContext): Promise<void> {
	const source = harnessConfigFor(model).tokenizer;
	if (!isHttpSource(source) || httpTokenizerPaths.has(source) || httpTokenizerFailed.has(source))
		return;
	let pending = httpTokenizerPending.get(source);
	if (!pending) {
		pending = (async () => {
			const { modelPath } = await resolveTokenizerUrl(source);
			return modelPath;
		})();
		httpTokenizerPending.set(source, pending);
	}
	try {
		const modelPath = await pending;
		httpTokenizerPaths.set(source, modelPath);
		state = undefined; // 让下一次 stateFor 用解析出来的路径重建
		logInfo(`${TAG} tokenizer 来自 ${source} → ${modelPath}`);
		let loaded;
		try {
			loaded = loadTokenizer(modelPath);
		}
		catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!message.includes("未知的预切分类型"))
				throw error;
			// 规则没登记过：拿 /tokenize 反推一条（只试已知候选，逐项对账）。
			const { meta, ranks } = readGgufRanks(modelPath);
			const detected = await detectPrePattern({ base: normalizeTokenizerBase(source), ranks, pre: meta.pre });
			setPrePatternOverride(modelPath, detected.name);
			state = undefined;
			logWarn(`${TAG} tokenizer 预切分自动识别：${JSON.stringify(meta.pre)} → ${detected.name}`
				+ (detected.ambiguous ? `（${detected.ambiguous.join(" / ")} 在这组样本上等价）` : ""));
			loaded = loadTokenizer(modelPath);
		}
		try {
			const check = await selfCheckTokenizer(source, loaded);
			if (check.ok)
				log(`${TAG} tokenizer 自检通过（${source}）`);
			else {
				logError(`${TAG} tokenizer 自检不一致（${source}）：${JSON.stringify(check.mismatches ?? check.reason)}`);
				notifyOnce(ctx, `tokenizer-selfcheck:${source}`, `分词表自检与引擎不一致，计数可能偏小${logFileHint()}`, "error");
			}
		}
		catch (error) {
			logWarn(`${TAG} tokenizer 自检失败：${error instanceof Error ? error.message : String(error)}`);
		}
	}
	catch (error) {
		httpTokenizerFailed.add(source);
		const detail = error instanceof Error ? error.message : String(error);
		warnTokenizerUnusable(modelKey(model), source, detail, ctx);
	}
}

let debug = false;

/** 调试开关同时喂给 logger；logger 里还会再拦一次，直接调 `logDebug` 也不会漏。 */
function setDebug(value: boolean): void {
	debug = value;
	setDebugLogging(value);
}

/** 判定细节日志（`debug: true` 才记），只进文件。 */
function log(message: string): void {
	if (!debug)
		return;
	logDebug(`${TAG} ${message}`);
}

interface ModelState {
	key: string;
	config: ReturnType<typeof harnessConfigFor>;
	tokenizer: ReturnType<typeof loadTokenizer> | undefined;
}

let state: ModelState | undefined;
/** 上一次准入之后预测的上下文量，用来和服务端返回的 usage 对账。 */
let predictedContext: number | undefined;
/** 抢先压缩的那一轮过线时的上下文量（用来避免"压了没效果还反复压"）。 */
let compactEpisodeTokens: number | undefined;

/** 本批工具调用里，已经准入过的 token（按 toolCallId 记）。 */
const admittedThisBatch = new Map<string, number>();
let batchOwner: string | undefined;

/**
 * ② 单轮死角的回收计数：过线且没有合法切点时，准入不再拦调用，
 * 但会把"会把上下文推过 ceiling"的结果回收。连续回收这么多次后由 Q1 兜底拦截，
 * 避免模型反复用同样的宽调用打转。
 */
const RECLAIM_STREAK_LIMIT = 2;
let reclaimStreak = 0;

/**
 * 阶段 2：删掉系统提示词里的指定段。
 *
 * 为什么走 `context_with_system` 而不是 `before_agent_start.systemPrompt`：
 * 前者拿到的就是请求前的完整 transcript（含前导 system 消息），
 * 改它的 `sections` 只影响文本，**工具声明在独立的 `toolsAdded` 字段里，不受影响**
 * （`pi-ai/dist/utils/text.js:13`：`null` 段在渲染时被跳过）。
 */
function trimSystemPrompt(messages: any[], config: ModelState["config"], tokenizer: any): string[] {
	const wanted: string[] = Array.isArray(config.dropSystemSections) ? config.dropSystemSections : [];
	if (wanted.length === 0)
		return [];
	const removed: string[] = [];
	for (const message of messages) {
		if (message?.role !== "system" || !message.sections)
			continue;
		for (const name of wanted) {
			const value = message.sections[name];
			if (typeof value === "string" && value.length > 0) {
				// 只在第一段被删时记一次，避免后续 diff 消息重复计数。
				if (!removed.includes(name))
					removed.push(name);
				if (tokenizer && message === messages[0])
					log(`prompt section ${name}: ${tokenizer.count(value)} token`);
				message.sections[name] = null;
			}
		}
	}
	return removed;
}

function modelKey(model: { provider: string; id: string }): string {
	return `${model.provider}/${model.id}`;
}

/**
 * 只保留 allowlist 里的工具声明（省掉其它工具的 schema token）。
 *
 * CLI 的 `--tools` 也能做到，但那是**启动习惯**；这里按 `provider/modelId` 配置，
 * 适合"8K 窗口下只留 bash"这种按键控的场合。改的是声明本身：
 * 模型看不到就调不到，schema token 也真的省掉（实测 4 工具 → 1 工具省 848 token）。
 */
function restrictTools(messages: any[], allow: string[] | null | undefined): string[] | undefined {
	if (!Array.isArray(allow) || allow.length === 0)
		return undefined;
	const dropped: string[] = [];
	for (const message of messages) {
		if (message?.role !== "system" || !Array.isArray(message.toolsAdded))
			continue;
		for (const tool of message.toolsAdded) {
			if (!allow.includes(tool?.name) && !dropped.includes(tool?.name))
				dropped.push(tool?.name);
		}
		message.toolsAdded = message.toolsAdded.filter((tool: any) => allow.includes(tool?.name));
	}
	return dropped.length > 0 ? dropped : undefined;
}

/** 已经提醒过的模型，避免每轮刷屏。 */
const warnedModels = new Set<string>();
/** 没有分词表、已经提示过"退回原生"的模型。 */
const warnedNoTokenizer = new Set<string>();

/**
 * 没有分词表时的约定（③）：扩展**整体**退回 pi 原生状态，不只是准入。
 * 不做系统提示裁剪、不做工具裁剪、不拦不压不夹——只在第一次命中时告警一次。
 */
function warnNoTokenizer(key: string, configured: unknown, ctx?: ExtensionContext): void {
	if (warnedNoTokenizer.has(key))
		return;
	warnedNoTokenizer.add(key);
	const source = typeof configured === "string" && configured.length > 0
		? configured
		: configured === "approx" ? "approx" : "null";
	logWarn(
		`${TAG} ${key} 没有分词表（tokenizer=${source}）：`
		+ "扩展全部功能关闭，退回 pi 原生状态"
		+ "（系统提示裁剪 / 工具裁剪 / 准入 / 拦截 / 压缩 / 输出夹紧都不生效）。配好 tokenizer 后自动恢复。",
	);
	notifyOnce(ctx, `no-tokenizer:${key}`, `${key} 没有可用的分词表，上下文治理已关闭${logFileHint()}`, "warning");
}

/**
 * 分词表**配了却装不上**：报一次、提示一次，然后按 ③ 退回 pi 原生。
 *
 * 为什么不再往上抛：抛出去只能让每个钩子各失败一次（`context_with_system`、
 * `before_provider_request`、`turn_end` 都会抛），日志被同一个 stack 刷满，
 * 而行为上跟"没有分词表"完全一样（都不治理）。所以这里报一次就收。
 *
 * 仍然**不静默**：日志是 `ERROR`，界面弹一次通知；只是不再每轮重复。
 */
function warnTokenizerUnusable(key: string, source: unknown, detail: string, ctx?: ExtensionContext): void {
	warnedNoTokenizer.add(key); // 避免紧接着的 warnNoTokenizer 再报一遍
	logError(`${TAG} ${key} 分词表不可用（tokenizer=${String(source)}）：${detail}；退回 pi 原生，本次不做精确计数`);
	notifyOnce(ctx, `tokenizer-unusable:${key}`, `${key} 分词表不可用，上下文治理已关闭${logFileHint()}`, "error");
}

/**
 * 约定：`.pi/harness.json` 与 models.json 一一对应。
 * 没有显式条目（也没有 `*&#47;id` / `provider/*` 通配）时提醒一次——
 * 否则会静默落到 defaults + 内置默认，window/reserve/tokenizer 都不是预期的。
 */
function warnIfUnconfigured(model: any, ctx?: ExtensionContext): void {
	const key = modelKey(model);
	if (warnedModels.has(key))
		return;
	let raw: any;
	try {
		raw = loadHarnessConfig();
	}
	catch {
		return; // 配置本身坏掉时，harnessConfigFor 会抛，这里不重复报
	}
	const models = raw?.models ?? {};
	const wildcards = [`*/${model.id}`, `${model.provider}/*`, key];
	if (wildcards.some((candidate) => models[candidate]))
		return;
	warnedModels.add(key);
	logWarn(`${TAG} ${key} 没有在 harness 配置里声明，正使用 defaults + 内置默认（window/reserve/tokenizer 可能不是你要的）`);
	notifyOnce(ctx, `unconfigured:${key}`, `${key} 没有 harness 配置，正在用 defaults${logFileHint()}`, "warning");
}

function stateFor(model: any, ctx?: ExtensionContext): ModelState {
	const key = modelKey(model);
	if (state?.key === key)
		return state;
	warnIfUnconfigured(model, ctx);
	const config = harnessConfigFor(model);
	let tokenizer: ModelState["tokenizer"];
	const source = resolvedTokenizerSource(config.tokenizer);
	if (source && source !== "approx") {
		// 配了却装不上必须报——静默退回 chars/4 比缺表更危险（误差方向是低估）。
		// 但只报一次，然后按"没有分词表"处理（原生），不每轮抛异常。
		try {
			tokenizer = loadTokenizer(source);
		}
		catch (error) {
			warnTokenizerUnusable(key, source, error instanceof Error ? error.message : String(error), ctx);
		}
	}
	state = { key, config, tokenizer };
	setDebug(Boolean(config.debug));
	admittedThisBatch.clear();
	batchOwner = undefined;
	predictedContext = undefined;
	compactEpisodeTokens = undefined;
	const window = config.window ?? model.contextWindow;
	// 只校正"配置声称的窗口比模型声明更大"这一种危险情况：
	// pi 用 `model.contextWindow` 算压缩线（还会夹输出 max_tokens），
	// 声明过大会让它以为还有空间。反方向（配置更小）是**策略**，
	// 应该用 reserveTokens 表达，不能去改 pi 的窗口，否则它会按小窗口压输出。
	if (config.window && config.window > model.contextWindow) {
		const before = model.contextWindow;
		try {
			model.contextWindow = config.window;
			logWarn(`${TAG} window 上调：${key} ${before} → ${config.window}（models.json 声明偏小，按配置放宽）`);
		}
		catch {
			logError(`${TAG} 模型 ${key} 被冻结，无法校正 contextWindow；pi 仍按 ${before} 算`);
		}
	}
	else if (config.window && config.window < model.contextWindow) {
		// 常见于测试配置：只在扩展内部收窄，pi 的窗口保持引擎真实值。
		log(`window 策略收窄：${key} pi=${model.contextWindow} 本扩展=${config.window}（line 按后者算）`);
	}
	if (!tokenizer)
		warnNoTokenizer(key, config.tokenizer, ctx);
	const { line, ceiling } = harnessThresholds(window, config, DEFAULT_RESERVE_TOKENS);
	log(
		`模型 ${key}：window=${window} line=${line} ceiling=${ceiling} ` +
		`minToolResult=${config.minToolResultTokens} tokenizer=${tokenizer ? "exact" : "none(原生)"}`,
	);
	return state;
}

/** 找发出这条工具调用的 assistant 消息（用来判断"这是不是新的一批"）。 */
function findOwner(messages: any[], toolCallId: string): any | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant" || !Array.isArray(message.content))
			continue;
		if (message.content.some((block: any) => block && block.type === "toolCall" && block.id === toolCallId))
			return message;
	}
	return undefined;
}

function ownerSignature(message: any): string | undefined {
	if (!message)
		return undefined;
	return `${message.timestamp ?? 0}:${message.responseId ?? ""}:${message.content?.length ?? 0}`;
}

/** 本批里"投影还没有"的那部分准入量，避免顺序执行时重复计数。 */
function pendingAdmitted(messages: any[]): number {
	const present = new Set<string>();
	for (const message of messages) {
		if (message?.role === "toolResult" && typeof message.toolCallId === "string")
			present.add(message.toolCallId);
	}
	let pending = 0;
	for (const [id, tokens] of admittedThisBatch) {
		if (!present.has(id))
			pending += tokens;
	}
	return pending;
}

/**
 * 记账 + （**没有可信锚点时**）system 段与工具声明的开销。
 *
 * `measureContext` 在锚点缺失/作废时退化成逐条数 content，但数不到
 * `sections`（提示词段）和 `toolsAdded`（工具 schema）——这两块 4 工具时约 1,000 token。
 * 不补会让 `room` 偏大，表现为"刚压完就又能塞进一条超预算的结果"。
 */
function measureUsed(projection: any, branch: any, tokenizer: any): { tokens: number; source: string; extras: number } {
	const measured = measureContext(projection, branch, tokenizer);
	if (measured.source === "anchor")
		return { tokens: measured.tokens, source: measured.source, extras: 0 };
	const extras = countSystemExtras(projection, tokenizer);
	return { tokens: measured.tokens + extras, source: measured.source, extras };
}

function admit(event: ToolResultEvent, ctx: ExtensionContext): { content: any } | undefined {
	// 嵌套调用（父工具自己发起的）产出的内容会并进父结果，单独记账会重复。
	if (event.parentToolCallId)
		return undefined;
	const model = ctx.model;
	if (!model)
		return undefined;

	const current = stateFor(model, ctx);
	const tokenizer = current.tokenizer;
	if (!tokenizer) {
		// 没有分词表就不猜。估算会低估，而低估的方向是"过线才发现"。
		return undefined;
	}

	const projection = ctx.sessionManager.buildSessionProjection();
	const branch = ctx.sessionManager.getBranch();
	const messages: any[] = projection.messages ?? [];

	const owner = ownerSignature(findOwner(messages, event.toolCallId));
	if (owner && owner !== batchOwner) {
		batchOwner = owner;
		admittedThisBatch.clear();
	}

	const measured = measureUsed(projection, branch, tokenizer);
	const window = current.config.window ?? model.contextWindow;
	const { line, ceiling } = harnessThresholds(window, current.config, DEFAULT_RESERVE_TOKENS);
	const used = measured.tokens + pendingAdmitted(messages);
	const available = Math.max(0, ceiling - used);
	// 小结果例外：宁可让 ceiling 最多越界 minToolResultTokens，也不把一条小结果
	// 打碎成"片段 + 提示语"（碎片对模型没有判断价值）。超过这个量仍走截断/丢弃。
	const room = Math.max(current.config.minToolResultTokens, available);

	const result = admitToolResult({
		content: event.content,
		room,
		tokenizer,
		toolName: event.toolName,
		minUsefulFragmentTokens: current.config.minUsefulFragmentTokens,
	});

	// ② 单轮死角：过线且没有合法切点时，拦截也压不动，所以放行给准入。
	// 如果这条结果会把上下文推过 ceiling，就回收它，要求下一轮用更窄的范围重取；
	// 连续回收超过上限后，blockOverLine 会重新拦截，避免反复打转。
	const canCompactLater = Boolean(findCutEntryId(projection, tokenizer, current.config.keepRecentTokens ?? 20000));
	const wouldOverflow = used + result.admittedTokens > ceiling;
	// 已经 drop 的结果只带一条几十 token 的提示，再回收只会把提示换大，没有意义。
	if (used > line && !canCompactLater && result.action !== "drop" && wouldOverflow && reclaimStreak < RECLAIM_STREAK_LIMIT) {
		const notice = `Context is at ${used} tokens (soft limit ${line}, ceiling ${ceiling}); `
			+ `this ${event.toolName} result would push it past the ceiling, so it was reclaimed.\n`
			+ `Next turn, call the tool again first and use a narrower range (${narrowerRetryHint(event.toolName)}); `
			+ `if you already have enough, give the conclusion directly.`;
		const noticeTokens = countToolResultTokens([{ type: "text", text: notice }], tokenizer) ?? 0;
		admittedThisBatch.set(event.toolCallId, noticeTokens);
		predictedContext = used + noticeTokens;
		reclaimStreak += 1;
		log(`admit reclaim used=${used} line=${line} ceiling=${ceiling} cost=${result.cost} ` +
			`admitted=${result.admittedTokens} streak=${reclaimStreak}`);
		return { content: [{ type: "text", text: notice }] };
	}
	reclaimStreak = 0;

	const pendingBefore = pendingAdmitted(messages);
	admittedThisBatch.set(event.toolCallId, result.admittedTokens);
	predictedContext = used + result.admittedTokens;

	const scope = `tool=${event.toolName} input=${JSON.stringify(event.input).slice(0, 160)} ` +
		`ctx=${measured.tokens}(${measured.source})${measured.extras > 0 ? ` sys=${measured.extras}` : ""} ` +
		`pending=${pendingBefore} used=${used} avail=${available} ` +
		`room=${room}${room > available ? "(小结果例外)" : ""} line=${line} ceiling=${ceiling} cost=${result.cost}`;
	switch (result.action) {
		case "pass":
			log(`admit pass ${scope}`);
			return undefined;
		case "truncate":
			log(`admit truncate admitted=${result.admittedTokens} ${scope}`);
			return { content: result.content };
		case "drop":
			log(`admit drop admitted=${result.admittedTokens} ${scope}`);
			return { content: result.content };
	}
	return undefined;
}

/**
 * 阶段 3（Q1）：上下文已过压缩线时，拦下这次工具调用。
 *
 * 为什么拦在 `tool_call` 而不是事后再截：越过线之后每一次工具结果都是净增，
 * 而压缩要等下一轮。拦下来只留一条可行动的说明，避免"边压边塞"。
 *
 * `reason` 会作为**错误形式的工具结果**给模型看，所以写的是下一步怎么做，
 * 不是给人看的日志。
 */
function blockOverLine(event: any, ctx: ExtensionContext): { block: true; reason: string } | undefined {
	if (event.parentToolCallId)
		return undefined;
	const model = ctx.model;
	if (!model)
		return undefined;
	const current = stateFor(model, ctx);
	if (!current.config.blockToolsOverLine || !current.tokenizer)
		return undefined;

	const projection = ctx.sessionManager.buildSessionProjection();
	const measured = measureUsed(projection, ctx.sessionManager.getBranch(), current.tokenizer);
	const used = measured.tokens + pendingAdmitted(projection.messages ?? []);
	const window = current.config.window ?? model.contextWindow;
	const { line, ceiling } = harnessThresholds(window, current.config, DEFAULT_RESERVE_TOKENS);
	if (used <= line)
		return undefined;

	const args = JSON.stringify(event.input ?? {});
	const shown = args.length > 120 ? `${args.slice(0, 120)}…` : args;
	// 单轮会话（或整段都在 keepRecent 内）没有合法切点，压缩不会发生。
	// 这时再承诺"下一轮会压缩"就是骗人，只能说"直接作答"。
	const canCompactLater = Boolean(findCutEntryId(projection, current.tokenizer, current.config.keepRecentTokens ?? 20000));
	// ② 没有切点时拦截也压不动：放行交给准入（它会在结果推过 ceiling 时回收）。
	// 连续回收到了上限，仍走拦截，给模型一个明确的收尾出口。
	if (!canCompactLater && reclaimStreak < RECLAIM_STREAK_LIMIT) {
		log(`tool_call pass 无切点 used=${used} line=${line} ceiling=${ceiling} tool=${event.toolName} streak=${reclaimStreak}`);
		return undefined;
	}
	const nextStep = canCompactLater
		? "Compaction will run before the next turn; if this data is still needed, state what you know now and re-read a narrower range after compaction " +
			`(${narrowerRetryHint(event.toolName)}).`
		: "This session has no splittable turns, so compaction will not happen — do not call more tools; give your conclusion, " +
			"or state exactly what is missing (e.g. ask the user).";
	const reason =
		`Context is at ${used} tokens (soft limit ${line}); ${event.toolName}(${shown}) was not executed.\n` +
		`Do not re-run the same command unchanged. ${nextStep}`;
	// 被拦下的调用不会走 tool_result（pi 自己补一条错误形式的结果），
	// 所以对账探针要在这里把那条结果算进去，否则残差会一路累计。
	predictedContext = used + (countToolResultTokens([{ type: "text", text: reason }], current.tokenizer) ?? 0);
	log(`tool_call block used=${used} line=${line} ceiling=${ceiling} tool=${event.toolName} args=${shown}`);
	return { block: true, reason };
}

/**
 * 阶段 4（P2/P3）：自己生成压缩摘要，整包交给 pi。
 *
 * 三个关键点（都已从源码核实）：
 *   1. 返回 `{compaction}` 之后 pi **不再调模型**，摘要完全由这里掌控；
 *   2. `firstKeptEntryId` 直接用 `preparation` 里的值——那是 pi 按 `keepRecentTokens`
 *      自己算好的切点，比自己重算更不容易切错；
 *   3. 失败就返回 undefined，让 pi 走它自己的压缩兜底。宁可用默认摘要，也不要没有摘要。
 */
async function customCompaction(event: any, ctx: ExtensionContext) {
	const model = ctx.model;
	if (!model)
		return undefined;
	const current = stateFor(model, ctx);
	if (!current.config.customCompaction || !current.tokenizer)
		return undefined;

	const preparation = event.preparation ?? {};
	// 切点落在半轮里时，pi 把该轮的前半段放在 turnPrefixMessages，
	// 只序列化 messagesToSummarize 会丢内容（实测单批次场景会是 0 条）。
	const messages: any[] = [
		...(preparation.messagesToSummarize ?? []),
		...(preparation.turnPrefixMessages ?? []),
	];
	log(
		`compact begin reason=${event.reason} split=${Boolean(preparation.isSplitTurn)} ` +
		`messages=${messages.length} tokensBefore=${preparation.tokensBefore}`,
	);
	const started = Date.now();
	const generated = await summarizeMessages(messages, current.config, ctx, {
		signal: event.signal,
		customInstructions: event.customInstructions,
		fileOps: preparation.fileOps,
		previousSummary: preparation.previousSummary,
	});
	if (!generated) {
		log("compact abort：模型没有返回摘要文本");
		return undefined;
	}
	log(
		`compact done chars=${generated.summary.length} wallMs=${Date.now() - started} ` +
		`promptTokens=${(generated.usage?.input ?? 0) + (generated.usage?.cacheRead ?? 0)} ` +
		`outputTokens=${generated.usage?.output ?? 0}`,
	);
	return {
		compaction: {
			summary: generated.summary,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			usage: generated.usage,
		},
	};
}

/**
 * （已排除的路线）`turn_end` 里调 `ctx.compact()`：它会先 abort 当前 run，
 * 而且 `turn_end` 触发两次会导致并发压缩。实测记录见 `07-verification.md` §4.3。
 * 现在走 `boundaryCompaction()`：直接返回 compaction draft。
 */

/** 把一段消息变成摘要（压缩与抢先压缩共用）。 */
async function summarizeMessages(
	messages: any[],
	config: ModelState["config"],
	ctx: ExtensionContext,
	options: { signal?: AbortSignal; customInstructions?: string; fileOps?: unknown; previousSummary?: string } = {},
): Promise<{ summary: string; usage: any; serializedChars: number; promptChars: number } | undefined> {
	if (messages.length === 0)
		return undefined;
	const serialized = serializeConversation(messages, config);
	const prompt = buildSummaryPrompt({
		serialized,
		previousSummary: options.previousSummary,
		customInstructions: options.customInstructions,
		fileOps: options.fileOps,
	});
	const response = await ctx.modelRegistry.complete(
		ctx.model as any,
		{
			systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
			messages: [{ role: "user", content: [{ type: "text", text: prompt }] }],
		} as any,
		{ signal: options.signal ?? ctx.signal } as any,
	);
	const summary = clampSummary(contentText(response.content), config.summaryMaxChars).trim();
	if (!summary)
		return undefined;
	return { summary, usage: response.usage, serializedChars: serialized.length, promptChars: prompt.length };
}

/**
 * 阶段 5（Q2/P5）：`turn_end` 里自己判断、自己写压缩条目。
 *
 * 为什么需要这一条：pi 的阈值用的是 `chars/4` 估算，对中文/日志低估 30%+，
 * 而 Q1 用我们的精确值拦截。两者一错位就会出现"工具全被拦、pi 永不压缩"。
 *
 * 为什么不调 `ctx.compact()`：它会先 abort 当前 run（实测），
 * 而 `turn_end` 的返回值支持直接写 `compaction` draft（`SessionBoundaryDraft`），
 * pi 会自己 `appendCompaction` 并继续下一轮。
 */
async function boundaryCompaction(ctx: ExtensionContext): Promise<{ entries: any[] } | undefined> {
	const model = ctx.model;
	if (!model)
		return undefined;
	const current = stateFor(model, ctx);
	if (!current.config.compactWhenOverLine || !current.tokenizer)
		return undefined;

	const projection = ctx.sessionManager.buildSessionProjection();
	const branch = ctx.sessionManager.getBranch();
	const measured = measureUsed(projection, branch, current.tokenizer);
	const window = current.config.window ?? model.contextWindow;
	const { line, ceiling } = harnessThresholds(window, current.config, DEFAULT_RESERVE_TOKENS);
	if (measured.tokens <= line) {
		// 回到线下：这一轮"过线"结束，允许下一次再抢。
		compactEpisodeTokens = undefined;
		reclaimStreak = 0;
		return undefined;
	}
	if (compactEpisodeTokens !== undefined && measured.tokens <= compactEpisodeTokens + 512) {
		log(`turn_end 过线但刚压过且没长多少（${measured.tokens} vs ${compactEpisodeTokens}），跳过`);
		return undefined;
	}

	const keepRecent = current.config.keepRecentTokens ?? 20000;
	const cutId = findCutEntryId(projection, current.tokenizer, keepRecent);
	if (!cutId) {
		log(`turn_end 过线 measured=${measured.tokens} line=${line}，但没有合法切点（整段都在 keepRecent 内），跳过`);
		return undefined;
	}
	const messages = messagesBefore(projection, cutId);
	const started = Date.now();
	const generated = await summarizeMessages(messages, current.config, ctx, "Preserve: the task goal, confirmed facts (with file names / line numbers / numbers), and the next command to run.");
	if (!generated) {
		log("turn_end 抢先压缩：模型没有返回摘要，放弃");
		return undefined;
	}
	compactEpisodeTokens = measured.tokens;
	predictedContext = undefined;
	log(
		`boundary compaction cut=${cutId} summarized=${messages.length} serializedChars=${generated.serializedChars} ` +
		`summaryChars=${generated.summary.length} wallMs=${Date.now() - started} ` +
		`measured=${measured.tokens} line=${line} ceiling=${ceiling}`,
	);
	return {
		entries: [{
			type: "compaction",
			summary: generated.summary,
			firstKeptEntryId: cutId,
			usage: generated.usage,
		}],
	};
}

/**
 * P1：按**真实计数**夹输出预算。
 *
 * pi 自己也会夹输出（`pi-ai/dist/api/simple-options.js`：
 * `margin = max(4096, 15% × estimateContextTokens)`，estimate 是 chars/4），
 * 但它的估算对中文/日志低估约 30%——到 ceiling 时会允许
 * "prompt + max_tokens > window"，请求直接顶穿引擎窗口。
 *
 * 这里用分词表重算，**只往下压、不往上抬**（pi 的夹紧结果永远优先保留）。
 */
function clampOutputBudget(ctx: ExtensionContext, payload: any): void {
	const model = ctx.model;
	if (!model || !payload || typeof payload !== "object")
		return;
	const current = stateFor(model, ctx);
	if (!current.tokenizer)
		return;
	const field = ["max_completion_tokens", "max_tokens", "max_output_tokens"]
		.find((name) => typeof payload[name] === "number");
	if (!field)
		return;
	const window = current.config.window ?? model.contextWindow;
	const safety = current.config.safetyTokens ?? 2048;
	const asked = payload[field] as number;
	const prompt = countPayloadTokens(payload, current.tokenizer);
	const room = window - prompt - safety;
	const next = Math.max(1, Math.min(asked, room));
	if (next < asked) {
		payload[field] = next;
		log(`output clamp prompt=${prompt} asked=${asked} → ${next}（window=${window} safety=${safety}）`);
	}
	else if (debug) {
		log(`output clamp prompt=${prompt} asked=${asked} 不动（room=${room}）`);
	}
}

export default function harness(pi: ExtensionAPI): void {
	// **先配日志，再写任何东西。**
	// 扩展绝不写 stdout/stderr：pi 的交互 TUI 会被打印的行盖住（挤掉编辑框）。
	// `debug` / `logFile` 可能配在 defaults 里（不按模型键控），这里先读一次。
	const cwd = process.cwd();
	let startupConfig: ReturnType<typeof harnessConfigFor> | undefined;
	let configError: unknown;
	try {
		startupConfig = harnessConfigFor(undefined, cwd);
	}
	catch (error) {
		// 配置坏了不在这里炸：stateFor 会带着上下文抛，由各钩子的 catch 报出来。
		configError = error;
	}
	configureLog({ file: startupConfig?.logFile ?? null, debug: Boolean(startupConfig?.debug), cwd });
	setDebug(Boolean(startupConfig?.debug));
	logInfo(
		`${TAG} factory called — 上下文治理扩展已加载（阶段 1–5）；cwd=${cwd}；日志=${logFilePath() ?? "(未启用)"}`,
	);
	if (configError)
		logError(`${TAG} 读取 harness 配置失败：${configError instanceof Error ? configError.message : String(configError)}`);

	// 对账探针：用服务端返回的 usage 校验我们自己的记账。
	// 口径：请求的 prompt = totalTokens − output（`input` 是**非缓存**部分，
	// 缓存命中的前缀在 cacheRead 里；把 input 当 prompt 会凭空少一截）。
	pi.on("message_end", (event, ctx) => {
		const message: any = (event as any).message;
		if (!debug || message?.role !== "assistant" || !message.usage)
			return;
		const usage = message.usage;
		const promptTokens = (usage.totalTokens ?? 0) - (usage.output ?? 0);
		const residual = predictedContext === undefined ? "n/a" : String(promptTokens - predictedContext);
		const piEstimate = (() => {
			try {
				return ctx.getContextUsage?.()?.tokens ?? "null";
			}
			catch {
				return "err";
			}
		})();
		log(
			`usage prompt=${promptTokens} output=${usage.output} cacheRead=${usage.cacheRead} ` +
			`total=${usage.totalTokens} stop=${message.stopReason} predict=${predictedContext ?? "n/a"} ` +
			`residual=${residual} piEstimate=${piEstimate} ` +
			`model=${(ctx.model as any)?.provider}/${(ctx.model as any)?.id} api=${(ctx.model as any)?.api} window=${(ctx.model as any)?.contextWindow}`,
		);
	});

	pi.on("context_with_system", async (event, ctx) => {
		try {
			const model = ctx.model;
			if (!model)
				return undefined;
			// tokenizer 配成 http://ip:port 时，这里做一次性解析（之后热路径全走本地表）。
			await ensureHttpTokenizer(model, ctx);
			const current = stateFor(model, ctx);
			// ③ 没有分词表：整体退回原生，连系统提示裁剪/工具裁剪也不做。
			if (!current.tokenizer)
				return undefined;
			const messages: any[] = (event as any).messages ?? [];
			const droppedTools = restrictTools(messages, current.config.toolAllowlist);
			if (droppedTools)
				log(`tool allowlist 只保留 ${(current.config.toolAllowlist ?? []).join(",")}，去掉 ${droppedTools.join(",")}`);
			const removed = trimSystemPrompt(messages, current.config, current.tokenizer);
			if (removed.length === 0 && !droppedTools)
				return undefined;
			if (removed.length > 0)
				log(`prompt trim 删除段=${removed.join(",")} messages=${messages.length}`);
			return { messages };
		}
		catch (error) {
			reportHookError(ctx, "系统提示词改写异常，原样放行", error);
			return undefined;
		}
	});

	// P1：输出预算。pi 自己夹过一次，这里用真实计数再兜一次底。
	pi.on("before_provider_request", (event, ctx) => {
		try {
			clampOutputBudget(ctx, (event as any).payload);
		}
		catch (error) {
			reportHookError(ctx, "输出预算夹紧异常，原样放行", error);
		}
		return undefined;
	});

	pi.on("session_before_compact", async (event, ctx) => {
		try {
			return await customCompaction(event, ctx);
		}
		catch (error) {
			reportHookError(ctx, "自定义压缩失败，交回 pi 默认压缩", error);
			return undefined;
		}
	});

	// 阶段 5：turn_end 是唯一早于下一轮阈值检查的位置。
	pi.on("turn_end", async (event, ctx) => {
		if (debug) {
			const estimate = (() => {
				try {
					return ctx.getContextUsage?.()?.tokens ?? "null";
				}
				catch {
					return "err";
				}
			})();
			const message: any = (event as any).message;
			log(`turn_end stop=${message?.stopReason ?? "?"} toolResults=${(event as any).toolResults?.length ?? 0} piEstimate=${estimate}`);
		}
		try {
			return await boundaryCompaction(ctx);
		}
		catch (error) {
			reportHookError(ctx, "turn_end 抢先压缩失败", error);
			return undefined;
		}
	});

	pi.on("session_compact_failed", (event, ctx) => {
		const detail = {
			reason: (event as any).reason,
			aborted: (event as any).aborted,
			errorMessage: (event as any).errorMessage,
		};
		logError(`${TAG} 压缩失败/取消：${JSON.stringify(detail)}`);
		// 用户主动取消（Esc / abort）不弹窗，只在日志里留痕。
		if (!detail.aborted)
			notifyOnce(ctx, "compact-failed", `上下文压缩失败${logFileHint()}`, "error");
	});

	// 压缩之后旧锚点作废，对账探针从下一轮重新开始。
	pi.on("session_compact", () => {
		predictedContext = undefined;
		admittedThisBatch.clear();
		log("session_compact：压缩条目已落盘");
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			return blockOverLine(event, ctx);
		}
		catch (error) {
			reportHookError(ctx, "过线拦截异常，放行本次调用", error);
			return undefined;
		}
	});

	pi.on("tool_result", (event, ctx) => {
		try {
			return admit(event, ctx);
		}
		catch (error) {
			// 钩子抛错会中断工具管线，代价远大于放行一条超预算的结果。
			reportHookError(ctx, "准入控制异常，放行原结果", error);
			return undefined;
		}
	});
}
