/**
 * 精确 token 计数（GPT-2 系 BPE），用来替代 `chars / 4` 的估算。
 *
 * 为什么需要它：实测 `chars / 4` 只对英文成立，中文低估 70%、日志 31%、JSON 61%。
 * 低估会让"过线判定"偏晚，压缩请求可能发不出去。详见
 * bench/results/2026-11-30-estimator-drift.md。
 *
 * 预切分规则见 `pre-rules.js`（按 llama.cpp 的 pre_type 全量转录）；本文件只负责
 * 装载、切分与合并，不引入任何第三方依赖。
 */
import fs from "node:fs";
import path from "node:path";
import { readGgufTokenizer } from "./gguf.js";
import { ruleFromTokenizerJson } from "./hf-tokenizer.js";
import { knownPreNames, PRE_RULES, resolvePre } from "./pre-rules.js";

// ============================================================================
// GPT-2 的字节 → unicode 映射
// ============================================================================

let BYTE_TO_UNICODE;

function byteToUnicode() {
	if (BYTE_TO_UNICODE)
		return BYTE_TO_UNICODE;
	const bs = [];
	for (let i = 33; i <= 126; i++)
		bs.push(i);
	for (let i = 161; i <= 172; i++)
		bs.push(i);
	for (let i = 174; i <= 255; i++)
		bs.push(i);
	const cs = bs.slice();
	let n = 0;
	for (let b = 0; b < 256; b++) {
		if (!bs.includes(b)) {
			bs.push(b);
			cs.push(256 + n);
			n++;
		}
	}
	BYTE_TO_UNICODE = new Map();
	for (let i = 0; i < bs.length; i++)
		BYTE_TO_UNICODE.set(bs[i], String.fromCodePoint(cs[i]));
	return BYTE_TO_UNICODE;
}

// ============================================================================
// Tokenizer
// ============================================================================

export class Tokenizer {
	/**
	 * @param {Map<string, number>} ranks 合并规则（key 是 "a b"）
	 * @param {RegExp|{patterns: (string|RegExp)[]}|Array} rule 预切分规则；也可以直接给正则
	 * @param {{ignoreMerges?: boolean, vocab?: Set<string>|null}} [extra]
	 *   `ignoreMerges`：片段本身是词表条目时直接算 1 个 token（LLaMA-3 / Tekken 需要）。
	 */
	constructor(ranks, rule, extra = {}) {
		this.ranks = ranks;
		const patterns = Array.isArray(rule) ? rule : rule?.patterns ?? [rule];
		this.patterns = patterns.map((pattern) => pattern instanceof RegExp
			? pattern
			: new RegExp(pattern, "gu"));
		this.ignoreMerges = Boolean(extra.ignoreMerges ?? rule?.ignoreMerges);
		this.vocab = extra.vocab ?? null;
		this._byteMap = byteToUnicode();
	}

	/** 一段原始文本的精确 token 数。 */
	count(text) {
		if (!text)
			return 0;
		let total = 0;
		for (const piece of this._split(text)) {
			const mapped = this._toMapped(piece);
			total += this.ignoreMerges && this.vocab?.has(mapped) ? 1 : this._countPiece(mapped);
		}
		return total;
	}

	/** pi 的 content 数组（text / image）。图片沿用 pi 自己的 4,800 字符约定。 */
	countContent(content) {
		if (typeof content === "string")
			return this.count(content);
		if (!Array.isArray(content))
			return 0;
		let total = 0;
		for (const block of content) {
			if (block?.type === "text" && block.text)
				total += this.count(block.text);
			else if (block?.type === "image")
				total += 1200;
		}
		return total;
	}

	/**
	 * 预切分。多条正则按顺序对上一轮的片段再切；**匹配到的和没匹配到的都保留**
	 * （llama.cpp `unicode_regex_split` 的语义），拼回去必须等于原文。
	 */
	_split(text) {
		let pieces = [text];
		for (const pattern of this.patterns) {
			const regex = pattern.global ? pattern : new RegExp(pattern.source, `${pattern.flags}g`);
			const next = [];
			for (const piece of pieces) {
				if (!piece)
					continue;
				let last = 0;
				regex.lastIndex = 0;
				let match;
				while ((match = regex.exec(piece)) !== null) {
					if (match[0].length === 0) {
						regex.lastIndex++;
						continue;
					}
					if (match.index > last)
						next.push(piece.slice(last, match.index));
					next.push(match[0]);
					last = match.index + match[0].length;
				}
				if (last < piece.length)
					next.push(piece.slice(last));
			}
			pieces = next;
		}
		return pieces;
	}

