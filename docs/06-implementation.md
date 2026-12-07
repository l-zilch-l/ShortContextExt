# 06 · 扩展实现（当前状态）

> 这里只回答两件事：**这个扩展现在长什么样**、**为什么这么写**。
> 每条结论怎么验证的在 [07-verification.md](07-verification.md)；每个补丁对照哪个钩子在
> [02-migration-map.md](02-migration-map.md)。**不要在这里重复 API 的源码证据**（那是 01）。

---

## 1. 文件

| 文件 | 职责 |
|---|---|
| `ext/harness.ts` | **唯一入口**。默认导出工厂；注册 5 个钩子；算 `room`；记账；调准入/压缩 |
| `ext/lib/admission.js` | 准入判定与截断。纯函数，不碰 pi / IO，可直接用 node 单测 |
| `ext/lib/accounting.js` | 上下文记账（锚点 + 分词表）与压缩切点（`findCutEntryId`） |
| `ext/lib/serialize.js` | 压缩用的对话序列化（保留 thinking）、摘要提示词、摘要截断 |
| `ext/lib/tokenizer.js` | GPT-2 系 BPE 分词（早期实现搬来，已验证与服务端一致） |
| `ext/lib/gguf.js` | 极简 GGUF 读取器：只读头与元数据，取内嵌分词表 |
| `ext/lib/harness-config.js` | 按 `provider/modelId` 键控的配置加载与阈值推导 |
| `.pi/harness.json` | **本项目自己的配置**。只有 `extensions` 那个键属于 pi |
| `.pi/settings.json` | 登记扩展（绝对路径） |
| `tests/harness.tight.json` | 紧窗口验证配置（line 8192 / ceiling 12288） |
| `tests/harness.no-trim.json` | 阶段 2 的 A/B 对照配置（不删提示词段） |
| `tests/harness.force-compact.json` | 阶段 4/5 的强制压缩配置（低线 + 关 Q1） |
| `tests/harness.8k.json` | 8K 策略窗口 + 只留 bash + 输出余量 1024 |
| `tests/en-60kb.txt` | 英文 80KB 素材（`gen-en-fixture.mjs` 生成），用来让 pi 的估算靠近真值 |
| `tests/unit-admission.mjs` | 准入 + 记账 + 切点的单测（不要模型，秒级） |
| `tests/unit-serialize.mjs` | 序列化与摘要提示词的单测 |
| `tests/unit-gguf.mjs` | GGUF 读取与三种报错的单测（合成迷你 GGUF） |
| `tests/verify-gguf-tokenizer.mjs` | 真实 GGUF 与导出目录的等价性校验（不跑模型） |
| `tests/phase*.log` | 各阶段 e2e 原始输出（唯一证据来源，别只信文档） |

**文件职责的边界**：`harness.ts` 里不许出现截断算法，`admission.js` 里不许出现
pi 的钩子类型。否则单测要么跑不了、要么得 mock 半个 pi。

---

## 2. 钩子与阶段状态

| 阶段 | 做的事 | 钩子 | 状态 |
|---|---|---|---|
| 1 | 准入控制（截断工具结果） | `tool_result` | ✅ 已完成并验证 |
| 2 | 精简系统提示词 | `context_with_system` | ✅ 已完成并验证 |
| 3 | 过线拦工具 | `tool_call` | ✅ 已完成并验证 |
| 4 | 自定义压缩（保留 thinking） | `session_before_compact` | ✅ 已完成并验证 |
| 5 | 压缩时机（抢先压） | `turn_end` 写 compaction draft | ✅ 已完成并验证 |
| — | 工具声明裁剪（`toolAllowlist`） | `context_with_system` | ✅ 已完成并验证 |
| — | 输出预算夹紧（P1） | `before_provider_request` | ✅ 已完成并验证 |

工具裁剪与输出夹紧是阶段 5 之后补的能力，证据见 `07-verification.md` §8。

