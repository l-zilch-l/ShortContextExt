/**
 * 准入控制与记账的单元测试（不需要模型，秒级）。
 *
 * 跑法：node tests/unit-admission.mjs
 *
 * 锁住三件事：
 *   1. 截断后**总量不超过 room**（这是 ceiling 不被顶穿的唯一保证）；
 *   2. 提示语报的是行号 + 可执行的续读命令，不是 token 数；
 *   3. 记账用锚点 + 分词表，和早期实现验证过的闭合公式一致。
 */
import fs from "node:fs";
import { admitToolResult, buildDropNotice, buildTruncationMarker, countLines, fitLinesToBudget, narrowerRetryHint, snapToLineBoundary, truncateToTokens } from "../ext/lib/admission.js";
import { findCutEntryId, measureContext, messagesBefore, countPayloadTokens, countSystemExtras } from "../ext/lib/accounting.js";
import { countToolResultTokens, loadTokenizer } from "../ext/lib/tokenizer.js";

const TOKENIZER_DIR = process.env.TOKENIZER_DIR ?? "tests/fixtures/tokenizer";
const LOG = "tests/service.log";

let pass = 0;
let fail = 0;
function check(name, condition, detail) {
	if (condition) {
		pass++;
		console.log(`PASS  ${name}`);
	}
	else {
		fail++;
		console.log(`FAIL  ${name}${detail ? `  → ${detail}` : ""}`);
	}
}

function textOf(content) {
	if (typeof content === "string")
		return content;
	return (content ?? []).filter((block) => block?.type === "text").map((block) => block.text).join("");
}

const tokenizer = loadTokenizer(TOKENIZER_DIR);
const serviceLog = fs.readFileSync(LOG, "utf8");
const serviceLogTokens = tokenizer.count(serviceLog);

// ---------------------------------------------------------------- 基础工具
check("countLines 末尾换行不多算一行", countLines("a\nb\n") === 2, `got ${countLines("a\nb\n")}`);
check("countLines 空串是 0", countLines("") === 0);
check("countLines 无换行是 1 行", countLines("abc") === 1);
check("snapToLineBoundary 回到行首", snapToLineBoundary("a\nbc") === 2);
check("snapToLineBoundary 无换行返回 -1", snapToLineBoundary("abc") === -1);

const budget = 100;
const cut = truncateToTokens(tokenizer, serviceLog, budget);
check("truncateToTokens 不超预算", tokenizer.count(cut) <= budget, `${tokenizer.count(cut)} > ${budget}`);
check("truncateToTokens 是前缀", serviceLog.startsWith(cut));
const cutLines = fitLinesToBudget(tokenizer, serviceLog, budget);
const lineSlice = serviceLog.split("\n").slice(0, cutLines).join("\n");
check("fitLinesToBudget 结果装得下", tokenizer.count(lineSlice) <= budget, `${tokenizer.count(lineSlice)} > ${budget}`);
check("fitLinesToBudget 不是 0（100 token 至少一行）", cutLines >= 1, `got ${cutLines}`);

// ---------------------------------------------------------------- 三种准入结果
const small = "hello\nworld\n";
const passResult = admitToolResult({
	content: [{ type: "text", text: small }],
	room: 1000,
	tokenizer,
	toolName: "read",
	minUsefulFragmentTokens: 2048,
});
check("小结果整条放行", passResult.action === "pass", passResult.action);
check("放行时内容不变", textOf(passResult.content) === small);

const dropResult = admitToolResult({
	content: [{ type: "text", text: serviceLog }],
	room: 512,
	tokenizer,
	toolName: "read",
	minUsefulFragmentTokens: 2048,
});
check("碎片不够时不给内容", dropResult.action === "drop", dropResult.action);
check("drop 的提示语说明换更窄范围", textOf(dropResult.content).includes("offset/limit"));

