/**
 * 压缩序列化的单元测试（不需要模型）。
 *
 * 跑法：node tests/unit-serialize.mjs
 *
 * 锁住的是"保留思考"这条硬约束（00-goal.md 约束④）的边界：
 *   - 正常结束的轮次才带思考；
 *   - 被截断/报错/中断的轮次不带（半句思考会把摘要带偏）；
 *   - 从后往前取，最近的一块永远整块保留，绝不切半块；
 *   - 工具结果进摘要前必须截断，否则压缩请求自己就爆窗口。
 */
import { buildSummaryPrompt, clampSummary, formatFileOps, serializeConversation } from "../ext/lib/serialize.js";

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

const assistant = (blocks, stopReason = "stop") => ({ role: "assistant", content: blocks, stopReason, usage: {} });
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const toolResult = (text) => ({ role: "toolResult", toolName: "read", toolCallId: "c1", content: [{ type: "text", text }] });

// ---------------------------------------------------------------- 思考保留
const normal = [
	user("do it"),
	assistant([
		{ type: "thinking", thinking: "先看文件结构" },
		{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.js" } },
	]),
	toolResult("file body"),
	assistant([{ type: "thinking", thinking: "结论是 X" }, { type: "text", text: "done" }]),
];
const serialized = serializeConversation(normal, { thinkingBlockRatio: 1, thinkingBudgetChars: 10000 });
check("正常轮次的思考进摘要", serialized.includes("[Assistant reasoning]") && serialized.includes("先看文件结构"));
check("第二段思考也进摘要", serialized.includes("结论是 X"));
check("工具调用带参数", serialized.includes("read(path=\"a.js\")"));
check("工具结果带角色标记", serialized.includes("[Tool result read]"));

// ---------------------------------------------------------------- 截断轮次
const truncated = [
	user("go"),
	assistant([{ type: "thinking", thinking: "这句只有前提" }], "length"),
];
const truncatedText = serializeConversation(truncated, { thinkingBlockRatio: 1, thinkingBudgetChars: 10000 });
check("被输出上限截断的轮次不贡献思考", !truncatedText.includes("这句只有前提"), truncatedText);

const errored = [user("go"), assistant([{ type: "thinking", thinking: "报错前的半句" }], "error")];
check("报错轮次不贡献思考", !serializeConversation(errored, { thinkingBlockRatio: 1 }).includes("报错前的半句"));

const aborted = [user("go"), assistant([{ type: "thinking", thinking: "中断前的半句" }], "aborted")];
check("中断轮次不贡献思考", !serializeConversation(aborted, { thinkingBlockRatio: 1 }).includes("中断前的半句"));

// ---------------------------------------------------------------- 思考预算
// 4 段思考，每段 100 字符；比例 0.5 → 只取最后 2 段；预算 150 → 只装得下最后 1 段整块
const many = [user("go")];
for (let i = 0; i < 4; i++)
	many.push(assistant([{ type: "thinking", thinking: `${i}${"x".repeat(99)}` }, { type: "text", text: `r${i}` }]));
const halfByBudget = serializeConversation(many, { thinkingBlockRatio: 1, thinkingBudgetChars: 150 });
check("预算只留最后整块", halfByBudget.includes("3" + "x".repeat(99)) && !halfByBudget.includes("2" + "x".repeat(99)), halfByBudget.slice(0, 200));
check("最近的思考一定保留", halfByBudget.includes("3" + "x".repeat(99)));

// ---------------------------------------------------------------- 工具结果截断
const big = "y".repeat(5000);
const truncatedTool = serializeConversation([user("go"), toolResult(big)]);
check("工具结果截到 2000 字符", truncatedTool.includes("more characters truncated"), String(truncatedTool.length));
check("工具结果没有整段进摘要", truncatedTool.length < 2500, String(truncatedTool.length));

// ---------------------------------------------------------------- 文件列表
const fileOps = { read: new Set(["b.js", "a.js"]), edited: new Set(["c.js"]), written: new Set() };
const files = formatFileOps(fileOps);
check("只读文件单独列出", files.includes("<read-files>\na.js\nb.js\n</read-files>"), files);
check("改过的文件单独列出", files.includes("<modified-files>\nc.js\n</modified-files>"));
check("读过的文件若被改过就不算只读", !files.includes("c.js\n</read-files>"));

// ---------------------------------------------------------------- 提示词与截断
const prompt = buildSummaryPrompt({
	serialized: "[User]: hi",
	previousSummary: "旧摘要内容",
	customInstructions: "重点保留命令",
	fileOps,
});
check("摘要提示词带五个标题", ["## Goal", "## Done", "## Key facts", "## Unresolved", "## Next step"].every((h) => prompt.includes(h)));
check("摘要提示词带上一版摘要", prompt.includes("旧摘要内容"));
check("摘要提示词带额外要求", prompt.includes("重点保留命令"));

const long = `${"z".repeat(100)}\n${"z".repeat(100)}\n${"z".repeat(100)}`;
const clamped = clampSummary(long, 150);
check("摘要按行截断（切在第一个换行处）", clamped === "z".repeat(100), `len=${clamped.length}`);
check("摘要不超上限", clampSummary("short", 4000) === "short");

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
