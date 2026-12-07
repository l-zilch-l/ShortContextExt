/**
 * 冒烟：扩展加载时**不往 stdout/stderr 写任何东西**，日志落在文件里。
 *
 * 跑法：node tests/smoke-no-stdout.mjs
 *
 * 这是"日志盖住 pi 界面"那个问题的回归护栏：把 harness.ts 真正 import 进来、
 * 用假 API 调一次 factory、再把 9 个钩子逐一触发，全程监听 stdout/stderr，
 * 一个字节都不许出现（pi 的 TUI 会把这些字节直接画在界面上）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

/** 在"监听了 stdout/stderr"的前提下跑一段代码，返回被写出的内容。 */
async function capture(run) {
	const written = [];
	const realOut = process.stdout.write.bind(process.stdout);
	const realErr = process.stderr.write.bind(process.stderr);
	process.stdout.write = (chunk) => {
		written.push(String(chunk));
		return true;
	};
	process.stderr.write = (chunk) => {
		written.push(String(chunk));
		return true;
	};
	try {
		await run();
	}
	finally {
		process.stdout.write = realOut;
		process.stderr.write = realErr;
	}
	return written;
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-smoke-"));
const logFile = path.join(workDir, "harness.log");
// 日志路径与配置都指到临时目录，别碰仓库和用户目录。
process.env.PI_HARNESS_LOG = logFile;
process.env.PI_HARNESS_CONFIG = path.join(workDir, "missing.json"); // 不存在 = 全默认

let factoryThrew = null;
const handlers = {};
const loaded = { factory: undefined };

const loadNoise = await capture(async () => {
	try {
		const module = await import("../ext/harness.ts");
		loaded.factory = module.default;
		loaded.factory({
			on(type, handler) {
				(handlers[type] ??= []).push(handler);
				return () => {};
			},
		});
	}
	catch (error) {
		factoryThrew = error;
	}
});

check("默认导出是函数（loader 要求）", typeof loaded.factory === "function", typeof loaded.factory);
check("factory 不抛错", factoryThrew === null, factoryThrew?.stack ?? "");
check("加载 + factory 期间 stdout/stderr 为空", loadNoise.length === 0, loadNoise.join("").slice(0, 300));

const registered = Object.keys(handlers);
check("注册了 9 个钩子", registered.length === 9, `${registered.length}: ${registered.join(", ")}`);

const text = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "";
check("日志文件已创建", text.length > 0, logFile);
check("日志里有加载横幅", /factory called — 上下文治理扩展已加载/.test(text), text.slice(0, 200));
check(
	"日志带时间戳与级别",
	/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} INFO {1,2}\[harness\]/m.test(text),
	text.slice(0, 120),
);

// 逐个触发钩子：没有 ctx.model 时会提前 return，但也足以证明"跑一遍钩子不会写终端"。
const fakeCtx = {
	hasUI: false,
	ui: {},
	model: undefined,
	sessionManager: {
		buildSessionProjection: () => ({ messages: [] }),
		getBranch: () => [],
	},
	modelRegistry: {},
	getContextUsage: () => undefined,
};
const hookNoise = await capture(async () => {
	for (const list of Object.values(handlers)) {
		for (const handler of list) {
			try {
				await handler({}, fakeCtx);
			}
			catch {
				// 钩子内部自己兜住了异常；这里抛出来也不算失败，只要没写终端
			}
		}
	}
});
check("钩子跑一遍仍不写 stdout/stderr", hookNoise.length === 0, hookNoise.join("").slice(0, 300));

fs.rmSync(workDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0)
	process.exitCode = 1;
