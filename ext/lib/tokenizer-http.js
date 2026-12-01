/**
 * `tokenizer: "http://127.0.0.1:8080"` 这种写法的支持。
 *
 * **只做两件事，而且只在启动时做：**
 *   1. `/props` → `model_path`：把端口解析成本机的 GGUF 路径（不用手抄路径）；
 *   2. `/tokenize` 抽样自检：确认本地表数出来的 token 和服务器一致（防 pre 规则不对）。
 *
 * **运行期不走 HTTP。** 原因：
 *   - 热路径（准入截断）一次要做十几次 token 二分，每次都是整段文本；
 *   - 引擎重启/网络抖动会让准入直接失效；
 *   - 本地读表一次约 400ms，之后零成本。
 */
import fs from "node:fs";

/** 形如 http://… / https://… 才算端口写法；Windows 路径不会被误判。 */
export function isHttpSource(source) {
	return typeof source === "string" && /^https?:\/\//i.test(source);
}

/**
 * 端口写法的规范形式是 `http://ip:port/tokenize`（就是 llama.cpp 的端点名）。
 *
 * 后缀只作标记"这是分词表来源"，免得和 WebUI 地址混淆；它也**就是真正的端点**，
 * 所以剥不剥都一样。同源的 `/tokenizer` 或不带后缀也接受。
 */
export function normalizeTokenizerBase(url) {
	return url.trim().replace(/\/+$/, "").replace(/\/(tokenizer|tokenize)$/i, "");
}

/**
 * 问服务器要模型文件路径。
 * @param {string} url 例如 http://127.0.0.1:8080/tokenize
 * @returns {Promise<{base: string, modelPath: string}>}
 */
export async function resolveTokenizerUrl(url, { timeoutMs = 3000 } = {}) {
	const base = normalizeTokenizerBase(url);
	const response = await fetch(`${base}/props`, { signal: AbortSignal.timeout(timeoutMs) });
	if (!response.ok)
		throw new Error(`${base}/props 返回 HTTP ${response.status}`);
	const props = await response.json();
	const modelPath = props?.model_path;
	if (!modelPath)
		throw new Error(`${base}/props 里没有 model_path（这个服务不是 llama.cpp？）`);
	if (!fs.existsSync(modelPath))
		throw new Error(`${base} 报告的模型路径在本机不可读：${modelPath}`);
	return { base, modelPath };
}

/** 自检用的样本：英文/中文/长数字/制表符，覆盖几种最容易暴露规则错误的情况。 */
export const SELF_CHECK_SAMPLES = [
	"hello world",
	"上下文治理扩展在工具结果进入对话之前执行截断",
	"1234567890",
	"a\t b",
];

/**
 * 用 `/tokenize` 核对本地表的计数。
 * @returns {Promise<{ok: boolean, reason?: string, mismatches?: any[]}>}
 */
export async function selfCheckTokenizer(url, tokenizer, { timeoutMs = 5000 } = {}) {
	const base = normalizeTokenizerBase(url);
	const mismatches = [];
	for (const text of SELF_CHECK_SAMPLES) {
		const response = await fetch(`${base}/tokenize`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: text, add_special: false }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok)
			return { ok: false, reason: `${base}/tokenize 返回 HTTP ${response.status}` };
		const body = await response.json();
		if (!Array.isArray(body?.tokens))
			return { ok: false, reason: `${base}/tokenize 没有返回 tokens 数组` };
		const ours = tokenizer.count(text);
		if (ours !== body.tokens.length)
			mismatches.push({ text, ours, server: body.tokens.length });
	}
	return { ok: mismatches.length === 0, mismatches };
}