---

## 3. 记账口径（**全项目最容易踩的坑**）

```
当前上下文 = 最近一条可用 assistant 的 usage.totalTokens
           + Σ(它之后每条消息的分词数)
           + 4 × 工具结果条数
```

- 锚点必须**可用**：`stopReason` 不是 `aborted`/`error`，且 `totalTokens > 0`。
- 锚点必须**没有作废**：它之后如果出现 `compaction` 或 `context_edit` 条目，退回全量分词估算。
- 只有工具结果需要额外 +4（早期实现 19 轮样本残差恒为 4，方差为零）；其他消息 +4 是保守估计。

### ⚠️ `usage.input` 不是 prompt 大小

pi 的 `usage.input` 是**非缓存**部分，缓存命中的前缀记在 `usage.cacheRead`。

```
这次请求的 prompt = usage.totalTokens − usage.output
```

实测教训：把它当 `input` 会凭空少一截（紧窗口那次少了 1,666），
于是误判成"记账偏大"。**验证记账一律用 `totalTokens − output` 这个口径。**

**没有锚点时**（会话首条请求，或锚点之后出现过 compaction / context_edit → 锚点作废），
退化为逐条数消息，并**补上 `sections` 与 `toolsAdded` 的开销**——`countMessageTokens`
只数 content，这两块它看不到，而 4 个工具时约 1,000 token。不补的话 `room` 会偏大。

### 分词表从哪来（目录 / GGUF）

`tokenizer` 可以指向四种来源，计数行为完全一致：

| 来源 | 必需内容 | 说明 |
|---|---|---|
| 导出目录 | `vocab.json` + `merges.txt`（可选 `tokenizer.json`） | 老路径；`tokenizer.json` 用来校验规模与 `pre` |
| HF 原始目录 | 只有 `tokenizer.json` 也行 | **优先读它的 `pre_tokenizer`**（正则的源头）；词表/合并规则从 `model.vocab` / `model.merges` 取 |
| `.gguf` 文件 | 内嵌 `tokenizer.ggml.model/tokens/merges/pre` | **只读元数据段，不碰张量**；10GB 权重也只读前几 MB |
| `http://ip:port/tokenize` | llama.cpp 的 `/props` + `/tokenize` | 启动时解析一次：`/props` 的 `model_path` → 本机 GGUF；再拿 `/tokenize` 抽样自检 |

**目录里有 `tokenizer.json` 时，它优先于 `pre` 名字**：`pre_tokenizer` 是 llama.cpp
那些正则的源头（llama.cpp 新增类型的提交里就附了 "original regex from tokenizer.json"）。
解释不了的结构（`behavior=Merged/Removed`、`Punctuation`、未知类型）才退回名字表。
`model.ignore_merges` 直接采信——这比按名字猜更准。

**端口写法的规范形式就是 llama.cpp 的端点名** `http://ip:port/tokenize`
（也接受 `/tokenizer` 或不带）——后缀只作标记，免得和 WebUI 地址混淆；
真正请求的是同源的 `/props` 与 `/tokenize`。

**不认识的 `pre` 不用再手写正则。** 规则表已经覆盖 llama.cpp 的全部 `pre_type`；
表里没有的名字才走自动识别：把 `PRE_RULES` 里的规则逐个拿去和 `/tokenize` 对账，
**逐项全等**才采用（只试已知规则，不按名字猜）；多条等价时按声明名的公共前缀决胜
（`qwen36` → `qwen35`），并在日志里列出等价集合。识别结果按来源记在内存里，只影响
那一个模型文件。**没有服务器时仍然抛错**——猜错比不支持更危险。

**端口写法不在运行期数 token。** 热路径（准入截断）一次要做十几次二分，每次都是一整段
文本；走 HTTP 会让每个工具结果多几秒，且引擎一抖动准入就失效。所以 HTTP 只用两次：
定位模型文件、核对本地表；之后计数全在本机。

