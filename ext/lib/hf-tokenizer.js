/**
 * 从 HF `tokenizer.json` 的 `pre_tokenizer` 里直接读预切分规则。
 *
 * 为什么优先于名字映射：GGUF 只存 `tokenizer.ggml.pre` 这个名字，正则实际写在
 * llama.cpp 源码里；而 `tokenizer.json` 是这些正则的**源头**（llama.cpp 新增
 * pre 类型的提交就写着 "Include original regex from tokenizer.json as comment"）。
 * 本地有这份文件时，直接用它比"按名字查表"更准。
 *
 * 不联网、不猜：解释不了的结构返回 null，调用方退回规则表并以名字兜底。
 *
 * 支持的结构（HF `pre_tokenizers`）：
 *   - Sequence：按顺序拼接子规则；
 *   - Split + pattern.Regex + behavior=Isolated（也接受缺省）：正则片段，间隙保留；
 *   - Split + pattern.String：按字面量切（转成转义正则）；
 *   - Digits：individual_digits ? `\p{N}` : `\p{N}+`；
 *   - ByteLevel：跳过（那是字节映射，不是切分）；
 *   - 单独的 ByteLevel：等价于 GPT-2 的隐式正则。
 * 其余（behavior=Merged/Removed、Punctuation、Whitespace、未知类型）→ null。
 */

/** HF 的正则里常见 `(?i:...)`，JS 不支持内联修饰符；把其中的字母展开成 [aA]。 */
export function translateCaseInsensitive(source) {
	return source.replace(/\(\?i:([^()]*)\)/g, (_, inner) => {
		const alternatives = inner.split("|").map((alternative) =>
			alternative.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`));
		return `(?:${alternatives.join("|")})`;
	});
}

/** GPT-2 的隐式正则（ByteLevel 不带 Split 时 HF 用的就是它）。 */
const GPT2_IMPLICIT
	= "'s|'t|'re|'ve|'m|'ll|'d| ?\\p{L}+| ?\\p{N}+| ?[^\\s\\p{L}\\p{N}]+|\\s+(?!\\S)|\\s+";

function escapeLiteral(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 解析 `pre_tokenizer`。
 * @param {any} declared tokenizer.json 解析后的对象
 * @returns {{patterns: string[], description: string} | null} null 表示解释不了
 */
export function ruleFromTokenizerJson(declared) {
	const pre = declared?.pre_tokenizer;
	if (!pre)
		return null;

	const patterns = [];
	const notes = [];

	const walk = (node) => {
		if (!node || typeof node !== "object")
			return false;
		switch (node.type) {
			case "Sequence": {
				for (const child of node.pretokenizers ?? [])
					if (!walk(child))
						return false;
				return true;
			}
			case "ByteLevel": {
				// 序列里的 ByteLevel 只负责字节映射；单独出现时它隐含 GPT-2 正则。
				notes.push("ByteLevel");
				return true;
			}
			case "Split": {
				const behavior = node.behavior ?? "Isolated";
				if (behavior !== "Isolated") {
					notes.push(`Split(${behavior}) 不支持`);
					return false;
				}
				const regex = node.pattern?.Regex ?? node.pattern?.regex;
				const literal = node.pattern?.String ?? node.pattern?.string;
				if (typeof regex === "string" && regex) {
					patterns.push(translateCaseInsensitive(regex));
					return true;
				}
				if (typeof literal === "string" && literal) {
					patterns.push(escapeLiteral(literal));
					return true;
				}
				return false;
			}
			case "Digits": {
				patterns.push(node.individual_digits ? "\\p{N}" : "\\p{N}+");
				return true;
			}
			default:
				notes.push(`未知类型 ${node.type}`);
				return false;
		}
	};

	if (!walk(pre))
		return null;

	// 只有 ByteLevel、没有显式 Split：等价于 GPT-2 的隐式正则。
	if (patterns.length === 0) {
		patterns.push(GPT2_IMPLICIT);
		notes.push("隐式 GPT-2 正则");
	}

	return { patterns, description: notes.join(" + ") || "pre_tokenizer" };
}
