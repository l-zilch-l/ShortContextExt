/**
 * `detectPrePattern` 的单测：用 mock fetch 当 llama.cpp，不依赖真实模型。
 *
 * 跑法：node tests/unit-pre-detect.mjs
 */
import { detectPrePattern } from "../ext/lib/pre-detect.js";
import { Tokenizer } from "../ext/lib/tokenizer.js";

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

// ranks 让"连续的 a"能合并成一个 token，规则差异就会体现成计数差异。
const ranks = new Map([
	["a a", 0],
	["aa a", 1],
	["aaa a", 2],
	["aaaa a", 3],
	["aaaaa a", 4],
]);
const samples = ["aaa", "aaaaa", "aa"];

const candidates = {
	"a-run": /a+/gu,
	"a-single": /a/gu,
	"a-pair": /a{2}/gu,
};

/** 让 mock 服务器按某个规则回答，模拟"服务器真实使用的规则"。 */
function mockOracle(pattern) {
	const oracle = new Tokenizer(ranks, pattern);
	let calls = 0;
	globalThis.fetch = async (url, init) => {
		if (url !== "http://mock/tokenize")
			throw new Error(`unexpected url: ${url}`);
		const { content } = JSON.parse(init.body);
		calls++;
		return {
			ok: true,
			json: async () => ({ tokens: Array.from({ length: oracle.count(content) }, (_, i) => i) }),
		};
	};
	return () => calls;
}

const calls = mockOracle(candidates["a-single"]);
const detected = await detectPrePattern({ base: "http://mock/", ranks, samples, candidates });
check("识别出正确规则", detected.name === "a-single", JSON.stringify(detected));
check("每个样本只问一次 oracle", calls() === samples.length, String(calls()));
check("返回的 rule 可直接计数", new Tokenizer(ranks, detected.rule).count("aaa") === 3);

// 多条候选在样本上等价：报 ambiguous 而不是静默选第一个
mockOracle(candidates["a-single"]);
const ambiguous = await detectPrePattern({
	base: "http://mock",
	ranks,
	samples,
	candidates: { x: /a/gu, y: /a/gu },
});
check("等价候选会报 ambiguous", Array.isArray(ambiguous.ambiguous) && ambiguous.ambiguous.join(",") === "x,y", JSON.stringify(ambiguous));

// 没有候选对得上：抛错并给出最接近的一条
mockOracle(candidates["a-single"]);
try {
	await detectPrePattern({ base: "http://mock", ranks, samples, candidates: { "a-run": /a+/gu } });
	check("全都不对时会抛错", false);
}
catch (error) {
	check("全都不对时会抛错", error instanceof Error && error.message.includes("自动识别失败"), error.message);
}

// oracle 不可用：/tokenize 返回 404 时明确报错
globalThis.fetch = async () => ({ ok: false, status: 404 });
try {
	await detectPrePattern({ base: "http://mock", ranks, samples, candidates });
	check("/tokenize 不可用时报错", false);
}
catch (error) {
	check("/tokenize 不可用时报错", error instanceof Error && error.message.includes("HTTP 404"), error.message);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
