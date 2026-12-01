# pi 1.6.1 扩展能力清单

> 目的：判定「不改 pi 源码，只靠扩展」能否完成本项目的上下文治理。
> 所有结论都标了 `文件:行号`。**确证的与未确证的分开列。**
>
> 源码根（**必须是未经修改的安装**）：
> - `CA` = `<pi-install>\node_modules\@earendil-works\pi-coding-agent\dist\`
> - `AI` = `...\@earendil-works\pi-ai\dist\`

---

## 0. 结论

**ADR-010 的前提「扩展 API 够不到这几件事」在 1.6.1 上不成立。**

但不是原样的"够得到"——有两处必须**换一种做法**：

1. **压缩阈值改不了。** `shouldCompact()` 直接读设置（`CA\core\agent-session.js:2497-2503`），
   没有任何钩子能改这个判据。
2. **`context` 钩子在压缩决策之后。** 在里面调 `compact()` 只会 `abort()` 掉当前请求。

补偿办法是**抢先**而不是**改判据**：在 `turn_end`（早于下一轮的阈值检查）自己写入压缩 / 编辑上下文。

---

## 1. 扩展能 import 什么

`CA\core\extensions\virtual-modules.js:14-41` 的 `VIRTUAL_MODULES`：

| 模块 | 实际内容 |
|---|---|
| `@earendil-works/pi-ai` | → `pi-ai-extension-view.js` → `export * from "pi-ai/compat"` |
| `@earendil-works/pi-ai/compat` `/models` `/oauth` `/providers/all` | 对应子入口 |
| `@earendil-works/pi-coding-agent` | 整个包的 index |
| `@earendil-works/pi-agent-core` `/pi-tui` | 核心与 UI |
| `typebox` 系列 | 工具 schema |

`pi-ai/compat` 再导出所有 provider API，含：

```js
// AI\api\openai-completions.js
export const stream = (model, context, options) => {...}
export const streamSimple = (model, context, options) => {...}
```

## 2. handler 的第二参

`types.d.ts:1232`：`ExtensionHandler<E,R> = (event: E, ctx: ExtensionContext)`

`ExtensionContext`（`types.d.ts:238-278`，构造于 `runner.js:627-705`）：
`ui, mode, hasUI, cwd, sessionManager, modelRegistry, model, scopedModels, thinkingLevel,
signal, isIdle(), isProjectTrusted(), abort(), hasPendingMessages(), shutdown(),
getContextUsage(), compact(options), getSystemPrompt()`

### 调模型的入口是 `modelRegistry`，不是 ctx 的方法

```ts
// CA\core\model-registry.d.ts:40
complete<TApi>(model, context, options?): Promise<AssistantMessage>
```

注释："Synchronous compatibility facade exposed to extensions"（`:17-21`）。

调用链：`model-registry.js:77-79` → `model-runtime.js:505-507`（`complete = stream().result()`）
→ `:463-496 prepareRequest` 自动注入 apiKey/headers。**不用自己找密钥。**

```js
await ctx.modelRegistry.complete(ctx.model, { systemPrompt, messages }, { signal })
```

> `ctx.executeTool` **不能**间接调模型，而且只存在于 `ExtensionToolContext`，事件 handler 里没有。

## 3. 钩子全表

| 钩子 | 返回值 | 能力 | 证据 |
|---|---|---|---|
| `tool_call` | `{block?, reason?, terminate?}`，可原地改 `input` | 拦下工具调用 | `types.d.ts:1117-1127` |
| `tool_result` | `{content?, details?, structuredContent?, isError?, usage?}` | 替换工具结果 | `types.d.ts:1142-1148` |
| `context` | `{messages?}` | 替换对话（**不含 system**） | `types.d.ts:1110-1112`、`:700-708` |
| `context_with_system` | `{messages?}` | 连 prompt 一起接管 | `types.d.ts:710-715` |
| `session_before_compact` | `{cancel?, compaction?: CompactionResult}` | 取消 / 整包提供压缩结果 | `types.d.ts:1165-1168` |
| `before_provider_request` | `unknown`（整体替换 payload） | 改最终请求体 | `types.d.ts:716-720` |
| `before_agent_start` | `{message?, systemPrompt?}` | 替换系统提示词 | `types.d.ts:1152-1157` |
| `turn_end` | `BoundaryResult {entries?, continue?}` | **写入条目**（压缩/上下文编辑） | `agent-session.js:580-591` |
| `agent_before_settle` | `{entries?, continue?}` | settle 后补条目并再发一次请求 | `agent-session.js:1639-1662` |

## 4. 执行顺序（这一节决定成败）

```
_startRun
 └─ _checkCompaction              agent-session.js:1558      ← 首个请求前的检查
 └─ agent.prompt → runLoop         agent-loop.js:84
     └─ prepareNextTurn            :98
         └─ _compactBeforeNextAssistantResponse  agent-session.js:599
             └─ _runAutoCompaction("threshold")  :489      ← pi 自己的阈值压缩
     └─ prepareRequest             agent-loop.js:128
         └─ 用 projection 重建 messages          agent-session.js:494-511
     └─ streamAssistantResponse    agent-loop.js:146
         └─ transformContext       :268-270        ← **context 钩子在这里**
         └─ convertToLlm           :272
         └─ streamFunction         :276
