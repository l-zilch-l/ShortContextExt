# 02 · 迁移对照：每个改动怎么用钩子实现

> 早期实现的补丁编号沿用，方便对照。
> 判据：**接口层面已确证** ≠ **行为已验证**。后者一个都还没有。

---

## 总表

| # | 旧实现（改源码） | 新实现（钩子） | 难度 | 状态 |
|---|---|---|---|---|
| P1 | `simple-options.js` 里改 `CONTEXT_SAFETY_TOKENS` | `before_provider_request` 改 `max_tokens` | 低 | ✅ 已做（阶段 5 后补） |
| P2 | `compaction/utils.js` 的 `serializeConversation` 把 thinking 带进去 | `preparation.messagesToSummarize` 自己序列化 | 中 | ✅ 已做（阶段 4） |
| P3 | `compaction.js` 里的摘要提示词与 `clampSummary` | `session_before_compact` 返回整包 `compaction` | 中 | ✅ 已做（阶段 4） |
| P4 | `system-prompt.js` 删两段 | `context_with_system` 改写 messages | 低 | ✅ 已做（阶段 2） |
| P5 | `agent-session.js` 的 `compactionThresholds` | 校正 `model.contextWindow`，让 pi 的阈值等于我们的线 | 中 | ✅ 阶段 4.1 |
| P6 | `agent-session.js` 的 `_admitToolResult` | `tool_result` 返回 `{content}` | 中 | ✅ 已做（阶段 1） |
| P7 | 新增 `harness-config.js` | 扩展自己读配置文件 | 低 | ✅ 已做（阶段 1） |
| Q1 | `_beforeToolCall` 里拦 | `tool_call` 返回 `{block, reason}` | 低 | ✅ 已做（阶段 3） |
| Q2 | `_compactBeforeNextAssistantResponse` | `turn_end` 直接写 compaction draft | 中 | ✅ 阶段 5 |

---

## P1 · 输出 `max_tokens`

**做法**：`before_provider_request` 拿到最终请求体，返回 `{...payload, max_tokens: x}`。

**为什么可行**：clamp 在 `streamSimple` 内、`stream()` 之前；钩子在 `stream()` 内、`buildParams` 之后。
**钩子之后没有任何再 clamp。**

**难点**：payload 是 provider 特有的。OpenAI 兼容用 `max_tokens`，responses 协议可能是
`max_completion_tokens`。要么按 provider 分支，要么只处理用得到的那一个。

**注意**：Anthropic 上把 `max_tokens` 降到 ≤ `thinking.budget_tokens` 会被 400 拒。

---

## P2 + P3 · 自定义压缩

**做法**：

```
session_before_compact(event, ctx)
  event.preparation.messagesToSummarize   ← 待摘要的消息
  自己序列化（含 thinking）
  await ctx.modelRegistry.complete(ctx.model, { systemPrompt, messages })
  返回 { compaction: { summary, firstKeptEntryId, tokensBefore, usage } }
```

**关键**：返回 `compaction` 之后 **pi 不再调模型**，摘要完全由你掌控。

**难点一：`firstKeptEntryId` 怎么定。**
早期实现靠 `keepRecentTokens` 从后往前找切点。扩展里要自己算：从 `branchEntries`
末尾往前累加 token，直到超过 `keepRecentTokens`，取那一条的 id。

**难点二：自己调模型的成本。**
这是一次额外的 LLM 调用，会计入延迟。早期实现是 pi 内部调的，看不到。

---

## P4 · 系统提示词

**做法**：`context_with_system` 返回改写后的 `messages`（**输出原样采用，含 system**）。

**注意**：`context` 钩子**不含 system**（`runner.js:1026` 过滤掉了），所以不能用它改提示词。
必须用 `context_with_system`，或者 `before_agent_start` 返回 `systemPrompt`。

**难点（已解决）**：`context_with_system` 的注释说 "handler owns the prompt **and tool
declarations**"。实测结论：工具声明在 system 消息独立的 `toolsAdded` 字段里，
把 `sections[name] = null`只删文本，工具不受影响（`pi-ai/dist/utils/text.js:13` 跳过 null 段）。
A/B 实测 `read` 仍能正常调用（`07-verification.md` §2）。

---

## P6 · 准入控制（建议从这里开始）

**做法**：`tool_result` 拿到 `content`，超预算就截断，返回 `{content: 新内容}`。

**为什么先做它**：只用这一个钩子，不碰顺序、不碰重入、不碰提前量。

**语义**（`04-inherited-facts.md` §6）：

```
room = max(minToolResultTokens, ceiling − 当前上下文 − 本批已准入)
if cost ≤ room        → 整条放行
if room < minUsefulFragmentTokens → 不返回内容，提示用更窄范围
否则                   → 截断到行边界 + 报行号 + 给续读命令
```

**难点（已解决）**：**钩子里拿不到"当前上下文用了多少 token"。**

`ctx.getContextUsage()` 给的是 pi 的估算（锚点之后的尾巴按 `chars/4` 算），
对中文低估 70%、日志低估 31%，**不能用**。解法是扩展自己从
`ctx.sessionManager.buildSessionProjection()` 取消息、用分词表重算尾巴——
`sessionManager` 是 `ReadonlySessionManager`，`buildSessionProjection` 在它的暴露列表里
（`pi-coding-agent/dist/core/session-manager.d.ts:178`）。

口径与实现见 [06-implementation.md](06-implementation.md) §3，验证见
[07-verification.md](07-verification.md) §1.2（残差 0）。

---

## Q1 · 过线拦工具

**做法**：`tool_call` 返回 `{block: true, reason}`。

**注意**：`block` 后 pi 补一条**错误形式**的结果，`reason` 就是模型看到的文字。
所以 `reason` 要写成能指导下一步的话，不是给日志看的错误信息。

---

## P5 + Q2 · 压缩时机（**唯一不能照搬的**）

### 为什么不行

1. `shouldCompact()` 直读设置，**没有钩子**。
2. `context` 钩子在压缩决策**之后**（`_compactBeforeNextAssistantResponse` 在
   `prepareRequest` 之前，`transformContext` 在 `streamAssistantResponse` 里）。
3. 在 `context` 里调 `ctx.compact()` **不会死锁，但会 `abort()` 掉当前 run**
   （`compact()` 首行就是 `await this.abort()`，且没有重入锁）。

### 实际怎么做的（阶段 5，已验证）

```
turn_end
  └─ 用分词表精确量上下文
      └─ 过线：自己找切点 + 自己生成摘要 + 直接返回 {entries:[compaction draft]}
```

两条关键事实（都是实跑出来的，见 `07-verification.md` §4.3、§5）：

1. **不要调 `ctx.compact()`**：它会 abort 当前 run，且 `turn_end` 触发两次会并发压缩；
   `BoundaryResult.entries` 本来就支持 `compaction` draft，pi 自己 `appendCompaction` 并继续。
2. **必须自己抢**：pi 的阈值用 `chars/4` 估算，对中文/日志低估 30%+，
   会和 Q1 的精确拦截错位成"工具全被拦、pi 永不压缩"。

另外加了**窗口校正**（阶段 4.1）：`model.contextWindow` 从 `models.json` 的 65,536
校正成引擎真实的 49,152，pi 的线才回到 32,768，与我们的 `line` 重合。

---

## P7 · 配置

扩展自己读 `.pi/harness.json`，规则沿用旧的：按 `provider/modelId` 键控，
支持 `*/modelId`、`provider/*`、`provider/modelId` 三级从宽到窄覆盖。
`ext/lib/harness-config.js` 可以直接改造。
