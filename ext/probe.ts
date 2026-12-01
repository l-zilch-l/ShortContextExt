/**
 * 最小探针扩展：只把钩子被调用这件事打到控制台。
 * 加载方式：pi 用 jiti 直接加载本 .ts，无需构建。
 * 导出形式：**必须默认导出一个函数** (pi: ExtensionAPI) => void | Promise<void>
 *   —— 依据 dist/core/extensions/loader.js:507-511（jiti.import(..., {default:true}),
 *      非函数即报 "Extension does not export a valid factory function"）。
 */

// 纯类型导入，运行时被 jiti 擦除，不会触发模块解析。
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";

const TAG = "[probe]";

/** 把 content 里所有 text 片段拼起来（content 是 (TextContent|ImageContent)[]）。 */
function textOf(content: ToolResultEvent["content"]): string {
	let out = "";
	for (const part of content ?? []) {
		if (part && part.type === "text") out += part.text;
	}
	return out;
}

/** 先只按 char/4 粗估 token。 */
function estTokens(s: string): number {
	return Math.ceil(s.length / 4);
}

export default function probe(pi: ExtensionAPI): void {
	console.log(`${TAG} factory called — extension loaded`);

	// 1) tool_call：打印工具名
	pi.on("tool_call", (event) => {
		console.log(`${TAG} tool_call tool=${event.toolName} id=${event.toolCallId}`);
	});

	// 2) tool_result：工具名 + content 前 80 字符 + token 数(char/4)
	pi.on("tool_result", (event) => {
		const text = textOf(event.content);
		const head = text.slice(0, 80).replace(/\s+/g, " ");
		console.log(
			`${TAG} tool_result tool=${event.toolName} chars=${text.length} estTokens=${estTokens(text)} isError=${event.isError} head=${JSON.stringify(head)}`,
		);
	});

	// 3) context：messages 条数
	pi.on("context", (event) => {
		console.log(`${TAG} context messages=${event.messages.length}`);
	});

	pi.on("agent_end", () => {
		console.log(`${TAG} agent_end`);
	});
}