```

**结论：`context` 在压缩决策之后、请求发出之前。**

再往后是工具执行：`afterToolCall`（`agent-loop.js:601-626`）→ `message_end`（`:671-674`）
→ `appendMessage` 写进 session（`agent-session.js:818-831`）→ 下一轮。

**`turn_end`（`agent-session.js:580-591`）早于下一轮的 `:599` 阈值检查**——这是抢先的位置。

## 5. 七个补丁逐条对照

| 补丁 | 钩子方案 | 判定 |
|---|---|---|
| P1 输出余量 | `before_provider_request` 改 payload 里的 `max_tokens` | ✅ clamp 在前、钩子在后，不会被夹回（§6.1） |
| P2 thinking 进压缩 | `preparation.messagesToSummarize` + `modelRegistry.complete` 自己序列化 | ✅ |
| P3 摘要格式 | 返回 `compaction` 整包，**pi 之后不再调模型**（§6.2） | ✅ |
| P4 删系统提示词段落 | `context_with_system`（输出原样采用）或 `before_agent_start.systemPrompt` | ✅ |
| P5 压缩触发时机 | **改不了阈值**；到自己的线就在 `turn_end` 返回 compaction draft | ✅ 已验证（07 §5；`ctx.compact()` 会 abort，已排除） |
| P6 准入截断 | `tool_result` 返回 `{content}`，**在落盘与下一轮之前**（§6.3） | ✅ |
| Q1 过线拦工具 | `tool_call` 返回 `{block, reason}` | ✅ |
| Q2 丢思考/丢工具调用 | 用压缩代替丢弃：`turn_end` 写 compaction draft | ✅ 不需要 `context_edit` |

## 6. 已确证的细节

### 6.1 输出上限：clamp 在前，钩子在后

```js
// AI\api\simple-options.js
:3   const CONTEXT_SAFETY_TOKENS = 4096;
:6   const CONTEXT_SAFETY_RATIO = 0.15;
:17  const margin = Math.max(CONTEXT_SAFETY_TOKENS, Math.ceil(input * CONTEXT_SAFETY_RATIO));
:22  return Math.min(maxTokens, Math.max(MIN_MAX_TOKENS, room));
```

- 余量**不是纯常量**：`max(4096, input×0.15)`。只有 `input ≲ 27,307` 时 4096 才起作用。
- clamp 在 `streamSimple` 内、`stream()` 之前；`before_provider_request` 在 `stream()` 内、
  `buildParams` 之后。**钩子之后没有任何再 clamp。**
- payload 是**最终请求体**，返回值**整体替换**（`runner.js:1080-1108`，注册于 `sdk.js:224-229`）。
- **没有全局输出上限设置**；per-model `maxTokens` 只作 clamp 输入，**只能压低不能放宽**。
- 若把 `max_tokens` 降到 ≤ Anthropic 的 `budget_tokens` 会被 400 拒
  （`anthropic-messages.js:871/1105`）。本项目端点不走这条。

### 6.2 `session_before_compact` 返回 `compaction` 后，pi 不再调模型

`agent-session.js:2358-2375`（手动）/ `:2648-2665`（自动）：`result.compaction` 逐字段原样采用
（`:2382-2389` / `:2673-2680`），**否则**才走 `_runDefaultCompaction`（`:2311-2314` / `:2683`）。

写盘走 `appendCompaction`（`session-manager.js:905-921`），只补 id/timestamp/parentId
与 `firstKeptEntryId ?? id`，**不对 summary 做校验**。

→ **摘要内容完全由扩展掌控。**

### 6.3 `tool_result` 在落盘与下一轮之前

`agent-loop.js:601-626` 合并 content/details/isError → `:404` `createToolResultMessage`
→ `:671-674` `message_end` → `agent-session.js:818-831` `appendMessage`
→ 下一轮请求。

返回的 content 同时进 transcript（`agent-session.js:423` 采用）。
**但它不是最后一道**——`message_end`（`:998-1015`）还能再替换。

### 6.4 `ctx.compact()` 会中止当前 run，不是死锁

`types.d.ts:275` `compact(): void`；`runner.js:696-699` 丢弃返回值；
`agent-session.js:2937-2948` 是 `void (async()=>{ await this.compact(...) })()`。

`compact()` 首行 `await this.abort()`（`:2336`），abort（`:2082-2093`）置
`_agentRunAbortRequested`、调 `agent.abort()`、再 `await waitForIdle()`。

**没有重入锁**：`isCompacting`（`:1295-1299`）只是派生 getter，`compact()` 从不检查它。

→ 在 handler 里调 `await ctx.compact()` **不会死锁，也不被忽略**，但它会先中止当前 run。
这就是为什么"在 `context` 里决定压缩"不可行——那一次请求会被自己掐掉。

### 6.5 `agent_before_settle` 能在 settle 后补压缩再继续

时机：`_startRun` 循环（`:1523-1535`）在 `_handlePostAgentRun`（含 `:1632` 的压缩检查）
返回 false 后、且注册了 handler 时才走（`:1639-1662`）。

`continue: true`：先 `_commitBoundaryDrafts`（`:1646`），`canContinue` 要求末条 llm 消息
非 assistant 且有非 system 上下文（`:674-692`），然后 `agent.continue()` 发新请求。

`entries` 接受 `{type:"compaction", summary, firstKeptEntryId, details, usage}`
（`:651-655`，`fromHook=true`）。**摘要必须自己给，pi 不代跑。**

## 7. 确实做不到的一件事

**改不了 `shouldCompact()` 的判据。**

`agent-session.js:2497-2503` 直接读设置算阈值，没有任何钩子被咨询。
所以"把压缩线从 A 改成 B"这个动作，扩展做不了——只能：
- 到 B 时**自己**写一条 compaction 条目（`turn_end` / `agent_before_settle`）
- 或取消 pi 在 A 触发的压缩（`session_before_compact` 的 `cancel`）

效果等价，但**机制不同**：改源码是"改判据"，扩展是"抢先执行 + 拦截"。

## 8. 挂载方式

`settings-schema.js` 有 `extensions: Type.Optional(Type.Array(Type.String()))`——
本地文件路径或目录。加载器用 **jiti 直接跑 TypeScript**，不需要构建
（`CA\core\extensions\loader.js:2`）。

**挂扩展是纯配置，不改源码。**

## 9. 与 ADR 的关系

[ADR-001] 原本选择"只写扩展"，[ADR-010] 以"扩展够不到"为由改成直接改源码。

本文档证明 **ADR-010 那张表的五条理由，四条不成立、一条只对一半**：

| ADR-010 的说法 | 实际 |
|---|---|
| 何时开始压缩 ❌ | 判据确实改不了，但可以抢先做 + 取消（§6.4、§7） |
| 每步检查 ❌ | `tool_result` 每个工具调用触发一次（§6.3） |
| thinking 进压缩 ❌ | `preparation.messagesToSummarize` 拿得到（§5） |
| 摘要段结构与长度 ❌ | 返回 `compaction` 后 pi 不再调模型（§6.2） |
| 删系统提示词两段 ❌ | `context_with_system` 输出原样采用（§3） |

错误出在哪：当初只看 `session_before_compact` 的**事件字段**，没看它的**返回类型**，
也没翻 `virtual-modules.js`。
