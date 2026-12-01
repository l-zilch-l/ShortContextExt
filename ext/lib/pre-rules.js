/**
 * `tokenizer.ggml.pre` → 预切分规则表（数据文件，不含逻辑）。
 *
 * 来源：llama.cpp `src/llama-vocab.cpp` 的 `llm_tokenizer_bpe`。逐条转录自
 * oxillama-runtime 的 `gguf_vocab/pretok.rs`（它声明 "so that the resulting
 * token IDs match llama.cpp exactly"）：
 *   https://docs.rs/oxillama-runtime/0.1.4/src/oxillama_runtime/gguf_vocab/pretok.rs.html
 *
 * 两个容易漏的语义（只在表里表达，逻辑在 tokenizer.js）：
 *   1. **多正则**：llama.cpp 的 `unicode_regex_split` 按顺序对上一轮的片段再切，
 *      匹配到的和没匹配到的（间隙）都保留成片段。DeepSeek / Falcon / StarCoder /
 *      Bloom / Viking 都是多条正则。
 *   2. **ignore_merges**：LLaMA-3 / Tekken 家族里，一个预切分片段如果本身就是
 *      词表条目，直接算 1 个 token，不再走合并表。漏了会让计数系统性偏大。
 *
 * 规则名与别名的映射见 `pre_type_from_name`（同上转录）。
 */

const rule = (patterns, extra = {}) => ({ patterns: Array.isArray(patterns) ? patterns : [patterns], ...extra });

// ---------------------------------------------------------------- 基础正则
/** GPT-2 经典（也是我们最早验证的 cl100k 版本）。 */
const RE_GPT2
	= "'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)|\\s+";

/** o200k / example-model-2 的规则（我们自己实测过的版本，含 `[\\r\\n/]*` 的路径处理）。 */
const RE_O200K = [
	"[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]*[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]+(?:'s|'t|'re|'ve|'m|'ll|'d|'S|'T|'RE|'VE|'M|'LL|'D)?",
	"[^\\r\\n\\p{L}\\p{N}]?[\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}]+[\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}]*(?:'s|'t|'re|'ve|'m|'ll|'d|'S|'T|'RE|'VE|'M|'LL|'D)?",
	"\\p{N}{1,3}",
	" ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*",
	"\\s*[\\r\\n]+",
	"\\s+(?!\\S)",
	"\\s+",
].join("|");

const RE_LLAMA3 = "(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
const RE_QWEN2 = "(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
const RE_QWEN35 = "(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?[\\p{L}\\p{M}]+|\\p{N}| ?[^\\s\\p{L}\\p{M}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
const RE_GPT4O = "[^\\r\\n\\p{L}\\p{N}]?((?=[\\p{L}])([^a-z]))*((?=[\\p{L}])([^A-Z]))+(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])?|[^\\r\\n\\p{L}\\p{N}]?((?=[\\p{L}])([^a-z]))+((?=[\\p{L}])([^A-Z]))*(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])?|\\p{N}{1,3}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
const RE_TEKKEN = "[^\\r\\n\\p{L}\\p{N}]?((?=[\\p{L}])([^a-z]))*((?=[\\p{L}])([^A-Z]))+|[^\\r\\n\\p{L}\\p{N}]?((?=[\\p{L}])([^a-z]))+((?=[\\p{L}])([^A-Z]))*|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n/]*|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
const RE_SEED_CODER = "(?:'[sS]|'[tT]|'[rR][eE]|'[vV][eE]|'[mM]|'[lL][lL]|'[dD])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}{1}| ?[^\\s\\p{L}\\p{N}\\r\\n]+|\\s*[\\r\\n]+|\\s+(?!\\S)|\\s+";
const RE_BAILING_MOE = "'(?:[sSdDmMtT]|[lL][lL]|[vV][eE]|[rR][eE])|[^\\r\\n\\p{L}\\p{N}]?\\p{L}+|\\p{N}| ?[^\\s\\p{L}\\p{N}]+[\\r\\n]*|\\s*[\\r\\n]|\\s+(?!\\S)|\\s+";