- 预切分规则在 `ext/lib/pre-rules.js`：按 llama.cpp 的 `pre_type` **全量转录**
  （19 个家族、30 多个别名，含 `ignore_merges` 与多正则语义），来源与验证见
  `07-verification.md` §11.7。表里没有的 `pre` 才走自动识别（`/tokenize` 对账）；
  没有服务器就抛错——猜错会让计数系统性偏移。
- **明确不支持** SentencePiece（`tokenizer.ggml.model = "llama"`）——还原规则不同，
  宁可不支持，也不猜。
- 失败一律是响的：没有分词表的 GGUF（如 mmproj）、非 `gpt2`、未知 `pre`，加载时直接抛。
- 同一模型族的两种来源实测等价：合并规则都是 424,413 条，五组语料计数逐项相等
  （`07-verification.md` §9）。

---

## 4. 准入控制

```
room = max(minToolResultTokens, ceiling − used − 本批还没落地的已准入)
used = 锚点 + 分隔（即 §3 的记账结果）

cost ≤ room                      → 整条放行
room < minUsefulFragmentTokens   → 不返回内容，提示换更窄范围
否则                             → 截断到行边界 + 报行号 + 给续读命令
```

**没有比例阈值。** 硬边界就是硬边界：`truncateOnlyIfSavesRatio` 已从配置里删除，
那东西在早期实现造成过 ceiling 越界（`docs/04-inherited-facts.md` §7）。

**`avail` 与 `room` 不是一个数**（日志里两个都打）：

```
avail = max(0, ceiling − used)                      真实剩余
room  = max(minToolResultTokens, avail)             "小结果例外"
```

剩下的空间不足 1,024 时，仍允许一条 ≤1,024 的结果整条通过——代价是 `ceiling`
**最多越界 1,024**，日志里标 `(小结果例外)`。这是明确的取舍（碎片对模型没有判断价值），
不是漏算；超过 1,024 的部分照常截断/丢弃。

三个不许改的细节：

1. 截断点**回退到最后一个完整行**，否则报的行号是假的；
2. 续读命令里的 `limit` 必须对省略区间做 **token 二分**，不能按平均行长估；
3. 提示语**报行号与行区间，不报 token 数**——模型看不到 token。

### 并行批次

一个 assistant 消息里发多个工具调用时，投影要等 `message_end` 才更新；
而顺序执行时又会在两条结果之间就更新。两种时序都要对，所以：

- 用 `admittedThisBatch: Map<toolCallId, tokens>` 记本批每条结果的准入量；
- 每次只累加**投影里还没有对应 toolResult 消息**的那些；
- 新批次的判据是"发出这条调用的 assistant 消息变了"。

---

**`ceiling` 的边界**：它保证的是"每条工具结果进来时 `used + 结果 ≤ ceiling`"，
**不保证**模型自己的回答也不越线——回答会把上下文推到 ceiling 之上（8K 实测 5,046 → 5,347）。
真正兜住总窗口的是 `before_provider_request` 的输出夹紧（§10）：
`prompt + max_tokens ≤ window − safetyTokens`。

---

## 5. 系统提示词精简（阶段 2）

pi 把系统提示词拆成**命名段**（`sections`）挂在请求前的 system 消息上，
工具声明放在独立的 `toolsAdded` 字段。所以：

```ts
messages[0].sections[name] = null;   // 只删文本，工具声明原样保留
```

渲染端 `getSystemMessageText` 明确跳过 `null` 段（`pi-ai/dist/utils/text.js:13`），
这是"删两段提示词"能只动文本的根据。

默认删 `docs` 与 `skills`：前者只在问 pi 自身时有用，后者把已装 skill 全列一遍。
可删的段名在 `dropSystemSections` 里配，配成 `[]` 就是关闭。

