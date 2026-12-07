/**
 * 本项目自己的 harness 配置。
 *
 * **不是 pi 的 settings.json。** 那些是 pi 的语义（压缩、思考、默认工具）；
 * 这里放的是"上下文治理"这一组策略，pi 上游不认识它们。
 *
 * 位置：`<项目>/.pi/harness.json`，可用 `PI_HARNESS_CONFIG` 指向别的路径。
 *
 * 键的格式与 `models.json` 一致：`provider/modelId`。
 * 还支持两种通配，从宽到窄叠加：
 *   `*&#47;modelId`     同一个模型在多个 provider 下（example-ov / example-provider-rs / example-provider）
 *   `provider/*`     同一个 provider 下的窗口预设（example-8k / example-48k）
 *
 * 为什么要按模型键控：同一个模型可以在不同 provider 下带不同的窗口
 * （`example-8k` / `example-48k` 是同一个 `deepseek-v4.1-flash`），压缩线必须跟着窗口变。
 */
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, resolve as resolvePath, join } from "node:path";

/**
 * 全部可调项。`kind` 决定校验规则，`def` 是缺省值。
 * 用显式表而不是从默认值猜类型——`null` 默认值猜不出来是数字还是字符串。
 */
const FIELDS = {
    // ---- 上下文预算 ----
    /** 过线上限与压缩线之间的容忍。ceiling = line + tolerance。 */
    toleranceTokens: { kind: "number", def: 4096 },
    /** 计算输出余量时从窗口里扣掉的安全量。 */
    safetyTokens: { kind: "number", def: 2048 },
    /** 一条工具结果至少留多少 token，再少就是废信息。 */
    minToolResultTokens: { kind: "number", def: 1024 },
    /**
     * 截断后剩不到这么多 token 时，宁可不给内容。
     * 碎片太小模型会以为"我读到文件了"，然后基于 5% 的内容下结论。
     */
    minUsefulFragmentTokens: { kind: "number", def: 2048 },
    /**
     * 在 `turn_end` 里自己判断是否过线并写压缩条目（Q2/P5 的"抢先"路线）。
     * 默认**开启**：pi 的阈值用 chars/4 估算，对中文/日志低估约 30%，
     * 会和 Q1 的精确拦截错位成"工具全被拦、pi 永不压缩"。
     */
    compactWhenOverLine: { kind: "boolean", def: true },
    /**
     * 上下文越过压缩线时，拦下新的工具调用（Q1）。
     * 拦下来只给一条可行动的说明，不让工具再往上下文里塞东西。
     */
    blockToolsOverLine: { kind: "boolean", def: true },
    /**
     * 只保留这些工具声明（null / [] = 不动）。
     * 低上下文窗口下把工具裁到 1 个能省下几百 token 的 schema（实测 4→1 省 848）。
     */
    toolAllowlist: { kind: "object", def: null },
    /**
     * 从系统提示词里删掉的段名（pi 的 `sections` 键）。
     * 默认删 docs 与 skills：前者只在问 pi 自身时有用，后者把已装 skill 全列一遍。
     * 删的是**文本**；工具声明在 `toolsAdded` 字段里，不受影响。
     */
    dropSystemSections: { kind: "object", def: ["docs", "skills"] },
    /**
     * 是否把准入控制的判定细节写进日志文件。
     * **不写终端**：pi 的 TUI 会被扩展的 stdout 盖住（`ext/lib/log.js` 有说明）。
     * 平时保持 false；排查数字时打开，然后看 `logFile`。
     */
    debug: { kind: "boolean", def: false },
    /**
     * 日志文件路径；null = `<pi agent 目录>/logs/harness.log`
     * （默认 `~/.pi/agent/logs/harness.log`）。只认 `defaults` 里的值：扩展加载时读一次。
     */
    logFile: { kind: "string", def: null },
    // ---- 思考保留（压缩输入）----
    /** 只把最近这么大比例的思考块送给摘要器。 */
    thinkingBlockRatio: { kind: "number", def: 0.2 },
    /** 这些思考痕迹的总字符上限。超了从最老的整块丢，不截半块。 */
    thinkingBudgetChars: { kind: "number", def: 6000 },
    // ---- 摘要限额 ----
    /** 是否用扩展自己生成压缩摘要（P2/P3）。关掉就交回 pi 的默认压缩。 */
    customCompaction: { kind: "boolean", def: true },
    summaryMaxChars: { kind: "number", def: 4000 },
    // ---- 上下文与分词 ----
    /** 覆盖 models.json 的 contextWindow；null 表示用模型自己的。 */
    window: { kind: "number", def: null },
    /** 压缩线 = window − reserveTokens；null 表示用 pi settings 里的值。 */
    reserveTokens: { kind: "number", def: null },
    /** 压缩时保留最近多少 token；null 表示用 pi settings 里的值。 */
    keepRecentTokens: { kind: "number", def: null },
    /** 分词表目录；null 表示没配，计数退回 chars/4。 */
    tokenizer: { kind: "string", def: null }
};

