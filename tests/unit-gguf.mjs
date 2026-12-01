/**
 * GGUF 分词表的单测（不依赖任何真实模型文件）。
 *
 * 跑法：node tests/unit-gguf.mjs
 *
 * 用写出来的迷你 GGUF 覆盖三件事：
 *   1. 解析出来的合并规则能装成 Tokenizer，且与同表的目录形式计数一致；
 *   2. 没有 `tokenizer.ggml.model` 的文件要**明确报错**（mmproj 就是这种）；
 *   3. 非 gpt2 类型（SentencePiece）不猜，直接报错。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadTokenizer, setPrePatternOverride } from "../ext/lib/tokenizer.js";
import { readGgufTokenizer } from "../ext/lib/gguf.js";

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "gguf-test-"));

// ---------------------------------------------------------------- 迷你表
const tokens = ["a", "b", "c", "d", "ab", "abc", " ", "ab "];
const merges = ["a b", "ab c", "ab  "];
const vocab = Object.fromEntries(tokens.map((token, index) => [token, index]));

function writeKey(parts, name, value) {
	const str = (text) => {
		const bytes = Buffer.from(text, "utf8");
		const length = Buffer.alloc(8);
		length.writeBigUInt64LE(BigInt(bytes.length));
		parts.push(length, bytes);
	};
	const u32 = (number) => {
		const buffer = Buffer.alloc(4);
		buffer.writeUInt32LE(number);
		parts.push(buffer);
	};
	const u64 = (number) => {
		const buffer = Buffer.alloc(8);
		buffer.writeBigUInt64LE(BigInt(number));
		parts.push(buffer);
	};
	const stringArray = (items) => {
		u32(9); // array
		u32(8); // element: string
		u64(items.length);
		for (const item of items)
			str(item);
	};

	str(name);
	if (typeof value === "string") {
		u32(8);
		str(value);
	}
	else if (Array.isArray(value)) {
		stringArray(value);
	}
}

function writeGguf(file, entries) {
	const parts = [];
	parts.push(Buffer.from("GGUF", "latin1"));
	const u32 = (number) => {
		const buffer = Buffer.alloc(4);
		buffer.writeUInt32LE(number);
		parts.push(buffer);
	};
	const u64 = (number) => {
		const buffer = Buffer.alloc(8);
		buffer.writeBigUInt64LE(BigInt(number));
		parts.push(buffer);
	};
	u32(3); // version
	u64(0); // tensors
	u64(entries.length); // kv count
	for (const [name, value] of entries)
		writeKey(parts, name, value);
	fs.writeFileSync(file, Buffer.concat(parts));
}

// 目录形式（对照）
const dir = path.join(workDir, "dir");
fs.mkdirSync(dir);
fs.writeFileSync(path.join(dir, "vocab.json"), JSON.stringify(vocab));
fs.writeFileSync(path.join(dir, "merges.txt"), `${merges.join("\n")}\n`);
fs.writeFileSync(path.join(dir, "tokenizer.json"), JSON.stringify({ model: "gpt2", pre: "gpt2", vocab_size: tokens.length, n_merges: merges.length }));

// GGUF 形式
const ggufFile = path.join(workDir, "tiny.gguf");
writeGguf(ggufFile, [
	["general.architecture", "gpt2"],
	["tokenizer.ggml.model", "gpt2"],
	["tokenizer.ggml.pre", "gpt2"],
	["tokenizer.ggml.tokens", tokens],
	["tokenizer.ggml.merges", merges],
]);

// ---------------------------------------------------------------- 解析
const meta = readGgufTokenizer(ggufFile);
check("解析出 tokens", meta.tokens?.items?.length === tokens.length, String(meta.tokens?.items?.length));
check("解析出 merges", meta.merges?.items?.length === merges.length, String(meta.merges?.items?.length));
check("解析出 model/pre", meta.model === "gpt2" && meta.pre === "gpt2", `${meta.model}/${meta.pre}`);

const fromDir = loadTokenizer(dir);
const fromGguf = loadTokenizer(ggufFile);
check("两种来源的合并规则条数一致", fromDir.ranks.size === fromGguf.ranks.size, `${fromDir.ranks.size} vs ${fromGguf.ranks.size}`);

for (const text of ["ab", "abc", "ab ab", "aab", "zzz", "中文 mixed 内容", ""]) {
	const a = fromDir.count(text);
	const b = fromGguf.count(text);
	check(`计数一致：${JSON.stringify(text)}`, a === b, `${a} vs ${b}`);
}

// ---------------------------------------------------------------- 反例
const noTokenizer = path.join(workDir, "mmproj.gguf");
writeGguf(noTokenizer, [["general.architecture", "clip"]]);
let error = "";
try {
	loadTokenizer(noTokenizer);
}
catch (caught) {
	error = caught.message;
}
check("没有分词表的 GGUF 明确报错", error.includes("没有分词表"), error);

const llamaToken = path.join(workDir, "llama.gguf");
writeGguf(llamaToken, [
	["tokenizer.ggml.model", "llama"],
	["tokenizer.ggml.tokens", tokens],
	["tokenizer.ggml.merges", merges],
]);
error = "";
try {
	loadTokenizer(llamaToken);
}
catch (caught) {
	error = caught.message;
}
check("非 gpt2 类型明确报错", error.includes("不支持的 GGUF 分词类型"), error);

const badPre = path.join(workDir, "badpre.gguf");
writeGguf(badPre, [
	["tokenizer.ggml.model", "gpt2"],
	["tokenizer.ggml.pre", "some-future-rule"],
	["tokenizer.ggml.tokens", tokens],
	["tokenizer.ggml.merges", merges],
]);
error = "";
try {
	loadTokenizer(badPre);
}
catch (caught) {
	error = caught.message;
}
check("未知预切分规则明确报错", error.includes("未知的预切分类型"), error);
check("未知预切分规则提示可用 /tokenize 自动识别", error.includes("/tokenize"), error.slice(0, 200));

// qwen35 是已知规则（llama.cpp 的 LLAMA_VOCAB_PRE_TYPE_QWEN35），必须能加载
const qwen35 = path.join(workDir, "qwen35.gguf");
writeGguf(qwen35, [
	["tokenizer.ggml.model", "gpt2"],
	["tokenizer.ggml.pre", "qwen35"],
	["tokenizer.ggml.tokens", tokens],
	["tokenizer.ggml.merges", merges],
]);
try {
	const loaded = loadTokenizer(qwen35);
	check("qwen35 预切分可以加载", loaded.ranks.size === merges.length, `merges=${loaded.ranks.size}`);
}
catch (caught) {
	check("qwen35 预切分可以加载", false, caught.message);
}

// 自动识别的结果按来源覆盖（只影响这个文件）
const mystery = path.join(workDir, "mystery.gguf");
writeGguf(mystery, [
	["tokenizer.ggml.model", "gpt2"],
	["tokenizer.ggml.pre", "mystery-rule"],
	["tokenizer.ggml.tokens", tokens],
	["tokenizer.ggml.merges", merges],
]);
setPrePatternOverride(mystery, "qwen35");
check("setPrePatternOverride 后能加载", loadTokenizer(mystery).ranks.size === merges.length);
let overrideError = "";
try {
	setPrePatternOverride(mystery, "no-such-rule");
}
catch (caught) {
	overrideError = caught.message;
}
check("不存在的规则名会被拒绝", overrideError.includes("没有名为"), overrideError);

fs.rmSync(workDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
