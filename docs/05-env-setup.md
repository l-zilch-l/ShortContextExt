# 05 环境搭建：最小 pi 扩展跑通（探针）

> **状态：已跑通。** 本文所有代码、配置、命令行、输出都是本机实跑的真实结果，
> 不是"应该可以"。验证时间：2026-12-01，pi 1.6.1，Node v24.18.0，Windows。

---

## 0. 一句话结论

pi 1.6.1 的扩展 = **一个默认导出函数的 TypeScript 文件**，在 `.pi/settings.json` 的
`extensions` 数组里用**绝对路径**登记，`pi -p -a "..."` 跑一次请求即可看到钩子输出。
**不需要构建、不需要 package.json、不需要装依赖。**

---

## 1. 扩展文件放哪

```
<repo>\
  .pi\settings.json      ← 注册（项目级配置）
  ext\probe.ts           ← 扩展本体（本文件）
  probes\probe-run.log   ← 验证输出存档
  probes\bad-export.ts   ← 故意错误的导出，用来复现报错
```

pi 有两条自动发现路径（`dist/core/extensions/loader.js:689-726`）：
`<cwd>/.pi/extensions/*.ts` 和 `~/.pi/agent/extensions/*.ts`。
本项目**不走**自动发现，走 `extensions` 显式注册，因为要精确控制加载哪一个。
（注意：`ext/` 不是 `extensions/`，所以不会被自动扫到，不会重复加载。）

---

## 2. 扩展的导出形式（先看源码，不猜）

`dist/core/extensions/loader.js:507-515`：

```js
const module = await jiti.import(canonicalizePath(extensionPath), { default: true });
const factory = module;
if (typeof factory !== "function") {
    return undefined;      // → "Extension does not export a valid factory function"
}
```

对应类型（`dist/core/extensions/types.d.ts:1571`）：

```ts
export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;
```

**所以唯一合法的导出是：**

```ts
export default function (pi) { ... }        // ✅ default 必须是"函数"
```

以下全部**不行**（会报错，见 §7）：
`export const probe = ...`、`export { probe as default }` 指向非函数、
`export default { on(...) {} }`（对象）、`module.exports = {}`（CommonJS 对象）。

注册钩子：`pi.on("<事件名>", handler)`，返回取消订阅函数；handler 签名是
`(event, ctx) => R | Promise<R>`（`types.d.ts:1232`）。本项目只用 `event`。

---

## 3. 最小可用代码骨架（就是跑通的这一份）

`<repo>\ext\probe.ts`：

```ts
/**
 * 最小探针扩展：只把钩子被调用这件事打到控制台。
 * 导出形式：必须默认导出一个函数 (pi: ExtensionAPI) => void | Promise<void>
 */

// 纯类型导入，运行时被 jiti 擦除，不会触发模块解析。
import type { ExtensionAPI, ToolResultEvent } from "@earendil-works/pi-coding-agent";

const TAG = "[probe]";

/** 把 content 里所有 text 片段拼起来（content 是 (TextContent|ImageContent)[]）。 */
function textOf(content: ToolResultEvent["content"]): string {
	let out = "";
	for (const part of content ?? []) {
		if (part && part.type === "text") out += part.text;
	}
	return out;
}

/** 先只按 char/4 粗估 token。 */
function estTokens(s: string): number {
	return Math.ceil(s.length / 4);
}

export default function probe(pi: ExtensionAPI): void {
	console.log(`${TAG} factory called — extension loaded`);

	// 1) tool_call：打印工具名
	pi.on("tool_call", (event) => {
		console.log(`${TAG} tool_call tool=${event.toolName} id=${event.toolCallId}`);
	});

	// 2) tool_result：工具名 + content 前 80 字符 + token 数(char/4)
	pi.on("tool_result", (event) => {
		const text = textOf(event.content);
		const head = text.slice(0, 80).replace(/\s+/g, " ");
		console.log(
			`${TAG} tool_result tool=${event.toolName} chars=${text.length} estTokens=${estTokens(text)} isError=${event.isError} head=${JSON.stringify(head)}`,
		);
	});

	// 3) context：messages 条数
	pi.on("context", (event) => {
		console.log(`${TAG} context messages=${event.messages.length}`);
	});

	pi.on("agent_end", () => {
		console.log(`${TAG} agent_end`);
	});
}
```