**代价（要记住）**：删掉 skills 段后模型不会知道有哪些 skill 可用。这是"极简 harness"
（`00-goal.md` 约束②）换来的，不是中立的优化。

### 5.1 顺便裁掉工具声明（`toolAllowlist`）

同一段逻辑里还过滤 `toolsAdded`：

```ts
message.toolsAdded = message.toolsAdded.filter((t) => allow.includes(t.name));
```

- 工具声明是 **schema**，每个几百 token：4 个默认工具 → 只留 `bash`，
  实测首请求 **1,182 → 495**（省 687）。
- 和 CLI 的 `--tools` 不冲突：`--tools` 是启动时白名单；`toolAllowlist` 是按
  `provider/modelId` 配的**运行期**裁剪，适合 TUI 里没法带参数、或想按窗口大小切换的场景。
- 只改声明本身：供应商收到的 `tools` 少了，模型看不到就调不到，token 是真省掉。

## 6. 过线拦工具（阶段 3 / Q1）

> 约定：**给模型看的文案一律英文**（截断标记、续读命令、drop 提示、拦截语、回收提示、
> 摘要提示词）；日志、注释、文档保持中文。英文对多数模型更稳，也避免中英混排。
> 渲染结果见 `tests/english-prompts.log`。

上下文过了 `line` 之后，`tool_call` 直接返回 `{block: true, reason}`。

- `reason` 会被 pi 当作**错误形式的工具结果**塞给模型，所以写的是"下一步怎么做"，
  不是给人看的日志。
- 实测模型被拒后会改参数重试（`offset/limit`），说明提示语可行动。
- **被拦下的调用不走 `tool_result`**（pi 自己补结果），记账探针要在这里把那条结果算进去，
  否则残差会一路累计（这是踩过的坑）。

**前提**：拦截与压缩要同一个节奏才有意义。pi 自己的线按 `model.contextWindow − 16,384`
算，而且用 `chars/4` 估算；本扩展的 `line` 用分词表精确计数。中文/日志上两者会错位
（实测 pi 估 13,295，真值 18,746）。所以这里**不依赖 pi 的阈值**：`turn_end` 过线就自己
写压缩条目（§8），`compactWhenOverLine` 默认开——"拦下"之后紧接着一定有一次压缩，
不会变成永久拦下。没有切点时例外，见 §6.1。

### 6.1 单轮死角：没有切点时改为"放行 + 回收"（②）

没有合法切点（单轮会话，整段都在 `keepRecentTokens` 内）时，拦截也压不动——
压缩永远不会发生，任务会卡死。现在的处理：

1. `blockOverLine` 发现 `findCutEntryId` 为 null 时**不拦**，只记
   `tool_call pass 无切点`；准入照常按 `room` 截断。
2. `admit` 里，如果"过线 + 无切点 + 这条结果会把上下文推过 ceiling"，
   就**回收这条结果**（换成一条提示），要求下一轮用更窄的范围重取。
   已经 `drop` 的结果不再回收（省不了空间，只会把提示换大）。
3. 连续回收 2 次后，`blockOverLine` 恢复拦截，给"直接作答"的收尾出口，
   避免模型反复用宽调用打转。

实测见 `tests/tight-llamacpp-reclaim*.log`（line 4,096 / ceiling 5,120、
`tests/harness.tight-llamacpp.json`）。

## 7. 自定义压缩（阶段 4 / P2+P3）

```
session_before_compact
  ├─ preparation.firstKeptEntryId / messagesToSummarize / turnPrefixMessages / tokensBefore
  ├─ serialize.js  自己序列化（含 thinking，见 §7.2）
  ├─ ctx.modelRegistry.complete(model, {systemPrompt, messages}, {signal})
  └─ return { compaction: { summary, firstKeptEntryId, tokensBefore, usage } }
       → pi 不再调模型（01-extension-api.md §6.2）
```