	_toMapped(text) {
		let out = "";
		for (const byte of Buffer.from(text, "utf8"))
			out += this._byteMap.get(byte);
		return out;
	}

	_countPiece(mapped) {
		if (mapped.length <= 1)
			return mapped.length;
		let word = Array.from(mapped);
		for (;;) {
			if (word.length < 2)
				break;
			let bestRank = Infinity;
			let bestIndex = -1;
			for (let i = 0; i < word.length - 1; i++) {
				const rank = this.ranks.get(`${word[i]} ${word[i + 1]}`);
				if (rank !== undefined && rank < bestRank) {
					bestRank = rank;
					bestIndex = i;
				}
			}
			if (bestIndex < 0)
				break;
			// 标准 BPE：合并这个 pair 的**所有**出现。只合一处会让结果偏大。
			const left = word[bestIndex];
			const right = word[bestIndex + 1];
			const merged = [];
			for (let i = 0; i < word.length;) {
				if (i < word.length - 1 && word[i] === left && word[i + 1] === right) {
					merged.push(left + right);
					i += 2;
				}
				else {
					merged.push(word[i]);
					i++;
				}
			}
			word = merged;
		}
		return word.length;
	}
}

// ============================================================================
// 装载与校验
// ============================================================================

const CACHE = new Map();

/** 来源（目录/GGUF 路径）→ 自动识别或手动指定的规则。 */
const PRE_RULE_OVERRIDES = new Map();

/**
 * 给某个来源指定预切分规则（自动识别的结果，或排查问题时手动钉死）。
 * 只影响这个来源，并清掉它的缓存条目，下一次 loadTokenizer 会重载。
 */
export function setPrePatternOverride(source, name) {
	const rule = resolvePre(name) ?? PRE_RULES[name];
	if (!rule)
		throw new Error(`没有名为 ${JSON.stringify(name)} 的预切分规则`);
	PRE_RULE_OVERRIDES.set(source, rule);
	CACHE.delete(source);
}

/** 选预切分规则；不认识就抛——猜错会让计数系统性偏移。 */
function pickRule(pre, source) {
	const override = source ? PRE_RULE_OVERRIDES.get(source) : undefined;
	if (override)
		return override;
	if (!pre)
		return PRE_RULES.gpt2;
	const rule = resolvePre(pre);
	if (rule)
		return rule;
	const names = knownPreNames();
	throw new Error(`未知的预切分类型 ${JSON.stringify(pre)}（已知 ${names.length} 个名字，`
		+ `如 ${names.slice(0, 10).join(" / ")}）。`
		+ `把 tokenizer 配成 llama.cpp 的 http://ip:port/tokenize 可以让扩展自动识别；`
		+ `否则在 ext/lib/pre-rules.js 加一条并跑 tests/verify-llamacpp-tokenizer.mjs 对账：${source}`);
}

/**
 * 结构校验：目录存在、三件套能解析、条目数自洽。
 * 不合格直接抛——静默用错表比估算更危险（看起来可信）。
 */
