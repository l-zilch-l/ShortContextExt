/**
 * `.pi/harness.json` 与 `models.json` 的一致性检查（不需要模型）。
 *
 * 跑法：node tests/unit-config.mjs
 * 默认用 tests/fixtures/ 下的示例；用 PI_MODELS_JSON / PI_HARNESS_JSON 覆盖。
 *
 * 检查：
 *   1. models.json 的每个 provider/modelId 都有一条显式配置（一一对应）；
 *   2. 配置里的 window 与 models.json 的 contextWindow 一致；
 *   3. 阈值合法：0 < line < ceiling ≤ window；
 *   4. 压缩余量 = reserve − tolerance − safety > 0（否则压缩请求发不出去）。
 */
import fs from "node:fs";
import path from "node:path";
import { harnessConfigFor, harnessThresholds, loadHarnessConfig } from "../ext/lib/harness-config.js";

let pass = 0;
let fail = 0;
function check(name, condition, detail) {
	if (condition) {
		pass++;
	}
	else {
		fail++;
		console.log(`FAIL  ${name}${detail ? `  → ${detail}` : ""}`);
	}
}

const MODELS_JSON = process.env.PI_MODELS_JSON ?? path.resolve("tests/fixtures/models.json");
process.env.PI_HARNESS_CONFIG = path.resolve(process.env.PI_HARNESS_JSON ?? "tests/fixtures/harness.json");
const models = JSON.parse(fs.readFileSync(MODELS_JSON, "utf8"));
const raw = loadHarnessConfig();

const entries = [];
for (const [provider, value] of Object.entries(models.providers ?? {})) {
	for (const model of value.models ?? [])
		entries.push({ provider, id: model.id, contextWindow: model.contextWindow });
}

check("models.json 能读到", entries.length > 0, String(entries.length));
check(".pi/harness.json（或 fixtures）能读到", Boolean(raw?.models), JSON.stringify(Object.keys(raw ?? {})));

for (const model of entries) {
	const key = `${model.provider}/${model.id}`;
	check(`${key} 有显式配置`, Boolean(raw?.models?.[key]));

	const config = harnessConfigFor(model);
	const { line, ceiling, reserve } = harnessThresholds(config.window, config, 16384);
	check(`${key} window 与 models.json 一致`, config.window === model.contextWindow, `${config.window} vs ${model.contextWindow}`);
	check(`${key} 阈值合法`, line > 0 && ceiling > line && ceiling <= config.window, `line=${line} ceiling=${ceiling} window=${config.window}`);
	check(`${key} 压缩余量 > 0`, reserve - (config.toleranceTokens ?? 0) - (config.safetyTokens ?? 0) > 0,
		`reserve=${reserve} tol=${config.toleranceTokens} safety=${config.safetyTokens}`);
}

console.log(`\n${pass} passed, ${fail} failed（${entries.length} 个模型）`);
if (fail > 0)
	process.exitCode = 1;