- **`firstKeptEntryId` 直接用 `preparation` 里的值**：那是 pi 按 `keepRecentTokens`
  算好的切点，比自己重算更不容易切错（`03-open-questions.md` #6 因此关闭）。
- **必须同时序列化 `turnPrefixMessages`**：切点落在半轮里时，pi 把该轮前半段放这里；
  只取 `messagesToSummarize` 会在单批次场景得到 0 条（实测踩过）。
- **失败就返回 undefined**，让 pi 走它自己的压缩兜底。宁可摘要普通，也不要没有摘要。

### 7.1 `window` 的语义：引擎能力 ≠ 策略

`window` 表示**引擎真实能吃多少**，默认取 `model.contextWindow`；
压缩线是**策略**，用 `reserveTokens` 表达：`line = window − reserveTokens`。

两条都是实测踩出来的：

1. **不要用 `window` 压线。** 把它调到 16,384 时，pi 会拿它去夹输出的 `max_tokens`，
   预算被压到 1——实测 `stop=length`、`output=1`、整轮没有正文。
   窄窗口验证要配 `reserveTokens`（例：`49,152 − 40,960 = 8,192`）。
2. **扩展只往一个方向改 pi 的窗口**：`config.window > model.contextWindow` 时上调并
   warn（声明偏小会让 pi 过早压缩）；`config.window < model.contextWindow` 只记 debug，
   pi 保持引擎真实值，收窄只影响本扩展的 `line` / `ceiling`。

**历史**：`models.json` 曾把 `example-provider` / `example-provider-rs` 写成 65,536（> 引擎 49,152），
pi 的线因此落在 49,152，永远压不到。2026-12-01 已在源头改成 49,152
（备份 `models.json.bak-20261201-0815`，`ds-64k` 未动）。

### 7.2 保留思考的规则（`lib/serialize.js`）

- 只取**正常结束**的轮次里的思考；`length`/`error`/`aborted` 的轮次是半句，会把摘要带偏。
- 从后往前取最近的 `thinkingBlockRatio`（默认 0.2），最近的思考**一定整块保留**。
- 总字符超过 `thinkingBudgetChars`（默认 6000）就停，**绝不切半块**。
- 工具结果进摘要前截到 2,000 字符——摘要不需要全文，压缩请求自己不能爆窗口。

## 8. 压缩时机（阶段 5 / Q2+P5）

**问题**：pi 的阈值用 `chars/4` 估算，Q1 用分词表精确计数。中文/日志上两者会错位——
pi 以为"还没到线"，Q1 却已经把工具全拦了，结果是任务卡死、压缩永远不触发。

**做法**：`turn_end` 里自己判断，直接**返回 compaction draft**（不调 `ctx.compact()`）：

```
turn_end
  ├─ 精确量上下文；没过 line 就返回（并重置"本轮已压"标记）
  ├─ 刚压过且上下文没长（≤ +512 token）就跳过（防止压不动还反复压）
  ├─ findCutEntryId：从末尾攒 keepRecentTokens，切在 user / assistant 上
  ├─ summarizeMessages：与阶段 4 共用同一套序列化与摘要提示词
  └─ return { entries: [{ type: "compaction", summary, firstKeptEntryId, usage }] }
       → pi 自己 appendCompaction，然后继续下一轮（不 abort）
```

**为什么不调 `ctx.compact()`**：它会先 `abort()` 当前 run；而且 `turn_end` 触发两次，
两次 `compact()` 并发，一次被 abort、一次报错（`07-verification.md` §4.3 有原始输出）。

**顺序"先压后丢"**：Q1 在 `tool_call` 拦、压缩在 `turn_end` 写，压缩发生在下一轮请求之前，
所以不存在"先丢后压"的可能——这正是早期实现踩了两次的那个坑（`04-inherited-facts.md` §8）。

## 9. 配置（`.pi/harness.json`）

