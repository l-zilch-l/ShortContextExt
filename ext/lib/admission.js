/**
 * P6 准入控制：工具结果进入上下文**之前**，按剩余预算精确截断。
 *
 * 这里全是纯函数（不碰 pi、不碰 IO），所以能用 node 直接单测。
 * 钩子层在 `ext/harness.ts`，只负责"算 room / 记账 / 调这里"。
 *
 * 语义（硬边界，不引入 truncateOnlyIfSavesRatio）：
 *
 *   cost ≤ room                       → 整条放行
 *   room < minUsefulFragmentTokens    → 不给内容，让模型换更窄的范围
 *   否则                              → 截断到行边界 + 报行号 + 给续读命令
 *
 * 为什么不能报 token 数：模型看不到 token，只能看到行。报"少了一半"它没法行动。
 */
import { TOOL_RESULT_FRAMING_TOKENS, countToolResultTokens } from "./tokenizer.js";

/** 截断提示语预留的 token。真实长度略有浮动，填完后还会再校一次。 */
export const MARKER_RESERVE_TOKENS = 120;

/** 行数：行尾的 `\n` 不再额外算一行。 */
export function countLines(text) {
	if (!text)
		return 0;
	let n = 0;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10)
			n++;
	}
	return text.endsWith("\n") ? n : n + 1;
}

/**
 * 把截断点回退到最后一个完整行（含换行符）。没有换行时返回 -1。
 * 这样报出来的行号是真的，"从第 N 行接着读"才对得上。
 */
export function snapToLineBoundary(text) {
	const i = text.lastIndexOf("\n");
	return i >= 0 ? i + 1 : -1;
}

/**
 * 把一段文本按 token 预算截到最长的前缀（二分字符位置）。
 * `slice` 到某个字符数并不等于截到某个 token 数。
 */
export function truncateToTokens(tokenizer, text, budget) {
	if (budget <= 0)
		return "";
	if (tokenizer.count(text) <= budget)
		return text;
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (tokenizer.count(text.slice(0, mid)) <= budget)
			low = mid;
		else
			high = mid - 1;
	}
	return text.slice(0, low);
}

/**
 * 省略区间里**最多能取多少行**才装得进 `budget`。
 *
 * 不按平均行长估——那对"前面短行、后面一大段 JSON"会估偏，估多了模型下次还是被截。
 * 直接对行数二分，结果就是准的。几十 KB 的日志只需十次左右。
 */
export function fitLinesToBudget(tokenizer, text, budget) {
	if (!text || budget <= 0)
		return 0;
	const lines = text.split("\n");
	if (lines.length <= 1)
		return tokenizer.count(text) <= budget ? lines.length : 0;
	let low = 0;
	let high = lines.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (tokenizer.count(lines.slice(0, mid).join("\n")) <= budget)
			low = mid;
		else
			high = mid - 1;
	}
	return low;
}

/**
 * 截断提示语。**报行号 + 给续读命令**，不报 token 数。
 *
 * 三条硬性要求（早期实现踩出来的）：
 *   1. 报行号，不报 token 数；
 *   2. 截断点回退到完整行，否则报的行号是错的；
 *   3. `limit` 对省略区间做 token 二分算出来，不能按平均行长估。
 */
export function buildTruncationMarker({ tokenizer, keptText, fullText, room, toolName }) {
	const omitted = fullText.slice(keptText.length);
	const keptLines = countLines(keptText);
	const totalLines = countLines(fullText);
	if (totalLines <= 1) {
		// 单行内容（压缩过的 JS、一行 JSON）：没有行号可用，改报字符位置。
		const keptChars = keptText.length;
		const nextChars = truncateToTokens(tokenizer, omitted, room).length;
		const more = nextChars > 0 ? Math.max(1, nextChars) : 0;
		return `\n\n[... omitted from character ${keptChars + 1} (total ${fullText.length} characters, no line breaks) ...]\n` +
			(more > 0
				? `Continue with: bash -c "tail -c +${keptChars + 1} <file> | head -c ${more}"`
				: `No room left for a usable chunk; use a narrower range.`);
	}
	const firstOmitted = keptLines + 1;
	const fits = fitLinesToBudget(tokenizer, omitted, room);
	const head = `\n\n[... lines ${firstOmitted}-${totalLines} omitted` +
		` (total ${totalLines} lines; this result has the first ${keptLines}) ...]\n`;
	if (toolName === "read") {
		return `${head}Continue reading: read(offset=${firstOmitted}${fits > 0 ? `, limit=${fits}` : ""})`;
	}
	const tail = fits > 0
		? `tail -n +${firstOmitted} | head -n ${fits}`
		: `tail -n +${firstOmitted}`;
	return `${head}Re-run for the rest: <original command> | ${tail} (do not re-run the full command unchanged)`;
}

function toBlocks(content) {
	if (typeof content === "string")
		return [{ type: "text", text: content }];
	return Array.isArray(content) ? content : [];
}

/**
 * 逐块吃预算，截断点回退到行边界，并在末尾拼上提示语。
 * 只处理文本块；图片块在预算还够时原样保留。
 */
