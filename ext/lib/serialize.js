/**
 * 压缩用的对话序列化与提示词。
 *
 * 为什么要自己序列化：pi 自己的 `serializeConversation` 不带 thinking，
 * 而本项目的第一硬约束是"压缩时保留 CoT"（`00-goal.md` 约束④）。
 * 这里的逻辑是从早期实现 `compaction-utils.js` 搬过来的（那份已在真实会话上跑过），
 * 只把"哪些思考块保留"的规则原样保留：
 *
 *   - 只从**正常结束**的轮次里取思考（被截断/报错的轮次是半句，会把摘要带偏）；
 *   - 从后往前取，最近的思考一定整块保留；
 *   - 总字符超过 `thinkingBudgetChars` 就停，**绝不切半块**。
 */

/** 工具结果进摘要前最多保留多少字符——摘要不需要全文。 */
const TOOL_RESULT_MAX_CHARS = 2000;

export const SUMMARIZATION_SYSTEM_PROMPT =
	"You are a context summarization assistant. Read the conversation and produce the structured "
	+ "summary in the requested format. Do NOT continue the conversation, do NOT answer any question "
	+ "in it, and do NOT add commentary outside the summary.";

export function contentText(content, separator = "\n") {
	if (typeof content === "string")
		return content;
	if (!Array.isArray(content))
		return "";
	return content
		.filter((block) => block && block.type === "text")
		.map((block) => block.text ?? "")
		.join(separator);
}

function truncateForSummary(text, maxChars) {
	if (text.length <= maxChars)
		return text;
	return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/** 被输出上限/错误/中断切掉的轮次，思考没有结论。 */
function isTruncatedTurn(message) {
	const reason = message?.stopReason;
	return reason === "length" || reason === "error" || reason === "aborted";
}

/**
 * 把待摘要的消息序列化成文本。
 *
 * @param {any[]} messages
 * @param {{thinkingBlockRatio?: number, thinkingBudgetChars?: number}} [config]
 * @returns {string}
 */
export function serializeConversation(messages, config = {}) {
	const ratio = config.thinkingBlockRatio ?? 0.2;
	const budgetChars = config.thinkingBudgetChars ?? 6000;

	// 先收集：最新的思考一定保留，所以从后往前选。
	const thinkingBlocks = [];
	for (const message of messages) {
		if (message?.role !== "assistant" || isTruncatedTurn(message))
			continue;
		for (const block of message.content ?? []) {
			if (block?.type === "thinking" && block.thinking)
				thinkingBlocks.push(block.thinking);
		}
	}
	const candidateStart = thinkingBlocks.length - Math.ceil(thinkingBlocks.length * ratio);
	let firstKeptThinking = thinkingBlocks.length;
	let thinkingChars = 0;
	for (let i = thinkingBlocks.length - 1; i >= candidateStart; i--) {
		const size = thinkingBlocks[i].length;
		if (firstKeptThinking < thinkingBlocks.length && thinkingChars + size > budgetChars)
			break;
		thinkingChars += size;
		firstKeptThinking = i;
	}

	let thinkingIndex = 0;
	const parts = [];
	for (const message of messages) {
		if (message?.role === "user") {
			const text = contentText(message.content, "");
			if (text)
				parts.push(`[User]: ${text}`);
		}
		else if (message?.role === "assistant") {
			const toolCalls = [];
			const reasoning = [];
			for (const block of message.content ?? []) {
				if (block?.type === "toolCall") {
					const args = block.arguments ?? {};
					const argsText = Object.entries(args).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(", ");
					toolCalls.push(`${block.name}(${argsText})`);
				}
				else if (block?.type === "thinking" && block.thinking && !isTruncatedTurn(message)) {
					const keep = thinkingIndex >= firstKeptThinking;
					thinkingIndex++;
					if (keep)
						reasoning.push(block.thinking);
				}
			}
			if (reasoning.length > 0)
				parts.push(`[Assistant reasoning]: ${reasoning.join(" ... ")}`);
			const text = contentText(message.content);
			if (text)
				parts.push(`[Assistant]: ${text}`);
			if (toolCalls.length > 0)
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
		}
		else if (message?.role === "toolResult") {
			const text = contentText(message.content, "");
			if (text)
				parts.push(`[Tool result ${message.toolName ?? ""}]: ${truncateForSummary(text, TOOL_RESULT_MAX_CHARS)}`);
		}
	}
	return parts.join("\n\n");
}

/** 文件操作列表（pie 会把它写进 compaction 摘要的尾部）。 */
export function formatFileOps(fileOps) {
	if (!fileOps)
		return "";
	const modified = new Set([...(fileOps.edited ?? []), ...(fileOps.written ?? [])]);
	const readOnly = [...(fileOps.read ?? [])].filter((file) => !modified.has(file)).sort();
	const sections = [];
	if (readOnly.length > 0)
		sections.push(`<read-files>\n${readOnly.join("\n")}\n</read-files>`);
	if (modified.size > 0)
		sections.push(`<modified-files>\n${[...modified].sort().join("\n")}\n</modified-files>`);
	return sections.join("\n\n");
}

/**
 * 拼出摘要请求的 user 消息。
 *
 * 摘要要能"接着干活"，所以强制五个标题；`下一步` 要求写成可执行的命令/动作，
 * 而不是"继续处理"这类空话——弱模型最容易在这里丢信息。
 */
export function buildSummaryPrompt({ serialized, previousSummary, customInstructions, fileOps }) {
	const sections = [
		"Compress the conversation below into a summary that lets the work continue; do not continue the conversation, do not answer questions.",
		"",
		"Output format (use exactly these five headings; write \"none\" for empty sections):",
		"## Goal",
		"## Done",
		"## Key facts",
		"## Unresolved",
		"## Next step",
		"",
		"Requirements:",
		"- Key facts must include concrete file names, line numbers, numbers, or conclusions; no vague references like \"some file\" or \"the earlier result\".",
		"- Done: only verified work; do not include plans.",
		"- Next step: one command or action that can be executed directly.",
		"- Keep the total under 2000 words.",
	];
	if (previousSummary) {
		sections.push("", "Previous summary (update it: keep facts that still hold, drop outdated ones):", previousSummary);
	}
	const files = formatFileOps(fileOps);
	if (files)
		sections.push("", "Files involved:", files);
	if (customInstructions)
		sections.push("", `Additional requirements: ${customInstructions}`);
	sections.push("", "---- conversation starts ----", serialized, "---- conversation ends ----");
	return sections.join("\n");
}

/** 摘要超长时按行截断，避免压缩请求本身把窗口吃满。 */
export function clampSummary(summary, maxChars) {
	if (!maxChars || summary.length <= maxChars)
		return summary;
	const cut = summary.slice(0, maxChars);
	const lineBreak = cut.lastIndexOf("\n");
	return lineBreak > 0 ? cut.slice(0, lineBreak) : cut;
}
