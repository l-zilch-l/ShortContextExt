/**
 * `tokenizer: "http://ip:port"` 的单测（不依赖真实模型，起一个 mock 服务器）。
 *
 * 跑法：node tests/unit-tokenizer-http.mjs
 *
 * 覆盖：
 *   1. `isHttpSource` 不误判 Windows 路径；
 *   2. `/props` → `model_path` 解析；
 *   3. `/tokenize` 自检（一致时通过）；
 *   4. 不可达端口会明确报错。
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { isHttpSource, normalizeTokenizerBase, resolveTokenizerUrl, selfCheckTokenizer } from "../ext/lib/tokenizer-http.js";
import { loadTokenizer } from "../ext/lib/tokenizer.js";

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "tokhttp-"));
const ggufFile = path.join(workDir, "tiny.gguf");

// 合成迷你 GGUF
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
const tokens = ["a", "b", "c", "d", "ab", "abc", " ", "ab "];
const merges = ["a b", "ab c", "ab  "];
writeGguf(ggufFile, [
	["tokenizer.ggml.model", "gpt2"],
	["tokenizer.ggml.pre", "gpt2"],
	["tokenizer.ggml.tokens", tokens],
	["tokenizer.ggml.merges", merges],
]);
const tokenizer = loadTokenizer(ggufFile);

const server = http.createServer((request, response) => {
	if (request.url === "/props") {
		response.setHeader("content-type", "application/json");
		response.end(JSON.stringify({ model_path: ggufFile }));
		return;
	}
	if (request.url === "/tokenize") {
		let body = "";
		request.on("data", (chunk) => body += chunk);
		request.on("end", () => {
			const { content } = JSON.parse(body);
			response.setHeader("content-type", "application/json");
			response.end(JSON.stringify({ tokens: Array.from({ length: tokenizer.count(content) }, (_, i) => i) }));
		});
		return;
	}
	response.statusCode = 404;
	response.end("not found");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}`;
const urlWithSuffix = `${url}/tokenize`;

check("isHttpSource 识别端口写法", isHttpSource(urlWithSuffix));
check("isHttpSource 不误判 Windows 路径", !isHttpSource("D:/models/x.gguf") && !isHttpSource("D:/packs/tokenizer"));
check("规范形式剥掉 /tokenize 后缀", normalizeTokenizerBase(urlWithSuffix) === url, normalizeTokenizerBase(urlWithSuffix));
check("也接受 /tokenizer 后缀", normalizeTokenizerBase(`${url}/tokenizer`) === url);
check("也接受不带后缀", normalizeTokenizerBase(`${url}/`) === url);

const resolved = await resolveTokenizerUrl(urlWithSuffix);
check("/props 解析出 model_path", resolved.modelPath === ggufFile, String(resolved.modelPath));

const selfCheck = await selfCheckTokenizer(urlWithSuffix, tokenizer);
check("/tokenize 自检通过", selfCheck.ok, JSON.stringify(selfCheck).slice(0, 160));

try {
	await resolveTokenizerUrl("http://127.0.0.1:1", { timeoutMs: 500 });
	check("不可达端口会报错", false);
}
catch {
	check("不可达端口会报错", true);
}

server.close();
fs.rmSync(workDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