const ROOM = 6864;
const truncResult = admitToolResult({
	content: [{ type: "text", text: serviceLog }],
	room: ROOM,
	tokenizer,
	toolName: "read",
	minUsefulFragmentTokens: 2048,
});
const truncText = textOf(truncResult.content);
check("超预算时截断", truncResult.action === "truncate", truncResult.action);
check("截断后总量不超过 room", truncResult.admittedTokens <= ROOM, `${truncResult.admittedTokens} > ${ROOM}`);
check("提示语报行号区间", /lines \d+-\d+ omitted/.test(truncText), truncText.slice(-200));
check("提示语给可执行的续读命令", /read\(offset=\d+/.test(truncText), truncText.slice(-200));
check("提示语不报 token 数", !/\btoken\b/i.test(truncText), truncText.slice(-200));

// 省略区间的 limit 必须真的装得下
const limitMatch = truncText.match(/read\(offset=(\d+)(?:, limit=(\d+))?\)/);
if (limitMatch) {
	const offset = Number(limitMatch[1]);
	const limit = Number(limitMatch[2] ?? 0);
	const nextChunk = serviceLog.split("\n").slice(offset - 1, offset - 1 + limit).join("\n");
	check(
		`续读命令的 limit=${limit} 真的装得进 room`,
		limit === 0 || tokenizer.count(nextChunk) <= ROOM,
		`${tokenizer.count(nextChunk)} > ${ROOM}`,
	);
}
else {
	check("续读命令可解析", false, truncText.slice(-200));
}

// ---------------------------------------------------------------- 记账
const synthetic = {
	entries: [
		{ sourceEntry: { id: "u1", type: "message" }, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
		{
			sourceEntry: { id: "a1", type: "message" },
			messages: [{
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 },
				stopReason: "stop",
			}],
		},
		{
			sourceEntry: { id: "r1", type: "message" },
			messages: [{ role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: serviceLog }] }],
		},
	],
};
const branch = [
	{ id: "u1", type: "message" },
	{ id: "a1", type: "message" },
	{ id: "r1", type: "message" },
];
const measured = measureContext(synthetic, branch, tokenizer);
const expectedTrailing = tokenizer.count(serviceLog) + 4;
check("记账走 usage 锚点", measured.source === "anchor", measured.source);
check("锚点值 = usage.totalTokens", measured.anchorTokens === 1000, String(measured.anchorTokens));
check(
	"尾巴 = 工具结果分词 + 4",
	measured.trailingTokens === expectedTrailing,
	`${measured.trailingTokens} != ${expectedTrailing}`,
);
check("总上下文 = 锚点 + 尾巴", measured.tokens === 1000 + expectedTrailing, String(measured.tokens));

// 压缩之后锚点作废 → 退回全量估算
const afterCompaction = [
	{ id: "a1", type: "message" },
	{ id: "c1", type: "compaction" },
	{ id: "r1", type: "message" },
];
const measuredAfter = measureContext(synthetic, afterCompaction, tokenizer);
check("压缩之后不再信旧锚点", measuredAfter.source === "estimate", measuredAfter.source);

// ---------------------------------------------------------------- 压缩切点
const bigText = "word ".repeat(2000);
const projEntry = (id, role, text, type = "message") => ({ sourceEntry: { id, type }, messages: [{ role, content: [{ type: "text", text }] }] });
const twoTurns = {
	entries: [
		projEntry("u1", "user", "first"),
		projEntry("a1", "assistant", "ok"),
		projEntry("r1", "toolResult", bigText),
		projEntry("u2", "user", "second"),
		projEntry("a2", "assistant", "ok"),
		projEntry("r2", "toolResult", bigText),
	],
};
check("切点落在最近的 user 上", findCutEntryId(twoTurns, tokenizer, 100) === "u2", String(findCutEntryId(twoTurns, tokenizer, 100)));
const before = messagesBefore(twoTurns, "u2");
check("被摘的消息 = 切点之前", before.length === 3, String(before.length));

const singleTurn = { entries: [projEntry("u1", "user", "only"), projEntry("a1", "assistant", "ok"), projEntry("r1", "toolResult", bigText)] };
const singleCut = findCutEntryId(singleTurn, tokenizer, 100);
check("单轮会话退到 user（保持原样）", singleCut === "u1", String(singleCut));
check("单轮会话没有可摘内容", messagesBefore(singleTurn, singleCut).length === 0);

const justCompacted = { entries: [...twoTurns.entries, { sourceEntry: { id: "c1", type: "compaction" }, messages: [] }] };
check("刚压完不重复压", findCutEntryId(justCompacted, tokenizer, 100) === null);

const allSmall = { entries: [projEntry("u1", "user", "a"), projEntry("a1", "assistant", "b")] };
check("全部在 keepRecent 内就不压", findCutEntryId(allSmall, tokenizer, 100000) === null);

