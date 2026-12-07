/**
 * `ext/lib/log.js` 的单测：路径解析、debug 门控、滚动、失败不上抛、不碰终端。
 *
 * 跑法：node tests/unit-log.mjs
 *
 * 覆盖：
 *   1. 默认路径 = `<pi agent 目录>/logs/harness.log`（`PI_CODING_AGENT_DIR` 可覆盖）；
 *   2. `PI_HARNESS_LOG` 优先于配置里的 `logFile`；相对路径按 cwd 解析；
 *   3. `debug: false` 不写 DEBUG，INFO/WARN/ERROR 照写；
 *   4. 超过 `LOG_MAX_BYTES` 滚动成 `.1`；
 *   5. 写不进去（父路径是文件）不抛错，也**不回退到 console**；
 *   6. 扩展源码里不再有 `console.*`（回归护栏）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	configureLog,
	LOG_MAX_BYTES,
	logDebug,
	logError,
	logFilePath,
	logInfo,
	logWarn,
	resetLog,
	setDebugLogging,
} from "../ext/lib/log.js";
import { HARNESS_DEFAULTS } from "../ext/lib/harness-config.js";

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

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-log-"));
const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
const savedLogEnv = process.env.PI_HARNESS_LOG;
delete process.env.PI_HARNESS_LOG;
process.env.PI_CODING_AGENT_DIR = path.join(workDir, "agent");

// 1. 默认路径
resetLog();
configureLog({ cwd: workDir });
check(
	"默认路径在 pi agent 目录下",
	logFilePath() === path.join(workDir, "agent", "logs", "harness.log"),
	logFilePath(),
);

// 2. debug 门控
const gated = path.join(workDir, "gated.log");
configureLog({ file: gated, debug: false, cwd: workDir });
logDebug("[harness] debug-line");
logInfo("[harness] info-line");
const gatedText = fs.existsSync(gated) ? fs.readFileSync(gated, "utf8") : "";
check("debug=false 不写 DEBUG 行", !gatedText.includes("debug-line"), gatedText);
check("debug=false 仍写 INFO 行", gatedText.includes("info-line"), gatedText);

configureLog({ file: gated, debug: true, cwd: workDir });
logDebug("[harness] debug-on");
check("debug=true 写 DEBUG 行", fs.readFileSync(gated, "utf8").includes("debug-on"));
setDebugLogging(false);
logDebug("[harness] debug-off-again");
check("setDebugLogging 能即时关掉", !fs.readFileSync(gated, "utf8").includes("debug-off-again"));

// 3. 格式：`YYYY-MM-DD HH:MM:SS LEVEL [harness] ...`
const formatted = fs.readFileSync(gated, "utf8");
check(
	"每行带本地时间戳 + 级别",
	/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} INFO {1,2}\[harness\] info-line$/m.test(formatted),
	formatted.split(/\r?\n/)[0],
);
check("WARN / ERROR 级别可用", (() => {
	logWarn("[harness] warn-line");
	logError("[harness] error-line");
	const text = fs.readFileSync(gated, "utf8");
	return /WARN {1,2}\[harness\] warn-line/.test(text) && /ERROR {1,2}\[harness\] error-line/.test(text);
})());

// 4. 相对 logFile 按 cwd 解析
resetLog();
configureLog({ file: path.join("logs", "rel.log"), cwd: workDir });
logWarn("[harness] rel-line");
check("相对 logFile 按 cwd 解析", fs.existsSync(path.join(workDir, "logs", "rel.log")));

// 5. 环境变量优先
const envFile = path.join(workDir, "env.log");
process.env.PI_HARNESS_LOG = envFile;
configureLog({ file: path.join(workDir, "ignored.log"), cwd: workDir });
logError("[harness] env-line");
check("PI_HARNESS_LOG 优先于 logFile", fs.readFileSync(envFile, "utf8").includes("env-line"));
delete process.env.PI_HARNESS_LOG;

// 6. 滚动
const big = path.join(workDir, "big.log");
fs.writeFileSync(big, "x".repeat(LOG_MAX_BYTES));
configureLog({ file: big, cwd: workDir });
logInfo("[harness] after-rotate");
const rotated = `${big}.1`;
check("超过上限滚动到 .1", fs.existsSync(rotated), rotated);
check("滚动后新文件只有新内容", fs.readFileSync(big, "utf8").includes("after-rotate"), fs.statSync(big).size);

// 7. 写不进去：不抛错、不写 console
const blocker = path.join(workDir, "blocker");
fs.writeFileSync(blocker, "not a directory");
const saved = { log: console.log, warn: console.warn, error: console.error };
let consoleCalls = 0;
console.log = () => {
	consoleCalls++;
};
console.warn = () => {
	consoleCalls++;
};
console.error = () => {
	consoleCalls++;
};
let threw = false;
try {
	configureLog({ file: path.join(blocker, "sub", "x.log"), cwd: workDir });
	logInfo("[harness] cannot-write");
	logError("[harness] cannot-write-2");
}
catch {
	threw = true;
}
finally {
	console.log = saved.log;
	console.warn = saved.warn;
	console.error = saved.error;
}
check("写不进文件不抛错", !threw);
check("写不进文件也不回退到 console", consoleCalls === 0, String(consoleCalls));

// 8. 配置里有 logFile 字段
check("HARNESS_DEFAULTS 含 logFile（默认 null）", "logFile" in HARNESS_DEFAULTS && HARNESS_DEFAULTS.logFile === null);

// 9. 回归护栏：扩展源码（probe.ts 除外）不许有 console.*
const extRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ext");
const offenders = [];
function scan(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			scan(full);
			continue;
		}
		if (!/\.(ts|js)$/.test(entry.name) || entry.name === "probe.ts")
			continue;
		const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
		lines.forEach((line, index) => {
			// 注释里提到 console 不算
			if (/^\s*(\/\/|\*|\/\*)/.test(line))
				return;
			if (/\bconsole\.(log|info|warn|error|debug)\s*\(/.test(line))
				offenders.push(`${path.relative(extRoot, full)}:${index + 1}`);
		});
	}
}
scan(extRoot);
check("扩展源码不再写 stdout/stderr", offenders.length === 0, offenders.join(", "));

// 收尾
resetLog();
if (savedAgentDir === undefined)
	delete process.env.PI_CODING_AGENT_DIR;
else
	process.env.PI_CODING_AGENT_DIR = savedAgentDir;
if (savedLogEnv === undefined)
	delete process.env.PI_HARNESS_LOG;
else
	process.env.PI_HARNESS_LOG = savedLogEnv;
fs.rmSync(workDir, { recursive: true, force: true });

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