/** DeepSeek-LLM 的显式字母类（原样转录，包含希腊/西里尔/全角等区段）。 */
const RE_DEEPSEEK_LETTERS = "\\s?[A-Za-z\\u{00B5}\\u{00C0}-\\u{00D6}\\u{00D8}-\\u{00F6}\\u{00F8}-\\u{01BA}\\u{01BC}-\\u{01BF}\\u{01C4}-\\u{0293}\\u{0295}-\\u{02AF}\\u{0370}-\\u{0373}\\u{0376}\\u{0377}\\u{037B}-\\u{037D}\\u{037F}\\u{0386}\\u{0388}-\\u{038A}\\u{038C}\\u{038E}-\\u{03A1}\\u{03A3}-\\u{03F5}\\u{03F7}-\\u{0481}\\u{048A}-\\u{052F}\\u{0531}-\\u{0556}\\u{10A0}-\\u{10C5}\\u{13A0}-\\u{13F5}\\u{13F8}-\\u{13FD}\\u{1C90}-\\u{1CBA}\\u{1CBD}-\\u{1CBF}\\u{1D00}-\\u{1D2B}\\u{1D6B}-\\u{1D77}\\u{1D79}-\\u{1D9A}\\u{1E00}-\\u{1F15}\\u{1F18}-\\u{1F1D}\\u{1F20}-\\u{1F45}\\u{1F48}-\\u{1F4D}\\u{1F50}-\\u{1F57}\\u{1F59}\\u{1F5B}\\u{1F5D}\\u{1F5F}-\\u{1F7D}\\u{1F80}-\\u{1FB4}\\u{1FB6}-\\u{1FBC}\\u{1FBE}\\u{1FC2}-\\u{1FC4}\\u{1FC6}-\\u{1FCC}\\u{1FD0}-\\u{1FD3}\\u{1FD6}-\\u{1FDB}\\u{1FE0}-\\u{1FEC}\\u{1FF2}-\\u{1FF4}\\u{1FF6}-\\u{1FFC}\\u{2102}\\u{2107}\\u{210A}-\\u{2113}\\u{2115}\\u{2119}-\\u{211D}\\u{2124}\\u{2126}\\u{2128}\\u{212A}-\\u{212D}\\u{212F}-\\u{2134}\\u{2139}\\u{213C}-\\u{213F}\\u{2145}-\\u{2149}\\u{214E}\\u{2183}\\u{2184}\\u{2C00}-\\u{2C7B}\\u{2C7E}-\\u{2CE4}\\u{2CEB}-\\u{2CEE}\\u{2CF2}\\u{2CF3}\\u{A640}-\\u{A66D}\\u{A680}-\\u{A69B}\\u{A722}-\\u{A76F}\\u{A771}-\\u{A787}\\u{A78B}-\\u{A78E}\\u{AB70}-\\u{ABBF}\\u{FB00}-\\u{FB06}\\u{FB13}-\\u{FB17}\\u{FF21}-\\u{FF3A}\\u{FF41}-\\u{FF5A}\\u{10400}-\\u{1044F}\\u{104B0}-\\u{104D3}\\u{104D8}-\\u{104FB}\\u{10C80}-\\u{10CB2}\\u{10CC0}-\\u{10CF2}\\u{118A0}-\\u{118DF}\\u{1E900}-\\u{1E943}]+";
const RE_DEEPSEEK_CJK = "[\\u{4E00}-\\u{9FA5}\\u{0800}-\\u{4E00}\\u{AC00}-\\u{D7FF}]+";
const RE_DEEPSEEK_PUNCT = "\\s?[!-/:-~\\u{FF01}-\\u{FF0F}\\u{FF1A}-\\u{FF5E}\\u{2018}-\\u{201F}\\u{3000}-\\u{3002}]+";

