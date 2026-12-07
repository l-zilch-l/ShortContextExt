/**
 * 扩展日志：**一律写文件，不碰 stdout / stderr**。
 *
 * 为什么不能 `console.log`：pi 的交互 TUI 直接接管终端，扩展打印的每一行都会
 * 盖在界面上、挤掉编辑框（pi 自己在 `dist/core/extensions/loader.js` 里也注明了
 * "console.error 会画在交互 TUI 上"）。所以这里把判定细节、告警、异常全部
 * 追加到日志文件；界面只留 pi 自己的 UI 通知（见 `harness.ts` 的 `notifyOnce`）。
 *
 * 三条硬约束：
 *   1. **永不抛错**——日志失败绝不能中断工具管线；
 *   2. **失败也不回退到 console**——那正是要避免的行为，宁可丢一行日志；
 *   3. 零第三方依赖（pi 用 jiti 直接加载，单测也能 `import`）。
 *
 * 文件位置（按优先级）：
 *   1. 环境变量 `PI_HARNESS_LOG`（绝对路径，或相对 `cwd`）；
 *   2. harness 配置的 `logFile`（同上）；
 *   3. `<pi agent 目录>/logs/harness.log`，默认 `~/.pi/agent/logs/harness.log`。
 *
 * 单个文件超过 {@link LOG_MAX_BYTES} 就滚动成 `<file>.1`（只留一份旧文件）。
 */
import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

/** 单个日志文件的上限；启动准备时或写入过程中超过就滚动。 */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;

/** 滚动出来的旧文件后缀。 */
const ROTATE_SUFFIX = ".1";

/** 级别列宽，保证同一次会话里日志左对齐。 */
const LEVEL_WIDTH = 5;

/** 当前设置：`file` 为 null 表示用默认路径。 */
let settings = { file: null, debug: false, cwd: process.cwd() };
/** 已经确认过目录、滚动状态的文件路径（避免每行都 stat）。 */
let prepared;
/** 解析一次就缓存；`configureLog` / `resetLog` 会清掉。 */
let cachedPath;
/** 当前文件已写字节数，用来判断要不要滚动。 */
let writtenBytes = 0;

function pad2(value) {
	return String(value).padStart(2, "0");
}

/** 本地时间戳：日志是给人看的，用本地时区比 ISO/UTC 好读。 */
function timestamp() {
	const now = new Date();
	return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} `
		+ `${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
}

/** 允许 `~/xxx` / `~\xxx` 写法（Windows 下两种都常见）。 */
function expandHome(file) {
	if (file === "~")
		return homedir();
	if (file.startsWith("~/") || file.startsWith("~\\"))
		return join(homedir(), file.slice(2));
	return file;
}

/** 默认路径：跟 pi 的全局 agent 目录走（`PI_CODING_AGENT_DIR` 可覆盖）。 */
function defaultFile(cwd) {
	const configured = process.env.PI_CODING_AGENT_DIR;
	const agentDir = configured ? resolve(cwd, expandHome(configured)) : join(homedir(), ".pi", "agent");
	return join(agentDir, "logs", "harness.log");
}

function resolveFile() {
	const fromEnv = process.env.PI_HARNESS_LOG;
	if (fromEnv) {
		const file = expandHome(fromEnv);
		return isAbsolute(file) ? file : resolve(settings.cwd, file);
	}
	if (typeof settings.file === "string" && settings.file.trim().length > 0) {
		const file = expandHome(settings.file);
		return isAbsolute(file) ? file : resolve(settings.cwd, file);
	}
	return defaultFile(settings.cwd);
}

/**
 * 配置日志目标。启动时由扩展调用一次；切换模型时只用 {@link setDebugLogging}。
 *
 * @param {{ file?: string | null, debug?: boolean, cwd?: string }} [options]
 *   `file` 为 null/空 → 默认路径；相对路径按 `cwd` 解析。
 */
export function configureLog(options = {}) {
	settings = {
		file: typeof options.file === "string" ? options.file : null,
		debug: Boolean(options.debug),
		cwd: options.cwd ?? process.cwd(),
	};
	prepared = undefined;
	cachedPath = undefined;
	writtenBytes = 0;
}

/** 只改详细程度（逐模型配置里 `debug` 可能不同）。 */
export function setDebugLogging(enabled) {
	settings.debug = Boolean(enabled);
}

/** 当前是否在记 DEBUG 级日志。 */
export function isDebugLogging() {
	return settings.debug;
}

/** 实际生效的日志文件路径；解析失败时返回 null。 */
export function logFilePath() {
	if (cachedPath === undefined) {
		try {
			cachedPath = resolveFile();
		}
		catch {
			cachedPath = null;
		}
	}
	return cachedPath ?? null;
}

/** 清空状态（单测用）。 */
export function resetLog() {
	settings = { file: null, debug: false, cwd: process.cwd() };
	prepared = undefined;
	cachedPath = undefined;
	writtenBytes = 0;
}

function rotate(path) {
	const rotated = `${path}${ROTATE_SUFFIX}`;
	try {
		unlinkSync(rotated);
	}
	catch {
		// 没有旧文件，正常
	}
	try {
		renameSync(path, rotated);
	}
	catch {
		// 滚不动就继续追加：宁可文件变大，也不能丢日志
	}
}

/** 目录就绪 + 启动时检查一次滚动。失败返回 false（不抛错）。 */
function prepare(path) {
	if (prepared === path)
		return true;
	try {
		mkdirSync(dirname(path), { recursive: true });
	}
	catch {
		return false;
	}
	writtenBytes = 0;
	try {
		writtenBytes = statSync(path).size;
	}
	catch {
		// 文件还不存在，正常
	}
	if (writtenBytes >= LOG_MAX_BYTES) {
		rotate(path);
		writtenBytes = 0;
	}
	prepared = path;
	return true;
}

function write(level, message) {
	try {
		const path = logFilePath();
		if (!path || !prepare(path))
			return;
		const line = `${timestamp()} ${level.padEnd(LEVEL_WIDTH)} ${message}\n`;
		appendFileSync(path, line, "utf8");
		writtenBytes += Buffer.byteLength(line, "utf8");
		if (writtenBytes >= LOG_MAX_BYTES) {
			rotate(path);
			writtenBytes = 0;
		}
	}
	catch {
		// 日志失败不影响主流程，且绝不回退到 console（会盖住 pi 的界面）
	}
}

/** 判定细节，仅在 `debug` 打开时记录。 */
export function logDebug(message) {
	if (!settings.debug)
		return;
	write("DEBUG", message);
}

/** 常规信息（启动横幅、分词表来源等），只写文件。 */
export function logInfo(message) {
	write("INFO", message);
}

/** 可恢复的问题：配置缺失、自检不一致等。 */
export function logWarn(message) {
	write("WARN", message);
}

/** 功能降级或异常。 */
export function logError(message) {
	write("ERROR", message);
}