function truncateContent({ blocks, room, tokenizer, toolName }) {
	let budget = Math.max(0, room - TOOL_RESULT_FRAMING_TOKENS - MARKER_RESERVE_TOKENS);
	let dropped = false;
	let cutBlock = -1;
	const trimmed = [];
	for (const block of blocks) {
		if (!block || block.type !== "text" || !block.text) {
			if (!dropped && budget > 0)
				trimmed.push(block);
			continue;
		}
		if (budget <= 0) {
			dropped = true;
			continue;
		}
		const blockTokens = tokenizer.count(block.text);
		if (blockTokens <= budget) {
			trimmed.push(block);
			budget -= blockTokens;
			continue;
		}
		let head = truncateToTokens(tokenizer, block.text, budget);
		const snap = snapToLineBoundary(head);
		if (snap >= 0)
			head = head.slice(0, snap);
		trimmed.push({ ...block, text: head });
		cutBlock = trimmed.length - 1;
		budget = 0;
		dropped = true;
	}
	// 预算连一个块都装不下：整条结果只剩提示语。
	if (cutBlock < 0)
		cutBlock = trimmed.length - 1;
	const firstText = blocks.find((b) => b && b.type === "text" && b.text)?.text ?? "";
	let keptText = cutBlock >= 0 ? (trimmed[cutBlock].text ?? "") : "";
	let marker = buildTruncationMarker({ tokenizer, keptText, fullText: firstText, room, toolName });
	// 提示语预留是估的，这里按实际长度再校两次，保证总量落在 room 内。
	for (let pass = 0; pass < 2; pass++) {
		const total = tokenizer.count(keptText) + tokenizer.count(marker) + TOOL_RESULT_FRAMING_TOKENS;
		if (total <= room)
			break;
		const excess = total - room;
		const shrunk = truncateToTokens(tokenizer, keptText, Math.max(0, tokenizer.count(keptText) - excess - 4));
		const snap = snapToLineBoundary(shrunk);
		keptText = snap > 0 ? shrunk.slice(0, snap) : shrunk;
		marker = buildTruncationMarker({ tokenizer, keptText, fullText: firstText, room, toolName });
	}
	const out = cutBlock >= 0
		? [...trimmed.slice(0, cutBlock), { ...trimmed[cutBlock], text: `${keptText}${marker}` }, ...trimmed.slice(cutBlock + 1)]
		: [{ type: "text", text: marker.trimStart() }];
	return { content: out, keptText };
}

/**
 * "下一步该怎么缩小范围"的提示。必须跟着**实际可用的工具**走：
 * 只给 bash 的会话里告诉模型去调 `read(offset=...)` 是指向一个不存在的工具。
 */
export function narrowerRetryHint(toolName) {
	if (toolName === "read")
		return "read with offset/limit (e.g. offset=1, limit=50)";
	if (toolName === "bash")
		return "bash with head -n 50 / sed -n '1,50p' / grep -n";
	return "a narrower range (head -n 50, grep -n, or paginated reads)";
}

/** 不给内容时的提示语：碎片太小，模型会以为"我读到文件了"。 */
export function buildDropNotice({ room, cost, toolName }) {
	return `[overrun] Only ${room} tokens of context remain (this result needs ${cost}), ` +
		`so even a fragment would not be useful and nothing was returned.\n` +
		`Probe with a narrower range first: ${narrowerRetryHint(toolName)}. Do not re-run the same command unchanged.`;
}

/**
 * 准入判定与改造。
 *
 * @param {object} args
 * @param {unknown} args.content 工具结果的 content（string | (TextContent|ImageContent)[]）
 * @param {number} args.room 这条结果最多能占多少 token
 * @param {object} args.tokenizer 分词器
 * @param {string} args.toolName
 * @param {number} args.minUsefulFragmentTokens
 * @returns {{action:"pass"|"truncate"|"drop", content:unknown, admittedTokens:number, cost:number}}
 */
export function admitToolResult({ content, room, tokenizer, toolName, minUsefulFragmentTokens }) {
	const cost = countToolResultTokens(content, tokenizer) ?? 0;
	// 硬边界：装得下就整条放行。不引入"省得不多就不截"的比例——那会造成 ceiling 越界。
	if (cost <= room)
		return { action: "pass", content, admittedTokens: cost, cost };
	// 碎片小到没有判断价值时，宁可不给内容。
	if (room < minUsefulFragmentTokens) {
		const notice = [{ type: "text", text: buildDropNotice({ room, cost, toolName }) }];
		return {
			action: "drop",
			content: notice,
			admittedTokens: countToolResultTokens(notice, tokenizer) ?? 0,
			cost,
		};
	}
	const blocks = toBlocks(content);
	if (!blocks.some((b) => b && b.type === "text" && b.text))
		return { action: "pass", content, admittedTokens: cost, cost };
	const { content: truncated } = truncateContent({ blocks, room, tokenizer, toolName });
	return {
		action: "truncate",
		content: truncated,
		admittedTokens: countToolResultTokens(truncated, tokenizer) ?? 0,
		cost,
	};
}
