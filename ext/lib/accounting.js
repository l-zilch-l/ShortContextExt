/**
 * 上下文记账：**精确**回答"此刻上下文占了多少 token"。
 *
 * 为什么不能直接用 pi 的 `ctx.getContextUsage()`：它 = 服务端返回的 usage 锚点
 *   + 锚点之后用 `chars/4` 估出来的尾巴。中文/JSON/日志上低估 30%~70%，
 *   而低估是危险方向——以为还在线下，其实已经过线。
 *
 * 所以这里保留 pi 的锚点思路（usage 是服务端给的，精确），
 * 但把尾巴换成**分词表逐个消息数**。这就是早期实现验证过的闭合公式：
 *
 *   当前上下文 = 上轮 usage.totalTokens + Σ(其后的工具结果分词数 + 4)
 *
 * 残差恒为 4.0，方差为零（19 轮样本）。见 docs/04-inherited-facts.md §1。
 */
import { TOOL_RESULT_FRAMING_TOKENS } from "./tokenizer.js";

/**
 * usage → 上下文 token。
 *
 * `totalTokens` 已经包含输入（含 system prompt 与工具声明）+ 输出，
 * 所以一条 assistant 消息之后的上下文量就是它。
 */
export function calculateContextTokens(usage) {
	if (!usage)
		return 0;
	if (usage.totalTokens)
		return usage.totalTokens;
	return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

export function isUsableUsage(message) {
	if (!message || message.role !== "assistant")
		return false;
	if (message.stopReason === "aborted" || message.stopReason === "error")
		return false;
	return calculateContextTokens(message.usage) > 0;
}

/** 一条非 system 消息的 token 数。工具结果额外加 4 的框架开销。 */
export function countMessageTokens(message, tokenizer) {
	let tokens = 0;
	const content = message?.content;
	if (typeof content === "string") {
		tokens += tokenizer.count(content);
	}
	else if (Array.isArray(content)) {
		for (const block of content) {
			if (!block)
				continue;
			if (block.type === "text" || block.type === "thinking")
				tokens += tokenizer.count(block.text ?? "");
			else if (block.type === "toolCall")
				tokens += tokenizer.count(block.name ?? "") + tokenizer.count(JSON.stringify(block.arguments ?? {}));
			else if (block.type === "image")
				tokens += 1200; // 与 tokenizer.countContent 的约定一致
		}
	}
	// 每条消息都有角色标记与分隔符；工具结果实测恰好是 4。
	tokens += message?.role === "toolResult" ? TOOL_RESULT_FRAMING_TOKENS : 4;
	return tokens;
}

/**
 * 从投影里找"最近一条可用 usage"以及它之后的内容。
 *
 * @param {{entries: {sourceEntry: {id: string, type: string}, messages: any[]}[]}} projection
 * @param {{id: string, type: string}[]} branch 会话分支（用于判断锚点是否被压缩/编辑作废）
 * @param {object} tokenizer
 * @returns {{tokens:number, source:"anchor"|"estimate", anchorTokens:number, trailingTokens:number, anchorIndex:number|null}}
 */
export function measureContext(projection, branch, tokenizer) {
	const flat = [];
	for (const entry of projection?.entries ?? []) {
		const entryId = entry?.sourceEntry?.id;
		for (const message of entry?.messages ?? [])
			flat.push({ message, entryId });
	}

	let anchorIndex = -1;
	for (let i = flat.length - 1; i >= 0; i--) {
		if (isUsableUsage(flat[i].message)) {
			anchorIndex = i;
			break;
		}
	}

	if (anchorIndex >= 0) {
		const anchorTokens = calculateContextTokens(flat[anchorIndex].message.usage);
		// 锚点是否已经作废：它之后又出现了 compaction / context_edit 条目。
		const usageEntryId = flat[anchorIndex].entryId;
		const usageEntryIndex = (branch ?? []).findIndex((entry) => entry?.id === usageEntryId);
		let latestInvalidatingIndex = -1;
		for (let i = (branch?.length ?? 0) - 1; i >= 0; i--) {
			const type = branch[i]?.type;
			if (type === "context_edit" || type === "compaction") {
				latestInvalidatingIndex = i;
				break;
			}
		}
		if (usageEntryIndex <= latestInvalidatingIndex)
			return estimateAll(flat, tokenizer);
		let trailingTokens = 0;
		for (let i = anchorIndex + 1; i < flat.length; i++)
			trailingTokens += countMessageTokens(flat[i].message, tokenizer);
		return {
			tokens: anchorTokens + trailingTokens,
			source: "anchor",
			anchorTokens,
			trailingTokens,
			anchorIndex,
		};
	}
	return estimateAll(flat, tokenizer);
}

/** 没有可信锚点时的退路：所有消息逐个精确数（不含 system prompt 与工具声明）。 */
export function estimateAll(flat, tokenizer) {
	let tokens = 0;
	for (const item of flat)
		tokens += countMessageTokens(item.message, tokenizer);
	return { tokens, source: "estimate", anchorTokens: 0, trailingTokens: tokens, anchorIndex: null };
}

/** 能作为切点的条目：user / assistant（绝不切在 toolResult 上）。 */
function isCuttable(entry) {
	return (entry?.messages ?? []).some((message) => message?.role === "user" || message?.role === "assistant");
}

/**
 * 自己算压缩切点：从末尾往前累加，攒够 `keepRecentTokens` 就在最近的**可切条目**上切。
 *
 * 为什么不用 pi 的 `preparation.firstKeptEntryId`：那条路只在 pi 自己触发压缩时才有；
 * 阶段 5 是"我们抢先压"，得自己给出一个合法切点。
 *
 * @param {{entries: {sourceEntry: {id: string, type: string}, messages: any[]}[]}} projection
 * @param {object} tokenizer
 * @param {number} keepRecentTokens 想保留多少近期上下文
 * @returns {string|null} 切点条目的 id；null 表示没有合法切点（保持原样）
 */
export function findCutEntryId(projection, tokenizer, keepRecentTokens) {
	const entries = projection?.entries ?? [];
	if (entries.length === 0)
		return null;
	// 最后一条是 compaction：说明刚压完，别再压一次。
	if (entries[entries.length - 1]?.sourceEntry?.type === "compaction")
		return null;

	let accumulated = 0;
	let reached = -1;
	for (let i = entries.length - 1; i >= 0; i--) {
		const tokens = (entries[i].messages ?? []).reduce((sum, message) => sum + countMessageTokens(message, tokenizer), 0);
		accumulated += tokens;
		if (accumulated >= keepRecentTokens) {
			reached = i;
			break;
		}
	}
	// 攒不够：整段都算"近期"，没有东西可摘。
	if (reached < 0)
		return null;

	// 从 reached 往后找最近的切点；优先 user（干净的轮边界），退而求其次 assistant。
	for (let i = reached; i < entries.length; i++) {
		if ((entries[i].messages ?? []).some((message) => message?.role === "user"))
			return entries[i].sourceEntry.id;
	}
	for (let i = reached; i < entries.length; i++) {
		if (isCuttable(entries[i]))
			return entries[i].sourceEntry.id;
	}
	// 后面没有可切点了（典型：最后几大块都是工具结果）：
	// 退到 reached 之前最近的 user 或 assistant——和 pi 自己的兜底一致，
	// 代价是保留得比 keepRecentTokens 多。
	for (let i = reached - 1; i >= 0; i--) {
		if ((entries[i].messages ?? []).some((message) => message?.role === "user"))
			return entries[i].sourceEntry.id;
	}
	for (let i = reached - 1; i >= 0; i--) {
		if (isCuttable(entries[i]))
			return entries[i].sourceEntry.id;
	}
	return null;
}

/** 把切点之前的投影消息摊平（压缩时要被摘要掉的那部分）。 */
export function messagesBefore(projection, cutEntryId) {
	const entries = projection?.entries ?? [];
	const messages = [];
	for (const entry of entries) {
		if (entry?.sourceEntry?.id === cutEntryId)
			break;
		for (const message of entry?.messages ?? [])
			messages.push(message);
	}
	return messages;
}

/**
 * 数一个**已转换好、即将发给供应商的请求体**（`before_provider_request` 的 payload）。
 *
 * 为什么不复用 `measureContext`：那条路依赖 usage 锚点，而这里要的是"这一次请求
 * 到底会塞进去多少"，包括还没被 assistant usage 覆盖的新消息。服务端按聊天模板
 * 渲染，所以按消息内容 + 每条固定开销 + 工具 schema 的 JSON 来估。
 */
export function countPayloadTokens(payload, tokenizer) {
	let total = 0;
	const walk = (value) => {
		if (typeof value === "string") {
			total += tokenizer.count(value);
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value)
				walk(item);
			return;
		}
		if (value && typeof value === "object") {
			for (const [key, item] of Object.entries(value)) {
				// 结构键由模板自己产生，值才是真正进 token 的部分。
				if (key === "role" || key === "type")
					continue;
				walk(item);
			}
		}
	};
	if (Array.isArray(payload?.messages)) {
		for (const message of payload.messages) {
			total += MESSAGE_FRAMING_TOKENS;
			walk(message);
		}
	}
	if (payload?.tools)
		total += tokenizer.count(JSON.stringify(payload.tools));
	return total;
}

/** 每条消息在聊天模板里的固定开销（role 标记、分隔符）。经验值，实测校准过。 */
export const MESSAGE_FRAMING_TOKENS = 8;

/**
 * 系统提示词里**不在消息 content 中**的部分：命名段（`sections`）与工具声明（`toolsAdded`）。
 *
 * `countMessageTokens` 只数 content，这两块它看不到——而它们恰好是大头
 * （删掉的 docs/skills 两段 1,116 token，工具 schema 4 个约 700 token）。
 * 只有在没有可信 usage 锚点时才需要补（有锚点时这些已经在 `totalTokens` 里）。
 */
export function countSystemExtras(projection, tokenizer) {
	let total = 0;
	for (const entry of projection?.entries ?? []) {
		for (const message of entry?.messages ?? []) {
			if (message?.role !== "system")
				continue;
			if (message.sections && typeof message.sections === "object") {
				for (const value of Object.values(message.sections)) {
					if (typeof value === "string")
						total += tokenizer.count(value);
				}
			}
			if (Array.isArray(message.toolsAdded))
				total += tokenizer.count(JSON.stringify(message.toolsAdded));
		}
	}
	return total;
}
