/**
 * 本地 `tokenizer.json` 解析的单测（不联网、不依赖模型）。
 *
 * 跑法：node tests/unit-hf-tokenizer.mjs
 *
 * 覆盖：
 *   1. `(?i:...)` 翻译成 JS 可编译的形式；
 *   2. ByteLevel / Split(Regex) / Split(String) / Digits / Sequence 的解释；
 *   3. 解释不了的结构返回 null（调用方退回规则表）；
 *   4. 端到端：目录里有 tokenizer.json 时，**它优先于 pre 名字**。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ruleFromTokenizerJson, translateCaseInsensitive } from "../ext/lib/hf-tokenizer.js";
import { clearTokenizerCache, loadTokenizer, Tokenizer } from "../ext/lib/tokenizer.js";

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

// 1) (?i:) 翻译
const translated = translateCaseInsensitive("(?i:'s|'t|'re)|\\p{L}+");
check("(?i:) 被展开成大小写字符类", translated === "(?:'[sS]|'[tT]|'[rR][eE])|\\p{L}+", translated);
check("翻译后可以编译", (() => {
	try {
		new RegExp(translated, "gu");
		return true;
	}
	catch {
		return false;
	}
})());

// 2) 各种结构
const byteLevel = ruleFromTokenizerJson({ pre_tokenizer: { type: "ByteLevel", add_prefix_space: false } });
check("ByteLevel 单独出现 → GPT-2 隐式正则", byteLevel?.patterns.length === 1 && byteLevel.patterns[0].includes("\\p{L}+"), JSON.stringify(byteLevel));

const sequence = ruleFromTokenizerJson({
	pre_tokenizer: {
		type: "Sequence",
		pretokenizers: [
			{ type: "Split", pattern: { Regex: "\\s+|\\w+" }, behavior: "Isolated", invert: false },
			{ type: "ByteLevel" },
		],
	},
});
check("Sequence 取到 Split 的正则", sequence?.patterns[0] === "\\s+|\\w+", JSON.stringify(sequence));

const literal = ruleFromTokenizerJson({ pre_tokenizer: { type: "Split", pattern: { String: "." } } });
check("Split(String) 按字面量转义", literal?.patterns[0] === "\\.", JSON.stringify(literal));

const digits = ruleFromTokenizerJson({ pre_tokenizer: { type: "Digits", individual_digits: true } });
check("Digits(individual) → \\p{N}", digits?.patterns[0] === "\\p{N}", JSON.stringify(digits));
const digitRuns = ruleFromTokenizerJson({ pre_tokenizer: { type: "Digits", individual_digits: false } });
check("Digits(runs) → \\p{N}+", digitRuns?.patterns[0] === "\\p{N}+", JSON.stringify(digitRuns));

check("缺 pre_tokenizer 返回 null", ruleFromTokenizerJson({}) === null);
check("behavior=Merged 返回 null", ruleFromTokenizerJson({ pre_tokenizer: { type: "Split", pattern: { Regex: "x" }, behavior: "Merged" } }) === null);
check("未知类型返回 null", ruleFromTokenizerJson({ pre_tokenizer: { type: "Punctuation" } }) === null);

// 3) 端到端：tokenizer.json 优先于 pre 名字
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "hf-tokenizer-"));
const writeDir = (name, tokenizerJson) => {
	const dir = path.join(workDir, name);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, "vocab.json"), JSON.stringify({ a: 0, b: 1, ab: 2, ba: 3 }));
	fs.writeFileSync(path.join(dir, "merges.txt"), "#version: 0.2\na b\n");
	fs.writeFileSync(path.join(dir, "tokenizer.json"), JSON.stringify(tokenizerJson));
	return dir;
};

// pre 名字故意写成不存在的类型——如果 tokenizer.json 没生效，这里会抛错
const implicitDir = writeDir("implicit", {
	model: "gpt2",
	pre: "definitely-not-a-real-pre",
	vocab_size: 4,
	n_merges: 1,
	pre_tokenizer: { type: "ByteLevel" },
});
clearTokenizerCache();
const implicit = loadTokenizer(implicitDir);
check("tokenizer.json 生效（未知 pre 名也能加载）", implicit.ruleSource === "tokenizer.json", implicit.ruleSource);
check("ByteLevel 下 ab 走合并 → 1 token", implicit.count("ab") === 1, String(implicit.count("ab")));

const splitDir = writeDir("split", {
	model: "gpt2",
	pre: "definitely-not-a-real-pre",
	pre_tokenizer: { type: "Split", pattern: { Regex: "a|b" }, behavior: "Isolated" },
});
clearTokenizerCache();
const split = loadTokenizer(splitDir);
check("Split 正则生效：a、b 被切开 → 2 token", split.count("ab") === 2, String(split.count("ab")));
check("多正则语义：拼回去不变", split._split("ab").join("") === "ab");

// 解释不了 → 退回规则表（这里的 pre=gpt2 是已知名字）
const fallbackDir = writeDir("fallback", {
	model: "gpt2",
	pre: "gpt2",
	pre_tokenizer: { type: "Punctuation" },
});
clearTokenizerCache();
const fallback = loadTokenizer(fallbackDir);
check("解释不了时退回规则表", fallback.ruleSource === "pre-table", String(fallback.ruleSource));

// ignore_merges 来自 tokenizer.json 的 model.ignore_merges（HF 原生写法：model 是对象）
const ignoreDir = writeDir("ignore", {
	model: { type: "BPE", ignore_merges: true },
	pre: "definitely-not-a-real-pre",
	pre_tokenizer: { type: "ByteLevel" },
});
clearTimer();
const ignoring = loadTokenizer(ignoreDir);
check("HF 写法 model.ignore_merges 生效", ignoring.ignoreMerges === true, String(ignoring.ignoreMerges));
check("ignore_merges 认词表条目（ba 没有合并规则）", ignoring.count("ba") === 1, String(ignoring.count("ba")));

const plainDir = writeDir("plain", {
	model: { type: "BPE" },
	pre: "definitely-not-a-real-pre",
	pre_tokenizer: { type: "ByteLevel" },
});
clearTimer();
const plain = loadTokenizer(plainDir);
check("没有 ignore_merges 时为 false", plain.ignoreMerges === false, String(plain.ignoreMerges));
check("没有 ignore_merges 时 ba 按字符数", plain.count("ba") === 2, String(plain.count("ba")));

function clearTimer() {
	clearTokenizerCache();
}

// 只有 tokenizer.json 的目录（词表与合并规则都在 model 里，HF 原始形状）
const onlyJsonDir = path.join(workDir, "only-json");
fs.mkdirSync(onlyJsonDir, { recursive: true });
fs.writeFileSync(path.join(onlyJsonDir, "tokenizer.json"), JSON.stringify({
	model: {
		type: "BPE",
		ignore_merges: false,
		vocab: { a: 0, b: 1, ab: 2 },
		merges: [["a", "b"]],
	},
	pre_tokenizer: { type: "ByteLevel" },
}));
clearTokenizerCache();
const onlyJson = loadTokenizer(onlyJsonDir);
check("只有 tokenizer.json 也能装载", onlyJson.ruleSource === "tokenizer.json" && onlyJson.ranks.size === 1, `${onlyJson.ruleSource}/${onlyJson.ranks.size}`);
check("只有 tokenizer.json 时计数正确", onlyJson.count("ab") === 1, String(onlyJson.count("ab")));

fs.rmSync(workDir, { recursive: true, force: true });
clearTokenizerCache();

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