export function validateTokenizerDir(dir) {
	if (!dir)
		throw new Error("tokenizer 路径为空");
	if (!fs.existsSync(dir))
		throw new Error(`tokenizer 目录不存在：${dir}`);
	const vocabPath = path.join(dir, "vocab.json");
	const mergesPath = path.join(dir, "merges.txt");
	const configPath = path.join(dir, "tokenizer.json");
	const hasVocab = fs.existsSync(vocabPath);
	const hasMerges = fs.existsSync(mergesPath);
	let declared;
	if (fs.existsSync(configPath)) {
		try {
			declared = JSON.parse(fs.readFileSync(configPath, "utf8"));
		}
		catch (error) {
			throw new Error(`tokenizer.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
		}
		if (declared?.model !== undefined) {
			// 我们的导出格式写字符串 "gpt2"；HF 原生的 tokenizer.json 写 {"type": "BPE", ...}。
			const kind = typeof declared.model === "string" ? declared.model : declared.model?.type;
			if (kind !== "gpt2" && kind !== "BPE")
				throw new Error(`不支持的 tokenizer 类型：${String(kind)}（目前只实现 gpt2/BPE）`);
		}
	}
	// 允许"只有 tokenizer.json"的目录：词表和合并规则从 model.vocab / model.merges 里取。
	if (!hasVocab || !hasMerges) {
		if (!declared?.model?.vocab || !declared?.model?.merges)
			throw new Error(`缺少 vocab.json / merges.txt，且 tokenizer.json 里没有 model.vocab / model.merges：${dir}`);
	}
	return { vocabPath, mergesPath, declared, hasVocab, hasMerges };
}

/** 判断一个来源是"导出目录"还是"GGUF 文件"。 */
export function validateTokenizerSource(source) {
	if (!source)
		throw new Error("tokenizer 路径为空");
	let stat;
	try {
		stat = fs.statSync(source);
	}
	catch {
		throw new Error(`tokenizer 路径不存在：${source}`);
	}
	if (stat.isFile()) {
		if (!/\.gguf$/i.test(source))
			throw new Error(`tokenizer 只能指向目录或 .gguf 文件：${source}`);
		return { kind: "gguf", file: source };
	}
	return { kind: "dir", dir: source, ...validateTokenizerDir(source) };
}

/** 从导出目录装载（vocab.json + merges.txt）。 */
function loadTokenizerFromDir(validated) {
	const { vocabPath, mergesPath, declared, hasVocab, hasMerges } = validated;

	// 词表：优先 vocab.json；没有就从 tokenizer.json 的 model.vocab 取。
	const vocab = hasVocab ? JSON.parse(fs.readFileSync(vocabPath, "utf8")) : declared.model.vocab;
	const vocabSize = Object.keys(vocab).length;
	if (declared?.vocab_size !== undefined && declared.vocab_size !== vocabSize)
		throw new Error(`vocab.json 有 ${vocabSize} 项，tokenizer.json 声称 ${declared.vocab_size} 项——表和模型不匹配`);
	if (hasVocab && declared?.model?.vocab && Object.keys(declared.model.vocab).length !== vocabSize)
		throw new Error(`vocab.json 有 ${vocabSize} 项，tokenizer.json 的 model.vocab 有 ${Object.keys(declared.model.vocab).length} 项——表和模型不匹配`);

	// 合并规则：优先 merges.txt（每行 "a b"）；没有就从 model.merges 取（可能是 "a b" 或 ["a","b"]）。
	const ranks = new Map();
	let rank = 0;
	if (hasMerges) {
		// merges.txt 是 CRLF；行尾的 \r 会让 key 永远匹配不上，结果是"每字符一个 token"。
		for (const rawLine of fs.readFileSync(mergesPath, "utf8").split("\n")) {
			const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
			if (!line || line.startsWith("#version"))
				continue;
			if (line.indexOf(" ") < 0)
				continue;
			ranks.set(line, rank++);
		}
	}
	else {
		for (const merge of declared.model.merges) {
			const line = Array.isArray(merge) ? merge.join(" ") : String(merge);
			if (!line || line.indexOf(" ") < 0)
				continue;
			ranks.set(line, rank++);
		}
	}
	if (ranks.size === 0)
		throw new Error(`没有解析出任何合并规则：${hasMerges ? mergesPath : "tokenizer.json 的 model.merges"}`);
	if (declared?.n_merges !== undefined && declared.n_merges !== ranks.size)
		throw new Error(`merges.txt 有 ${ranks.size} 条，tokenizer.json 声称 ${declared.n_merges} 条——表和模型不匹配`);
	if (hasMerges && declared?.model?.merges && declared.model.merges.length !== ranks.size)
		throw new Error(`merges.txt 有 ${ranks.size} 条，tokenizer.json 的 model.merges 有 ${declared.model.merges.length} 条——表和模型不匹配`);

	// 优先用 tokenizer.json 自己的 `pre_tokenizer`（正则的源头）；解释不了才按名字查表。
	const override = PRE_RULE_OVERRIDES.get(validated.dir);
	const fromJson = override ? null : ruleFromTokenizerJson(declared);
	let rule;
	let ruleSource;
	if (override) {
		rule = override;
		ruleSource = "override";
	}
	else if (fromJson) {
		const nameRule = declared?.pre ? resolvePre(declared.pre) : undefined;
		rule = {
			patterns: fromJson.patterns,
			// tokenizer.json 的 model.ignore_merges 是权威值；没有时才参考名字表。
			ignoreMerges: Boolean(declared?.model?.ignore_merges ?? nameRule?.ignoreMerges),
		};
		ruleSource = "tokenizer.json";
	}
	else {
		rule = pickRule(declared?.pre, validated.dir);
		ruleSource = "pre-table";
	}
	const tokenizer = new Tokenizer(ranks, rule, {
		vocab: rule.ignoreMerges ? new Set(Object.keys(vocab)) : null,
	});
	tokenizer.vocabSize = vocabSize;
	tokenizer.source = "dir";
	tokenizer.ruleSource = ruleSource;
	tokenizer.preName = declared?.pre;
	return tokenizer;
}

/**
 * 读 GGUF 里的分词表原始数据（**不选规则**）。
 * 自动识别未知 `pre` 时先拿它建候选 Tokenizer，再按 `/tokenize` 对账。
 */
export function readGgufRanks(file) {
	const meta = readGgufTokenizer(file);
	if (!meta.model)
		throw new Error(`GGUF 里没有分词表（${path.basename(file)} 可能是 mmproj / 非权重文件）`);
	if (meta.model !== "gpt2")
		throw new Error(`不支持的 GGUF 分词类型：${String(meta.model)}（目前只实现 gpt2/BPE）：${file}`);
	if (!meta.tokens?.items?.length || !meta.merges?.items?.length)
		throw new Error(`GGUF 分词表不完整（tokens/merges 缺失）：${file}`);
	const ranks = new Map();
	let rank = 0;
	for (const line of meta.merges.items) {
		if (!line || line.indexOf(" ") < 0)
			continue;
		ranks.set(line, rank++);
	}
	if (ranks.size === 0)
		throw new Error(`GGUF 的 merges 没有解析出任何规则：${file}`);
	return { meta, ranks };
}

/**
 * 从 `.gguf` 内嵌的分词表装载。
 *
 * 只支持 `tokenizer.ggml.model = "gpt2"`（字节级 BPE）。SentencePiece（llama 系）
 * 的还原规则不同，这里明确抛错，不猜。
 */
function loadTokenizerFromGguf(file) {
	const { meta, ranks } = readGgufRanks(file);
	const rule = pickRule(meta.pre, file);
	const tokenizer = new Tokenizer(ranks, rule, {
		vocab: rule.ignoreMerges ? new Set(meta.tokens.items) : null,
	});
	// 供诊断用：真实表规模（不参与计数）。
	tokenizer.vocabSize = meta.tokens.items.length;
	tokenizer.source = "gguf";
	tokenizer.ruleSource = PRE_RULE_OVERRIDES.has(file) ? "override" : "pre-table";
	tokenizer.preName = meta.pre;
	return tokenizer;
}

/**
 * 装载一个分词表（带缓存）。来源可以是：
 *   - 导出目录（`vocab.json` + `merges.txt`，可选 `tokenizer.json`）；
 *   - `.gguf` 文件（读内嵌的 `tokenizer.ggml.*`，不碰张量）。
 * @returns {Tokenizer}
 */
export function loadTokenizer(source) {
	const cached = CACHE.get(source);
	if (cached)
		return cached;
	const validated = validateTokenizerSource(source);
	const tokenizer = validated.kind === "gguf"
		? loadTokenizerFromGguf(validated.file)
		: loadTokenizerFromDir(validated);
	CACHE.set(source, tokenizer);
	return tokenizer;
}

/** 清空缓存（测试用）。 */
export function clearTokenizerCache() {
	CACHE.clear();
}

// ============================================================================
// 当前生效的分词器
// ============================================================================

/**
 * 每条工具结果消息在内容之外的框架开销（角色标记、分隔符等）。
 * 由真实会话核账得出：Δprompt − completion − 工具内容 token 恒等于 4。
 * 19 轮样本，范围 4.0~4.0，方差为零；2 条工具结果的轮次为 8。
 * 见 bench/results/2026-11-30-estimator-drift.md §6.5。
 */
export const TOOL_RESULT_FRAMING_TOKENS = 4;

let ACTIVE;

/** 设定当前会话使用的分词器（undefined 表示没有，退回估算）。 */
export function setActiveTokenizer(tokenizer) {
	ACTIVE = tokenizer;
}

/** 当前生效的分词器；没有则返回 undefined。 */
export function activeTokenizer() {
	return ACTIVE;
}

/**
 * 一条工具结果占用的 token 数。**准入控制和上下文估算都走这一个函数**，
 * 避免出现"截断时按精确算、记账时按 chars/4 算"的两套口径。
 *
 * @param {unknown} content 工具结果的 content
 * @param {Tokenizer|undefined} [tokenizer] 显式指定；缺省用当前生效的那个
 * @returns {number|undefined} 没有分词器时返回 undefined，由调用方决定退回方式
 */
export function countToolResultTokens(content, tokenizer = ACTIVE) {
	if (!tokenizer)
		return undefined;
	return tokenizer.countContent(content) + TOOL_RESULT_FRAMING_TOKENS;
}