要点：

- `import type` 是**类型专用**导入，jiti 转译时整条擦掉，不会去解析模块。
  如果要**运行时**用 `@earendil-works/pi-coding-agent` 等模块，也只能 import
  虚拟模块白名单里的（`dist/core/extensions/virtual-modules.js:14-41`）。
- 钩子名必须精确：`tool_call` / `tool_result` / `context`（不是 `onToolResult`）。
- `content` 是 `(TextContent | ImageContent)[]`，取文本要自己拼 `part.text`。
- `console.log` 在 `-p` 模式直接进 stdout，可被 shell 捕获。

---

## 4. 注册方式（确切 JSON）

`<repo>\.pi\settings.json`（全文件就这 5 行）：

```json
{
  "extensions": [
    "<repo>\\ext\\probe.ts"
  ]
}
```

- 键名确切是 **`extensions`**，类型 `string[]`
  （`dist/core/settings-schema.d.ts:76`：`extensions: Type.TOptional<Type.TArray<Type.TString>>`）。
- 值可以是**文件**或**目录**。目录会按 `package.json` 的 `pi.extensions` → `index.ts` →
  `index.js` 顺序找入口（`loader.js:619-647`）。
- **JSON 里的反斜杠必须双写**（`\\`）。用正斜杠 `<repo>/ext/probe.ts`
  也实测可用，二选一。
- 用**绝对路径**的理由见 §7 第 1 条：相对路径的基准目录是 `.pi/` 而不是项目根，
  而且写错时**静默跳过、不报错**。

---

## 5. 怎么跑（确切命令行）

```powershell
cd <repo>

$cli = '<pi-install>\node_modules\@earendil-works\pi-coding-agent\dist\cli.js'

node $cli -p -a --no-session `
  --provider example-provider --model example-model `
  --tools read `
  "Use the read tool to read the file <repo>\README.md, then reply with the single word DONE."
```

参数逐条理由（都来自 `node $cli --help`）：

| 参数 | 为什么必须 |
|---|---|
| `dist\cli.js` | 任务要求；**不能**用 `dist\bundle\cli.js` |
| `-p`（`--print`） | 非交互，跑完即退出；不加就进 TUI |
| `-a`（`--approve`） | **信任项目本地文件**。不加则 `.pi/settings.json` 整个被忽略 → 扩展不加载且**没有任何提示** |
| `--no-session` | 不落 session 文件，避免污染 |
| `--provider example-provider --model example-model` | 本地服务 `http://127.0.0.1:8080/v1`（`openai-completions`），来自 `~/.pi/agent/models.json`。实测在线 |
| `--tools read` | 白名单只留 `read`，保证模型一定会走一次 `tool_result` |

**探活本地服务：**

```powershell
(Invoke-WebRequest http://127.0.0.1:8080/v1/models -UseBasicParsing).Content
# 返回 {"object":"list","data":[{"id":"example-model",... "status":{"value":"loaded"}}]}
```

**检查扩展有没有被登记**：`pi list` 只列 **package 来源**（npm/git）的扩展，
本地文件扩展**不会**出现，输出是 `No packages installed.`。`--help` 也**没有**
"列出已加载扩展"的选项。唯一可靠的判定信号是启动时那行 `[probe] factory called`。

---

## 6. 验证成功的证据（原文）

`probes/probe-run.log`（`exit=0`）：

```
[probe] factory called — extension loaded
[probe] context messages=1
[probe] tool_call tool=read id=call_8f2a919dc1d54d8a94c2ee5c
[probe] tool_result tool=read chars=1299 estTokens=325 isError=false head="<README 前 1,300 字符>"
[probe] context messages=3
[probe] agent_end
DONE
```

怎么读这段：

- `factory called` → 模块被 jiti 加载，默认导出的函数被调用（注册成功）。
- `context messages=1` → 第一次请求前，上下文只有 1 条用户消息。
- `tool_call tool=read` → **工具调用前**钩子触发。
- `tool_result tool=read chars=1299 estTokens=325` → **工具执行后**钩子触发；
  1299 字符 ÷ 4 = 324.75 → 325，与 `content` 实际长度一致（读的是 README.md）。
