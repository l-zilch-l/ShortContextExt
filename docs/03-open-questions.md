# 03 · 未决问题

> 按优先级排。每条都写了"为什么卡"和"怎么解"，方便直接动手。

---

## #1 · 准入控制算不出"当前上下文用了多少 token" ✅ 已解决

**答案**：不需要 `context` 钩子缓存，也不必维护影子账。

`ctx.sessionManager` 是 `ReadonlySessionManager`，暴露 `buildSessionProjection()` /
`getBranch()`（`pi-coding-agent/dist/core/session-manager.d.ts:178`）。
在 `tool_result` 里直接取投影，用分词表重算"最新 usage 锚点 + 其后消息"即可；
`tool_result` 触发时这条结果**还没进投影**，正好是我们要的 before 状态。

并行批次的投影滞后用 `admittedThisBatch` 按 `toolCallId` 补（只累加投影里还没有的），
顺序执行时也不会重复计数。

**踩到的坑**：`usage.input` 是**非缓存**部分，缓存前缀在 `cacheRead`；
prompt 大小的正确口径是 `totalTokens − output`。用 `input` 会凭空少 1,666 token，
看起来像"记账偏大"。

实现见 `06-implementation.md` §3–§4；验证见 `07-verification.md` §1
（紧窗口 + 48K 三次真实请求，残差全为 0）。

---

## #2 · 不要再引入 `truncateOnlyIfSavesRatio` ✅ 已关闭

新实现用 `cost ≤ room` 的硬边界，**该字段已从 `harness-config.js` 删除**，
不再有"省得不多就整条放行"的分支。

紧窗口验证里 `admittedTokens`（6,330）小于 `room`（6,422），没有顶穿 ceiling
（`07-verification.md` §1.2）。`maxOvershootTokens` 也不再需要。

---

## #3 · `context_with_system` 要不要重建工具声明 ✅ 已解决

**答案：不用。** 工具声明在 system 消息的 `toolsAdded` 字段，`sections` 只是文本段；
渲染端跳过 `null` 段（`pi-ai/dist/utils/text.js:13`）。
把 `sections.docs` / `sections.skills` 置 `null` 后 `read` 仍可正常调用，
A/B 实测见 `07-verification.md` §2。

---

## #4 · `session_before_compact` 的 `cancel` 之后会怎样 ⚪ 暂不需要

现在的实现**不拦压**：pi 的阈值触发时我们希望它照常压，只把摘要换成自己的
（`session_before_compact` 返回 `{compaction}`，不返回 `cancel`）。

另一条想过的路（`turn_end` 里调 `ctx.compact()`）实测**会 abort 当前 run**，
还会因为 `turn_end` 触发两次而并发压缩，已排除（`07-verification.md` §4.3）。

若将来真要拦 pi 的压缩，`cancel` 之后流程去哪**仍未验证**。

## #5 · 压缩请求到底吃多少 token ✅ 已实测

实测两次摘要请求（`07-verification.md` §4.2）：

| 场景 | 摘要输入 | 摘要输出 |
|---|---|---|
| 只摘 1 条消息 | 333 | 436 |
| 摘 4 条（序列化 6,638 字符） | 2,055 | 553 |

最坏约 2.6K token，远小于 `ceiling` 之上留的 10,240。**`safetyTokens = 2048` 够用**，
不需要 `maxOvershootTokens`。

## #6 · `firstKeptEntryId` 怎么定 ✅ 已解决

不用自己算：`session_before_compact` 的 `preparation.firstKeptEntryId` 就是 pi
按 `keepRecentTokens` 算好的切点（只在条目边界上切，不会切进一条消息中间）。
直接把 `preparation` 里的值原样返回即可。

---

## #7 · `thinkingBudgetChars = 6000` 与 `thinkingBlockRatio = 0.2` 是猜的 🟡

**为什么卡**：这两个数直接决定压缩时保留多少思考。6000 字符约 3,700 token，
占压缩余量 10,240 的 36%——**偏大**，但没测过。

**背景**：思考块**不能被截断在中间**（半个思考 = 有前提没结论，比不保留更糟），
所以选择是从后往前走的，必须有一个硬上限。

**怎么解**：跑一组对比，看不同的 `thinkingBudgetChars` 对任务成功率的影响。

---

## #8 · 扩展的性能开销 ⚪ 部分实测

实测（不是估算）：

- 分词表加载 **360ms**，进程 RSS 约 180MB；
- `tests/service.log`（58,807 字符 / 20,939 token）计数 **38ms**；
- 每次 `tool_result` 的记账成本 = 遍历投影里锚点之后的消息，通常只有几条工具结果。

**没做的**：没有增量缓存，每次都重算锚点之后的尾巴。消息很多时会是 O(n)，
但目前没有证据说它是瓶颈。

## #9 · 这个路线到底有没有行为等价性 🟡 部分完成

阶段 1–4 已用真实会话验证：准入的三种动作、48K 零截断、提示词省 1,116 token、
压缩摘要落盘。**还没做**的是批量的行为对比（早期实现的 `admission-e2e` 场景集），
以及四个成功指标——那需要任务集基准，不在本目录范围。

---

## 附：一个不该忘的问题

**早期实现从头到尾没跑过任何基准。** 换成扩展路线也不改变这一点。

机制再精确，也不能回答"这套东西让任务成功率高了多少"。
但那不是这个目录的事——这个目录只负责回答"能不能用扩展实现，且行为等价"。
