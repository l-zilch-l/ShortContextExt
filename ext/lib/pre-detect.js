/**
 * 未知 `tokenizer.ggml.pre` 的自动识别。
 *
 * 思路：llama.cpp 的 `/tokenize` 是现成的 oracle。把已知的候选规则逐个拿去数
 * 同一组样本，谁和服务器**逐项相等**就用谁——规则是从服务器反推出来的，
 * 不是按名字猜的。
 *
 * 只在启动时跑一次（约 10 次 `/tokenize`），识别结果由调用方记进内存。
 */
import { PRE_RULES } from "./pre-rules.js";
import { Tokenizer } from "./tokenizer.js";

/** 识别用的样本：覆盖大小写、缩写、数字、CJK、代码、URL、空白、组合符。 */
export const DETECT_SAMPLES = [
	"hello world",
	"The quick brown fox jumps over the lazy dog.",
	"don't stop, it's 2024 and I've seen 12,345.67 dollars",
	"1234567890",
	"3.14159e-10",
	"中文测试，包含标点。还有数字 42 和英文 mixed",
	"def f(x):\n    return x * 2  # 注释\n",
	"{\"a\":1,\"b\":[1,2,3]}",
	"http://127.0.0.1:8080/v1/models?x=1&y=2",
	"  leading  and\tdouble\tspaces ",
	"emoji 😀🎉 mixed",
	"e\u0301 combining acute",
	"> 引用行\n- 列表项\n\n段落结束。",
	"SELECT * FROM t WHERE id=42 AND name LIKE '%x%';",
	// 区分 o200k 与 qwen35 的关键：标点串 + 换行 + 斜杠（o200k 会把 / 也吞掉）
	"================\n\n/**",
	"----\n\n// 注释",
	"****\n\n/* 文档 */",
	"!!!\n\n/*",
];

/** 候选 = 规则表里所有互不相同的规则（按正则内容去重，别名不重复试）。 */
export const DETECT_CANDIDATES = (() => {
	const candidates = {};
	const seen = new Set();
	for (const [name, rule] of Object.entries(PRE_RULES)) {
		// patterns 里可能是字符串，也可能是 RegExp——统一取 source。
		const key = rule.patterns.map((pattern) => pattern.source ?? String(pattern)).join("\u0000")
			+ `|${Boolean(rule.ignoreMerges)}`;
		if (seen.has(key))
			continue;
		seen.add(key);
		candidates[name] = rule;
	}
	return candidates;
})();

/**
 * 反推预切分规则。
 *
 * @param {object} options
 * @param {string} options.base   llama.cpp 地址，例如 http://127.0.0.1:8080
 * @param {Map<string, number>} options.ranks  分词表的合并规则
 * @param {string} [options.pre] 分词表声明的名字，多条候选等价时按它决胜（qwen36 → qwen35）
 * @param {string[]} [options.samples]
 * @param {Record<string, {patterns: RegExp[]}>} [options.candidates]  默认用 DETECT_CANDIDATES
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{name: string, rule: {patterns: RegExp[]}, ambiguous?: string[]}>}
 * @throws 所有候选都对不上时抛错，并给出最接近的一条
 */
export async function detectPrePattern({ base, ranks, pre, samples = DETECT_SAMPLES, candidates = DETECT_CANDIDATES, timeoutMs = 5000 }) {
	const url = base.replace(/\/+$/, "");

	// 先问一次 oracle，别为每个候选重复问。
	const oracle = [];
	for (const text of samples) {
		const response = await fetch(`${url}/tokenize`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ content: text, add_special: false }),
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok)
			throw new Error(`${url}/tokenize 返回 HTTP ${response.status}`);
		const body = await response.json();
		if (!Array.isArray(body?.tokens))
			throw new Error(`${url}/tokenize 没有返回 tokens 数组`);
		oracle.push(body.tokens.length);
	}

	const results = [];
	for (const [name, rule] of Object.entries(candidates)) {
		const tokenizer = new Tokenizer(ranks, rule);
		const misses = [];
		for (let i = 0; i < samples.length; i++) {
			const ours = tokenizer.count(samples[i]);
			if (ours !== oracle[i])
				misses.push(`${JSON.stringify(samples[i]).slice(0, 32)}：ours=${ours} llama=${oracle[i]}`);
		}
		results.push({ name, rule, matched: samples.length - misses.length, misses });
	}

	const perfect = results.filter((result) => result.matched === samples.length);
	if (perfect.length > 0) {
		// 多条候选在样本上等价时，按"和声明名的最长公共前缀"决胜（qwen36 → qwen35）；
		// 仍然并列就取第一个，并把等价集合报出来。
		const ranked = [...perfect].sort((a, b) => nameAffinity(pre, b.name) - nameAffinity(pre, a.name));
		const chosen = ranked[0];
		return perfect.length === 1
			? { name: chosen.name, rule: chosen.rule }
			: { name: chosen.name, rule: chosen.rule, ambiguous: perfect.map((result) => result.name) };
	}

	const best = [...results].sort((a, b) => b.matched - a.matched)[0];
	throw new Error(`自动识别失败：最接近的候选 ${best.name} 只对 ${best.matched}/${samples.length}`
		+ `（首个不一致：${best.misses[0]}）`);
}

/** 声明名与候选名的公共前缀长度，用来在等价候选里决胜。 */
function nameAffinity(pre, name) {
	if (!pre)
		return 0;
	const declared = String(pre).toLowerCase();
	const candidate = name.toLowerCase();
	let index = 0;
	while (index < declared.length && index < candidate.length && declared[index] === candidate[index])
		index++;
	return index;
}
