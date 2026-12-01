/**
 * 预切分规则表（`pre-rules.js`）的单测：不依赖真实模型。
 *
 * 跑法：node tests/unit-pre-rules.mjs
 *
 * 覆盖：
 *   1. 表里每条规则都能编译（含 DeepSeek 的大字符类、GPT-4o 的前瞻）；
 *   2. 切分无损：拼回去必须等于原文（多正则的情况也要）；
 *   3. 各家族的规范行为（数字分组、大小写、空白）；
 *   4. `ignore_merges`：片段本身是词表条目时算 1 个 token；
 *   5. 别名解析（llama-bpe → llama3）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PRE_RULES, knownPreNames, resolvePre } from "../ext/lib/pre-rules.js";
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

const names = Object.keys(PRE_RULES);
const tokenizerOf = (rule) => new Tokenizer(new Map(), rule);

// 1) 全部可编译
for (const name of names) {
	try {
		check(`规则可编译：${name}`, tokenizerOf(PRE_RULES[name]).patterns.length > 0);
	}
	catch (error) {
		check(`规则可编译：${name}`, false, error.message);
	}
}

// 2) 切分无损
const mixed = "Hello, 世界! 42 apples\n\tnext line — don't stop。终わり 😀\r\n";
for (const name of names) {
	const pieces = tokenizerOf(PRE_RULES[name])._split(mixed);
	check(`切分无损：${name}`, pieces.join("") === mixed, JSON.stringify(pieces.slice(0, 8)));
}

// 3) 规范行为
const llama3 = tokenizerOf(PRE_RULES.llama3);
check("llama3 数字按 1–3 位", JSON.stringify(llama3._split("1234567")) === JSON.stringify(["123", "456", "7"]), JSON.stringify(llama3._split("1234567")));
check("llama3 前导空格跟着单词", JSON.stringify(llama3._split("The capital of France is")) === JSON.stringify(["The", " capital", " of", " France", " is"]), JSON.stringify(llama3._split("The capital of France is")));

const qwen2 = tokenizerOf(PRE_RULES.qwen2);
check("qwen2 数字按单字符", JSON.stringify(qwen2._split("1234")) === JSON.stringify(["1", "2", "3", "4"]), JSON.stringify(qwen2._split("1234")));

const gpt2 = tokenizerOf(PRE_RULES.gpt2);
check("gpt2 数字连成一串", JSON.stringify(gpt2._split("1234")) === JSON.stringify(["1234"]), JSON.stringify(gpt2._split("1234")));

// 4) ignore_merges：词表里有 "ab"，没有 "a b" 合并规则
const ranks = new Map();
const plain = new Tokenizer(ranks, PRE_RULES.llama3);
const ignoring = new Tokenizer(ranks, PRE_RULES.llama3, { ignoreMerges: true, vocab: new Set(["ab"]) });
check("无 ignore_merges 时按字符数", plain.count("ab") === 2, String(plain.count("ab")));
check("有 ignore_merges 时认词表条目", ignoring.count("ab") === 1, String(ignoring.count("ab")));
check("ignore_merges 只对整片生效", ignoring.count("abc") === 3, String(ignoring.count("abc")));

// 5) 别名
check("别名 llama-bpe → llama3", resolvePre("llama-bpe") === PRE_RULES.llama3);
check("别名 glm4 → chatglm4", resolvePre("glm4") === PRE_RULES.chatglm4);
check("别名 gpt-4o → gpt4o", resolvePre("gpt-4o") === PRE_RULES.gpt4o);
check("大小写不敏感", resolvePre("QWEN35") === PRE_RULES.qwen35);
check("未知名字返回 undefined", resolvePre("definitely-not-real") === undefined);
check("别名数量远多于 canonical", knownPreNames().length > names.length, `${knownPreNames().length} vs ${names.length}`);

// 6) 真实装载路径：GGUF 里声明 llama3 时，加载器会自动带上 ignore_merges
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pre-rules-"));
const ggufFile = path.join(workDir, "llama3.gguf");
writeGguf(ggufFile, [
	["tokenizer.ggml.model", "gpt2"],
	["tokenizer.ggml.pre", "llama3"],
	["tokenizer.ggml.tokens", ["a", "b", "ab"]],
	["tokenizer.ggml.merges", ["a b"]],
]);
clearTokenizerCache();
const loaded = loadTokenizer(ggufFile);
check("GGUF llama3 自动带 ignore_merges", loaded.ignoreMerges === true);
check("GGUF llama3 带词表集合", loaded.vocab?.has("ab") === true);
fs.rmSync(workDir, { recursive: true, force: true });
clearTokenizerCache();

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;

// ---------------------------------------------------------------- GGUF 写出
function writeGguf(file, entries) {
	const parts = [Buffer.from("GGUF", "latin1")];
	const u32 = (n) => {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(n);
		parts.push(b);
	};
	const u64 = (n) => {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(BigInt(n));
		parts.push(b);
	};
	const str = (s) => {
		const b = Buffer.from(s, "utf8");
		u64(b.length);
		parts.push(b);
	};
	u32(3);
	u64(0);
	u64(entries.length);
	for (const [key, value] of entries) {
		str(key);
		if (typeof value === "string") {
			u32(8);
			str(value);
		}
		else {
			u32(9);
			u32(8);
			u64(value.length);
			for (const item of value)
				str(item);
		}
	}
	fs.writeFileSync(file, Buffer.concat(parts));
}