**约定：与 `models.json` 一一对应。** 每个 `provider/modelId` 写一条，显式给出
`window` / `reserveTokens` / `toleranceTokens` / `safetyTokens` / `tokenizer`。
这样 `ceiling` 是**逐模型**调的：窗口小的预设把 `toleranceTokens` 收小
（4K 用 512、8K 用 1024、12K 1536、16K 2048、≥32K 4096），压缩余量
`reserve − tolerance − safety` 才留得下来。没写显式条目的模型会打一条告警
（`warnIfUnconfigured`），落到 defaults + 内置默认。

合并规则仍是"从宽到窄"：`defaults` → `*&#47;id` → `provider/*` → `provider/id`；
一一对应只要求每个模型都有最窄的那条。`tests/unit-config.mjs` 会检查这件事
（18 个模型 × 4 项）。

| 字段 | 默认 | 含义 |
|---|---|---|
| `window` | 模型声明 | **引擎能力**；null = 用 `model.contextWindow`。不要用它压线（会连带压小输出预算） |
| `reserveTokens` | null | **策略**：`line = window − reserveTokens`。扩展读不到 pi settings，**必须配** |
| `toleranceTokens` | 4096 | `ceiling = line + tolerance` |
| `safetyTokens` | 2048 | 输出夹紧的余量：`max_tokens ≤ window − prompt − safety` |
| `minToolResultTokens` | 1024 | 单条结果的保底下限（同时保证小结果永远不被截断） |
| `minUsefulFragmentTokens` | 2048 | 剩下不到这么多就宁可不给内容 |
| `dropSystemSections` | `["docs","skills"]` | 要删掉的系统提示词段名；`[]` 表示关闭 |
| `blockToolsOverLine` | true | 过线时是否拦下工具调用（Q1） |
| `toolAllowlist` | null | 只保留这些工具声明（`["bash"]` = 极简；省 schema token，4→1 实测省 848） |
| `compactWhenOverLine` | true | 过线时是否在 `turn_end` 写压缩条目（阶段 5） |
| `keepRecentTokens` | 20000 | 抢先压缩时保留多少近期上下文 |
| `tokenizer` | null | 分词表来源：**导出目录 / HF 原始目录（可只含 `tokenizer.json`）/ `.gguf` / `http://ip:port/tokenize`**；未知 `pre` 会按 `/tokenize` 自动识别；null / `"approx"` = **没有分词表 → 扩展整体退回 pi 原生**（见 §9.1） |

**示例：8K 极简**（`tests/harness.8k.json` 是完整版）

```json
{
  "defaults": { "toleranceTokens": 1024, "safetyTokens": 1024, "toolAllowlist": ["bash"] },
  "models": { "*/example-model": { "window": 8192, "reserveTokens": 4096 } }
}
```

`window 8192` 是本扩展的策略上限（引擎真实值仍是 49,152）：`line = 4096`、
`ceiling = 5120`、输出最多 `8192 − prompt − 1024`。
| `customCompaction` | true | 是否自己生成压缩摘要（关掉交回 pi 默认压缩） |
| `summaryMaxChars` | 4000 | 摘要字符上限（按行截断） |
| `thinkingBlockRatio` | 0.2 | 压缩时取最近多大比例的思考块 |
| `thinkingBudgetChars` | 6000 | 思考总字符上限（整块丢，不切半块） |
| `debug` | false | 把判定细节写进日志文件（`DEBUG` 级）；**不写 stdout** |
| `logFile` | null | 日志路径；null = `<pi agent 目录>/logs/harness.log`。扩展加载时读 `defaults` 里的值 |

> 日志实现见 `ext/lib/log.js`：**一律写文件，不碰 stdout/stderr**——pi 的交互 TUI
> 会被扩展打印的行盖住。配合 `logFile` / `PI_HARNESS_LOG` 换路径，超过 2 MiB 滚动成 `.log.1`。

键控规则沿用 models.json：`*/modelId` → `provider/*` → `provider/modelId`，从宽到窄叠加。