export const HARNESS_DEFAULTS = Object.freeze(Object.fromEntries(Object.entries(FIELDS).map(([key, field]) => [key, field.def])));

const CONFIG_DIR = ".pi";
const CONFIG_FILE = "harness.json";

let CACHED;
let CACHED_FROM;

/** 配置文件路径：环境变量优先，否则 `<cwd>/.pi/harness.json`。 */
export function harnessConfigPath(cwd = process.cwd()) {
    const fromEnv = process.env.PI_HARNESS_CONFIG;
    if (fromEnv)
        return isAbsolute(fromEnv) ? fromEnv : resolvePath(cwd, fromEnv);
    return join(resolvePath(cwd), CONFIG_DIR, CONFIG_FILE);
}

/**
 * 读原始配置。文件不存在不算错误——全部取默认值。
 * 存在但解析失败**必须抛错**：静默用默认值会让"配置没生效"变成隐形故障。
 */
export function loadHarnessConfig(cwd = process.cwd()) {
    const path = harnessConfigPath(cwd);
    if (CACHED_FROM === path && CACHED)
        return CACHED;
    let raw = {};
    if (existsSync(path)) {
        let text;
        try {
            text = readFileSync(path, "utf8");
        }
        catch (err) {
            throw new Error(`harness 配置读不了：${path}（${err instanceof Error ? err.message : String(err)}）`);
        }
        try {
            raw = JSON.parse(text);
        }
        catch (err) {
            throw new Error(`harness 配置不是合法 JSON：${path}（${err instanceof Error ? err.message : String(err)}）`);
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            throw new Error(`harness 配置顶层必须是对象：${path}`);
    }
    CACHED = raw;
    CACHED_FROM = path;
    return raw;
}

/** 清空缓存（测试与切换工作目录时用）。 */
export function clearHarnessConfigCache() {
    CACHED = undefined;
    CACHED_FROM = undefined;
}

/** 从宽到窄：`*&#47;id` → `provider/*` → `provider/id`。 */
function modelKeys(model) {
    return [`*/${model.id}`, `${model.provider}/*`, `${model.provider}/${model.id}`];
}

function applyFields(target, source, where) {
    if (!source || typeof source !== "object")
        return;
    for (const [key, field] of Object.entries(FIELDS)) {
        const value = source[key];
        if (value === undefined)
            continue;
        if (field.kind === "number") {
            if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
                throw new Error(`harness 配置 ${where}.${key} 必须是非负数，收到 ${JSON.stringify(value)}`);
        }
        else if (field.kind === "string") {
            if (value !== null && typeof value !== "string")
                throw new Error(`harness 配置 ${where}.${key} 必须是字符串或 null，收到 ${JSON.stringify(value)}`);
        }
        else if (field.kind === "boolean") {
            if (typeof value !== "boolean")
                throw new Error(`harness 配置 ${where}.${key} 必须是布尔值，收到 ${JSON.stringify(value)}`);
        }
        else if (value !== null && typeof value !== "object") {
            throw new Error(`harness 配置 ${where}.${key} 必须是对象或 null，收到 ${JSON.stringify(value)}`);
        }
        target[key] = value;
    }
}

/**
 * 某个模型生效的配置：
 *   FIELDS.def ← defaults ← `*&#47;id` ← `provider/*` ← `provider/id`
 *
 * @param {{provider: string, id: string, contextWindow?: number}} model
 * @param {string} [cwd]
 */
export function harnessConfigFor(model, cwd = process.cwd()) {
    const raw = loadHarnessConfig(cwd);
    const merged = { ...HARNESS_DEFAULTS };
    applyFields(merged, raw.defaults, "defaults");
    if (model) {
        const models = raw.models;
        if (models && typeof models === "object") {
            for (const key of modelKeys(model))
                applyFields(merged, models[key], key);
        }
    }
    // window 没配就用模型自己的
    if (merged.window === null && model && typeof model.contextWindow === "number")
        merged.window = model.contextWindow;
    return merged;
}

/**
 * 压缩线与过线上限。`line` 是强制压缩的位置，`ceiling` 是可容忍的硬上限。
 *
 * @param {number} contextWindow 生效的窗口大小
 * @param {object} config `harnessConfigFor()` 的结果
 * @param {number} [fallbackReserve] 配置没写 reserveTokens 时用这个（来自 pi settings）
 */
export function harnessThresholds(contextWindow, config, fallbackReserve) {
    const reserve = config?.reserveTokens ?? fallbackReserve ?? 0;
    const line = Math.max(0, contextWindow - reserve);
    const tolerance = config?.toleranceTokens ?? HARNESS_DEFAULTS.toleranceTokens;
    return { line, ceiling: line + tolerance, reserve };
}