// ---------------------------------------------------------------- 提示语要跟着可用工具走
check("read 的探测提示给 offset", narrowerRetryHint("read").includes("offset=1, limit=50"));
check("bash 的探测提示给 head/sed", narrowerRetryHint("bash").includes("head -n 50") && narrowerRetryHint("bash").includes("sed -n"));
check("未知工具给通用提示", narrowerRetryHint("grep").includes("narrower"));

const dropBash = buildDropNotice({ room: 500, cost: 5000, toolName: "bash" });
check("只给 bash 时 drop 提示不叫模型去读", !dropBash.includes("read with offset") && dropBash.includes("head -n 50"), dropBash);
const dropRead = buildDropNotice({ room: 500, cost: 5000, toolName: "read" });
check("给 read 时 drop 提示保留 offset 写法", dropRead.includes("offset=1, limit=50"), dropRead);

const markerBash = buildTruncationMarker({ tokenizer, keptText: "a\nb\n", fullText: "a\nb\nc\nd\ne\n", room: 200, toolName: "bash" });
check("bash 截断提示给 tail/head", markerBash.includes("tail -n +3") && !markerBash.includes("read(offset"), markerBash);
const markerRead = buildTruncationMarker({ tokenizer, keptText: "a\nb\n", fullText: "a\nb\nc\nd\ne\n", room: 200, toolName: "read" });
check("read 截断提示给 offset/limit", markerRead.includes("read(offset=3"), markerRead);

// ---------------------------------------------------------------- 请求体计数（输出夹紧用）
const payloadBase = { messages: [{ role: "user", content: "hi" }] };
const payloadBig = { messages: [{ role: "user", content: "hi" }, { role: "user", content: "word ".repeat(100) }] };
check(
	"payload 计数随内容增长",
	countPayloadTokens(payloadBig, tokenizer) > countPayloadTokens(payloadBase, tokenizer) + 90,
	`${countPayloadTokens(payloadBase, tokenizer)} → ${countPayloadTokens(payloadBig, tokenizer)}`,
);
check(
	"payload 计数包含工具 schema",
	countPayloadTokens({ ...payloadBase, tools: [{ type: "function", function: { name: "bash", description: "run a command", parameters: { type: "object" } } }] }, tokenizer) > countPayloadTokens(payloadBase, tokenizer),
);
check(
	"role / type 的值不计入（结构键不算 token）",
	countPayloadTokens({ messages: [{ role: "user", content: "x" }] }, tokenizer) === countPayloadTokens({ messages: [{ role: "assistant", content: "x" }] }, tokenizer),
);
// 锁死"不许退回 chars/4"：中文上两者差 3 倍以上，任何比例估算都会露馅。
const zh = "上下文治理扩展的准入门控在工具结果进入对话之前执行截断并报告行号与续读命令".repeat(5);
const zhExact = countPayloadTokens({ messages: [{ role: "user", content: zh }] }, tokenizer);
const zhChars4 = Math.ceil(zh.length / 4);
check("中文 payload 不走 chars/4", zhExact > zhChars4 * 3, `精确=${zhExact} chars/4=${zhChars4}`);

// ---------------------------------------------------------------- 无锚点时的 system 开销
const systemProjection = (sections) => ({
	entries: [{ sourceEntry: { id: "s1", type: "message" }, messages: [{ role: "system", content: [], sections, toolsAdded: [{ name: "bash", description: "run a command" }] }] }],
});
const withSections = countSystemExtras(systemProjection({ docs: "x".repeat(400) }), tokenizer);
const withoutSections = countSystemExtras(systemProjection({}), tokenizer);
check("sections 计入 system 开销", withSections > withoutSections + 80, `${withSections} vs ${withoutSections}`);
check("toolsAdded 计入 system 开销", withoutSections > 0, String(withoutSections));
check("没有 system 消息时为 0", countSystemExtras({ entries: [{ messages: [{ role: "user", content: "hi" }] }] }, tokenizer) === 0);

// ---------------------------------------------------------------- 汇总
console.log(`\n${pass} passed, ${fail} failed`);
console.log(`service.log: ${serviceLog.length} 字符 / ${countLines(serviceLog)} 行 / ${serviceLogTokens} token`);
console.log(`50864 预算下 countToolResultTokens = ${countToolResultTokens(serviceLog.slice(0, 51200), tokenizer)}`);
if (fail > 0)
	process.exitCode = 1;