### 9.1 没有分词表 = 原生状态（③）

本地模型一定有表（GGUF / `tokenizer.json`）；云端供应商（opencode 这类）通常拿不到表。
约定是：**没有表就整体退回 pi 原生**——不做系统提示裁剪、不做工具裁剪，
准入/拦截/压缩/输出夹紧各自的 `!tokenizer` 分支也全部关闭，首次命中告警一次
（`warnNoTokenizer`）。

**配了却装不上**（路径不存在、SentencePiece、自检炸了）走 `warnTokenizerUnusable`：
记一条 `ERROR` + 界面提示一次，然后同样退回原生。不往上抛，是因为抛出去会让
`context_with_system` / `before_provider_request` / `turn_end` 每个钩子各失败一次，
同一个 stack 把日志刷满，而行为跟"没有表"完全一样。

宁可不治理，也不要基于错误计数治理：`chars/4` 对中文/日志低估 30%~70%，
低估的方向是"过线才发现"，8K 窗口下可能直接顶到 window。

要治理云端模型，只有一条路：**把它的 `tokenizer.json` 放到本地目录**（HF 格式即可，
可以只含 `tokenizer.json`），配 `"tokenizer": "D:/.../模型目录"`。
DeepSeek 是开源的，分词表可以直接取。

---

## 10. 输出预算（P1）

**pi 的公式**（`pi-ai/dist/api/simple-options.js`，只作背景）：

```
margin = max(4096, ceil(15% × estimateContextTokens))
room   = window − estimate − margin
max_tokens = min(请求值, max(1, room))
```

`estimateContextTokens` 是 `chars/4`（**0.25**），对中文/日志低估约 30%——到 ceiling 时
它允许的 `prompt + max_tokens` 会超过 window。

**我们的公式**（`before_provider_request`，没有比例、也不用 pi 的估算）：

```
prompt = countPayloadTokens(payload)     // 真分词表：消息内容 + 工具 schema
next   = min(asked, window − prompt − safetyTokens)
```

`countPayloadTokens` 里**没有任何 `chars/4` 或比例因子**，唯一的常量是每条消息
8 token 的模板开销。差距有多大：

| 素材 | 精确计数 | `chars/4` | 偏差 |
|---|---|---|---|
| 中文 185 字符 | 160 | 47 | **−71%** |
| 英文 240 字符 | 52 | 60 | +15% |
| JSON 77 字符 | 49 | 20 | −59% |

所以"用 `chars/4` 估"在这类内容上根本不能用；本项目一律走真分词表
（`ext/lib/tokenizer.js`）。为了不让人误会还有估算退路，那个从未被引用的
`FALLBACK_CHARS_PER_TOKEN = 4` 常量和三个比例型死配置（`outputSafetyRatio` /
`minOutputWithRatioMargin` / `maxOverrunDrops`）已经删掉。

实测（同一请求，我们的估算 vs 服务端 `usage.prompt`）：

| 场景 | 估算 | 实际 | 动作 |
|---|---|---|---|
| 8K 首请求 | 493 | 495 | 16,384 → 6,675 |
| 8K 第三请求 | 5,413 | 5,365 | 16,384 → 1,755 |
| 48K 默认 | 18,771 | 18,746 | 不动（no-op） |

**真小窗口的硬限制**：8K 引擎上 pi 的 4,096 固定边距会吃掉半个窗口，输出只剩几百 token。
这是 pi 硬编码的常量，扩展改不了；扩展能做的是把输入压得更低（`line` / `ceiling`），
再在 `max_tokens` 上兜一层。

## 11. 边界

- **不改 pi 源码**，不碰 pi 安装目录。
- 扩展只能 import 白名单模块（`typebox`、`@earendil-works/*`）和自己的相对路径文件。
- 本项目的配置只放 `.pi/harness.json`；`.pi/settings.json` 里只写 `extensions`。