// ---------------------------------------------------------------- 规则表
export const PRE_RULES = {
	gpt2: rule([RE_GPT2], {
		aliases: [
			"default", "gpt-2", "phi-2", "jina-es", "jina-de", "jina-v1-en", "jina-v2-es", "jina-v2-de",
			"jina-v2-code", "roberta-bpe", "mpt", "olmo", "jais", "trillion", "granite-docling",
		],
	}),
	cl100k: rule([RE_GPT2]),
	o200k: rule([RE_O200K]),
	inkling2: rule([RE_O200K]),
	llama3: rule([RE_LLAMA3], {
		ignoreMerges: true,
		aliases: ["llama-v3", "llama-bpe", "falcon3", "falcon-h1", "pixtral", "midm-2.0", "lfm2", "jina-v5-nano"],
	}),
	dbrx: rule([RE_LLAMA3], { aliases: ["smaug-bpe"] }),
	qwen2: rule([RE_QWEN2], { aliases: ["stablelm2", "hunyuan", "solar-open"] }),
	qwen35: rule([RE_QWEN35]),
	grok2: rule([RE_QWEN2], { aliases: ["grok-2"] }),
	chatglm4: rule([RE_LLAMA3], { aliases: ["chatglm-bpe", "glm4"] }),
	deepseekLlm: rule([
		"[\r\n]",
		RE_DEEPSEEK_LETTERS,
		RE_DEEPSEEK_PUNCT,
		"\\s+$",
		RE_DEEPSEEK_CJK,
		"\\p{N}+",
	], { aliases: ["deepseek-llm"] }),
	deepseekCoder: rule([
		"[\r\n]",
		"\\s?\\p{L}+",
		"\\s?\\p{P}+",
		RE_DEEPSEEK_CJK,
		"\\p{N}",
	], { aliases: ["deepseek-coder"] }),
	deepseekV3: rule([
		"\\p{N}{1,3}",
		"[\\u{4E00}-\\u{9FA5}\\u{3040}-\\u{309F}\\u{30A0}-\\u{30FF}]+",
		"[!\"#$%&'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~][A-Za-z]+|[^\r\n\\p{L}\\p{P}\\p{S}]?[\\p{L}\\p{M}]+| ?[\\p{P}\\p{S}]+[\r\n]*|\\s*[\r\n]+|\\s+(?!\\S)|\\s+",
	], { aliases: ["deepseek-v3", "hunyuan-dense"] }),
	falcon: rule([
		"[\\p{P}\\$\\+<=>\\^~\\|`]+",
		"'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)",
		"[0-9][0-9][0-9]",
	]),
	starcoder: rule([
		"\\p{N}",
		"'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)",
	], {
		aliases: ["refact", "command-r", "smollm", "codeshell", "exaone", "exaone4", "minerva-7b"],
	}),
	bloom: rule([" ?[^(\\s|.,!?…。，、।۔،)]+"], { aliases: ["poro-chat", "bloom", "gpt3-finnish"] }),
	viking: rule([" ?[^(\\s|.,!?…。，、।۔،)]+", "\\p{N}"]),
	tekken: rule([RE_TEKKEN], { ignoreMerges: true }),
	gpt4o: rule([RE_GPT4O], { aliases: ["gpt-4o", "llama4", "minimax-m2"] }),
	seedCoder: rule([RE_SEED_CODER], { aliases: ["seed-coder"] }),
	bailingMoe: rule([RE_BAILING_MOE], { aliases: ["bailingmoe", "bailingmoe2"] }),
};

/** 名称 → 规则（含别名），大小写不敏感。 */
const NAME_INDEX = new Map();
for (const [name, value] of Object.entries(PRE_RULES)) {
	NAME_INDEX.set(name.toLowerCase(), value);
	for (const alias of value.aliases ?? [])
		NAME_INDEX.set(alias.toLowerCase(), value);
}

/** 按 GGUF/`tokenizer.json` 里的 `pre` 取规则；不认识返回 undefined。 */
export function resolvePre(name) {
	if (!name)
		return undefined;
	return NAME_INDEX.get(String(name).toLowerCase());
}

/** 所有规则名（含别名），用于诊断信息。 */
export function knownPreNames() {
	return [...NAME_INDEX.keys()];
}