- `context messages=3` → 第二次请求前（user + assistant(toolCall) + toolResult）变成 3 条。
- `agent_end` → 一轮结束。
- 最后一行 `DONE` 是模型回复。

**三个要求的钩子（`tool_result` / `tool_call` / `context`）全部实测触发。**

---

## 7. 踩到的坑（都是本机实跑复现的）

### 坑 1：相对路径不按项目根解析，而且错了不报错

`.pi/settings.json` 里写 `"ext/probe.ts"` 或 `"./ext/probe.ts"`（cwd = `<repo>`）：

```
（无任何 [probe] 输出，也没有任何报错，pi 正常回答 OK）
```

机制：settings 里的本地扩展路径以**作用域基准目录**解析，项目级的基准是 **`.pi\`**，
不是 cwd（`core/package-manager.js:2000-2014` 的 `getBaseDirForScope` + `resolvePathFromBase`）；
解析结果不存在时直接 `return`，**静默丢弃**（同文件 `:1208-1212`）。

实测：

| settings 里写的 | 结果 |
|---|---|
| `ext/probe.ts` | ❌ 静默不加载 |
| `./ext/probe.ts` | ❌ 静默不加载 |
| `../ext/probe.ts`（即 `.pi/../ext/`） | ✅ 加载 |
| `<repo>\\ext\\probe.ts` | ✅ 加载 |
| `<repo>/ext/probe.ts` | ✅ 加载 |

→ **结论：写绝对路径。别用相对路径。**

### 坑 2：不加 `-a`，项目配置被整体忽略

```powershell
node $cli -p --no-session --provider example-provider --model example-model --tools read "Say OK."
# 输出：OK          ← 没有 [probe] 任何一行
```

同样命令加 `-a` 就正常。`-p` 是非交互，**没有信任弹窗**，
未信任时 `SettingsManager.loadFromStorage` 对 project scope 直接返回 `{}`
（`core/settings-manager.js:257-260`）。这是最容易误判成"扩展没生效"的地方。

### 坑 3：导出形式错误 → 启动即失败，报错原文

`probes/bad-export.ts` 内容是 `export const notAFunction = 1;`：

```
Error: Failed to load extension "<repo>\probes\bad-export.ts": Extension does not export a valid factory function: <repo>\probes\bad-export.ts
Hint: Start without extensions using "pi -ne".
```

### 坑 4：路径不存在 → 报错原文（与坑 1 不同！）

```
Error: Failed to load extension "<repo>\ext\does-not-exist.ts": Extension path does not exist: <repo>\ext\does-not-exist.ts
Hint: Start without extensions using "pi -ne".
```

注意对比：**显式 `-e` 传的路径不存在会报错退出（exit 1）**，而
**settings 里登记的路径不存在是静默跳过**。所以"没输出"时要先怀疑路径，而不是怀疑钩子。

### 坑 5：`console.log` 在 TUI 模式会被界面盖掉

交互模式下 stdout 被 TUI 接管，`console.log` 会画花屏/被重绘覆盖。
验证阶段一律用 `-p`。要长期留痕就自己写文件，不要依赖控制台。

> **已改（2026-12-07）**：扩展现在把全部日志写进 `~/.pi/agent/logs/harness.log`
> （`ext/lib/log.js`），终端上不再有任何输出，TUI 不会再被盖住。

### 坑 6：别 import 白名单外的模块

只有下列模块能 import（`virtual-modules.js:14-41`）：
`typebox`（含 `/compile` `/value`）、`@earendil-works/pi-ai`（含
`/compat` `/models` `/oauth` `/providers/all`）、`@earendil-works/pi-coding-agent`、
`@earendil-works/pi-agent-core`、`@earendil-works/pi-tui`。
本项目自带的 `ext/lib/*.js` 只能**相对路径** import 自己的文件，不要写成裸包名。

---

## 8. 下一步

探针通了，说明"不改 pi 源码、只挂扩展"这条路线在 1.6.1 上**机制可用**。
后续把 `tool_result` 里的 `char/4` 换成真 tokenizer（`ext/lib/tokenizer.js`），
再把截断逻辑接上即可。
