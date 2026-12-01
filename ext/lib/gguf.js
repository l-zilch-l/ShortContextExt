/**
 * 极简 GGUF 读取器：**只读文件头与元数据段，不碰张量**。
 *
 * 用途是把 `.gguf` 里内嵌的分词表（`tokenizer.ggml.*`）取出来，
 * 让扩展不必依赖"事先导出好的 vocab.json/merges.txt 目录"。
 *
 * 只实现到"能取元数据"为止：
 *   - 支持 GGUF v1（u32 计数）与 v2/v3（u64 计数）；
 *   - 支持全部 13 种值类型，字符串数组按需完整读出；
 *   - 张量信息与数据一律跳过（10GB 的权重文件也只读前面几 MB）。
 *
 * 明确不做：SentencePiece（`tokenizer.ggml.model = "llama"`）的还原。
 * 那种表的还原规则与 GPT-2 BPE 不同，需要另写一套；这里抛错而不是猜。
 */
import fs from "node:fs";

/** 值类型 → 固定字节数（string/array 单独处理）。 */
const FIXED_SIZE = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
const TYPE_NAMES = ["u8", "i8", "u16", "i16", "u32", "i32", "f32", "bool", "string", "array", "u64", "i64", "f64"];

/**
 * 顺序读取器：按需把文件头部读进内存，最多读到元数据段结束为止。
 * 10GB 的文件也只会读前面几 MB——`_grow` 每次都从 0 重新读，但只发生一两次。
 */
class Cursor {
	constructor(fd, size) {
		this.fd = fd;
		this.size = size;
		this.view = Buffer.alloc(0);
		this.pos = 0;
	}

	_grow(needEnd) {
		let length = Math.max(this.view.length || 8 << 20, needEnd * 2);
		length = Math.min(length, this.size);
		const next = Buffer.alloc(length);
		const read = fs.readSync(this.fd, next, 0, length, 0);
		if (read < needEnd)
			throw new Error(`GGUF 读取越界：需要 ${needEnd} 字节，文件只有 ${read}`);
		this.view = next;
	}

	_need(n) {
		if (this.pos + n > this.view.length) {
			if (this.pos + n > this.size)
				throw new Error(`GGUF 提前结束（偏移 ${this.pos}，要读 ${n}）`);
			this._grow(this.pos + n);
		}
	}

	bytes(n) {
		this._need(n);
		const out = this.view.subarray(this.pos, this.pos + n);
		this.pos += n;
		return out;
	}

	u32() {
		return this.bytes(4).readUInt32LE(0);
	}

	u64() {
		return Number(this.bytes(8).readBigUInt64LE(0));
	}

	str() {
		const length = this.u64();
		if (length > 64 * 1024 * 1024)
			throw new Error(`GGUF 字符串长度异常：${length}（偏移 ${this.pos}）`);
		if (length === 0)
			return "";
		return this.bytes(length).toString("utf8");
	}

	skip(n) {
		this._need(n);
		this.pos += n;
	}
}

/** 读一个值；`keepStrings` 为 false 时字符串数组只数长度、不保留内容。 */
function readValue(cursor, type, keepStrings) {
	if (type === 8)
		return cursor.str();
	if (type === 9) {
		const elementType = cursor.u32();
		const count = cursor.u64();
		if (elementType === 8) {
			const items = [];
			for (let i = 0; i < count; i++) {
				const text = cursor.str();
				if (keepStrings)
					items.push(text);
			}
			return { type: "array", elementType: "string", count, items: keepStrings ? items : undefined };
		}
		const size = FIXED_SIZE[elementType];
		if (!size)
			throw new Error(`GGUF 数组元素类型未知：${elementType}`);
		cursor.skip(size * count);
		return { type: "array", elementType: TYPE_NAMES[elementType] ?? elementType, count };
	}
	const size = FIXED_SIZE[type];
	if (!size)
		throw new Error(`GGUF 值类型未知：${type}`);
	const raw = cursor.bytes(size);
	switch (type) {
		case 0: return raw.readUInt8(0);
		case 1: return raw.readInt8(0);
		case 2: return raw.readUInt16LE(0);
		case 3: return raw.readInt16LE(0);
		case 4: return raw.readUInt32LE(0);
		case 5: return raw.readInt32LE(0);
		case 6: return raw.readFloatLE(0);
		case 7: return raw[0] !== 0;
		case 10: return Number(raw.readBigUInt64LE(0));
		case 11: return Number(raw.readBigInt64LE(0));
		case 12: return raw.readDoubleLE(0);
		default: throw new Error(`GGUF 值类型未知：${type}`);
	}
}

/** 这些 key 的内容可能很大；只有它们需要保留字符串数组。 */
const KEEP_STRINGS = new Set([
	"tokenizer.ggml.tokens",
	"tokenizer.ggml.merges",
]);

/**
 * 从一个 `.gguf` 里读出分词相关的元数据。
 *
 * @param {string} file
 * @returns {{
 *   version: number, tensorCount: number, kvCount: number,
 *   model?: string, pre?: string,
 *   tokens?: {count: number, items: string[]},
 *   merges?: {count: number, items: string[]},
 *   tokenTypes?: {count: number},
 *   scores?: {count: number},
 *   allKeys: string[],
 * }}
 */
export function readGgufTokenizer(file) {
	const fd = fs.openSync(file, "r");
	try {
		const size = fs.fstatSync(fd).size;
		const cursor = new Cursor(fd, size);
		const magic = cursor.bytes(4).toString("latin1");
		if (magic !== "GGUF")
			throw new Error(`不是 GGUF 文件（magic=${JSON.stringify(magic)}）：${file}`);
		const version = cursor.u32();
		if (version < 1 || version > 3)
			throw new Error(`不支持的 GGUF 版本 ${version}（只实现 1–3）：${file}`);
		const tensorCount = version >= 2 ? cursor.u64() : cursor.u32();
		const kvCount = version >= 2 ? cursor.u64() : cursor.u32();
		if (kvCount > 1_000_000)
			throw new Error(`GGUF 元数据条数异常：${kvCount}（文件可能不是 GGUF）：${file}`);

		const meta = { version, tensorCount, kvCount, allKeys: [] };
		for (let i = 0; i < kvCount; i++) {
			const name = cursor.str();
			const type = cursor.u32();
			const keep = KEEP_STRINGS.has(name);
			const value = readValue(cursor, type, keep);
			meta.allKeys.push(name);
			if (!name.startsWith("tokenizer.ggml."))
				continue;
			const key = name.slice("tokenizer.ggml.".length);
			if (key === "tokens")
				meta.tokens = value;
			else if (key === "merges")
				meta.merges = value;
			else if (key === "token_type")
				meta.tokenTypes = value;
			else if (key === "scores")
				meta.scores = value;
			else if (key === "model")
				meta.model = value;
			else if (key === "pre")
				meta.pre = value;
		}
		return meta;
	}
	finally {
		fs.closeSync(fd);
	}
}
