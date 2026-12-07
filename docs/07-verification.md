# 07 · 验证记录

> 只记「跑了什么、看到什么、结论是什么」。原始日志与测试配置不随公开仓库发布（保留在维护者本地），这里保留数字与复现命令。
> 复现命令一律用 `-p -a --no-session`（理由见 `05-env-setup.md` §5、§7）。
> 设计取舍在 `06-implementation.md`，这里不重复。

---

## 0. 环境指纹

| 项 | 值 |
|---|---|
| pi | 1.6.1，`dist/cli.js`（**不是** `dist/bundle/cli.js`） |
| node | v24.18.0 / Windows |
| 模型 | `example-provider/example-model` @ `http://127.0.0.1:8080/v1` |
| 窗口 | 49,152（`/v1/models` 的 `n_ctx`） |
| 分词表 | `D:/models/example-tokenizer` |

**prefill 实测 4.03 ms/token（247.9 tok/s）**，2,020 token 的请求 `prompt_ms=8147`。

> 教训：早先一次 22 token 的请求报 `prompt_per_token_ms=96.9`，那是把 ~2 s 固定开销
> 除进了 22 个 token 里。**用小样本测单价会得到一个荒谬的数**，校准必须用 ≥2,000 token。

---

## 1. 阶段 1 · P6 准入控制

### 1.1 单测（无模型，秒级）

```
node tests/unit-admission.mjs
→ 24 passed, 0 failed
```

锁住的性质：

- `truncateToTokens` / `fitLinesToBudget` 都不超预算，且 `truncateToTokens` 结果一定是前缀；
- 三种准入动作（pass / drop / truncate）各自成立；
- 截断后 `admittedTokens ≤ room`（**ceiling 不被顶穿的唯一保证**）；
- 提示语里有行号区间和 `read(offset=…)`，且**不含 token 字样**；
- `limit=203` —— 与早期实现 50KB 日志实测的 203 行一致；
- 记账：锚点 = `usage.totalTokens`，尾巴 = 工具结果分词 + 4，压缩后旧锚点作废。

### 1.2 紧窗口：line 8,192 / ceiling 12,288

配置 `tests/harness.tight.json`，单次进程指过去（不改环境变量）：

```powershell
$env:PI_HARNESS_CONFIG = '<repo>\tests\harness.tight.json'
node $cli -p -a --no-session --provider example-provider --model example-model --tools read $prompt
```

一次会话里三个 `read`，三种动作全部触发（`tests/phase1-tight-3read.log`）：

| # | 工具结果 | cost | room | 动作 | 准入量 |
|---|---|---|---|---|---|
| 1 | `docs/01-extension-api.md` | 4,086 | 10,508 | **pass** | 4,086 |
| 2 | `tests/service.log`（工具自身截到 50KB） | 18,268 | 6,422 | **truncate** | 6,330 |
| 3 | 内部工作文档（未随仓库发布） | 2,596 | **1,024**（< 2,048 下限） | **drop** | 94（提示语本身） |

两次对账，**残差都是 0**：

```
usage prompt=12196 predict=12196 residual=0
usage prompt=12345 predict=12345 residual=0
```

### 1.3 48K：line 32,768 / ceiling 36,864

不设 `PI_HARNESS_CONFIG`，用正式配置（`tests/phase1-48k.log`）：

```
admit pass tool=read cost=18268 room=35251 line=32768 ceiling=36864
usage prompt=19881 predict=19881 residual=0
```

**结论：同一份 50KB 日志，48K 配置下零截断；紧窗口下截断+丢弃各发生一次。**

### 1.4 结论

- 三个动作（放行 / 截断 / 丢弃）都在真实会话里触发，不是靠单测推断的；
- 记账在三次真实请求上残差为 0（早期实现的闭合公式在新架构上复现）；
- 截断后的 `admittedTokens` 都在 `room` 以内，没有一次顶穿 ceiling。

**尚未覆盖**：非 `read` 工具（`bash`/`powershell`）的提示语形态只过了单测；
多块 content（图片 + 文本）只有单测。

---

## 2. 阶段 2 · P4 系统提示词精简

同一个 prompt 跑两次，只差 `dropSystemSections`（A/B 对照）：

```powershell
# A 对照：tests/harness.no-trim.json（dropSystemSections: []）
# B 精简：.pi/harness.json（默认删 docs、skills）
node $cli -p -a --no-session --provider example-provider --model example-model --tools read $prompt
```

| 请求 | A 对照 `usage prompt` | B 精简 `usage prompt` | 省 |
|---|---|---|---|
| 第 1 次（system + user） | 1,501 | **383** | **1,118** |
| 第 2 次（+ assistant + tool result） | 2,393 | **1,274** | **1,119** |

段自身的分词数（扩展直接打出来的）：`docs = 403`、`skills = 713`，合计 **1,116**。

- 两次 A/B 的差值（1,118 / 1,119）与段大小（1,116）在取整误差内一致；
- B 组 `read` 工具仍被调用且返回成功 → **工具声明没有被误删**；
- 两组第 2 次请求残差都是 0。

原始输出：`tests/phase2-control.log`、`tests/phase2-trim.log`。

**代价**：模型不再知道装了哪些 skill（这是删 `skills` 段的直接后果）。

---

## 3. 阶段 3 · Q1 过线拦工具

紧窗口配置（line 8,192 / ceiling 12,288），先读两个文件把上下文推过线，
再让它读第三个（`tests/phase3-block.log`）：

| 事件 | 数值 |
|---|---|
| 第 2 次请求后上下文 | 12,353（> line 8,192） |
| 第 3 次 `read`（内部工作文档，未随仓库发布） | **block**，`used=12353 line=8192` |
| 模型反应 | 没有原样重试，直接回 `DONE` |

对账（三次请求，含拦截之后）：

```
usage prompt=12197 predict=12197 residual=0
usage prompt=12469 predict=12469 residual=0
```

**踩到的坑**：被拦下的调用**不走 `tool_result`**（pi 自己补一条错误形式的结果），
所以对账探针必须把 `reason` 的分词数也算进去，否则残差会一路累计
（未修时第二次残差 242、第三次 1,341）。

**注意**：这次只证明"拦得住、提示语可行动"。拦截与压缩的联动在阶段 4/5。

---

## 4. 阶段 4 · P2/P3 自定义压缩

### 4.1 先决条件：窗口校正

实测 `ctx.model.contextWindow = 65,536`（`models.json` 里 `example-provider` / `example-provider-rs` 的声明），
而引擎 `/v1/models` 的 `n_ctx = 49,152`。pi 的线因此是 `65,536 − 16,384 = 49,152`，
**比真实窗口还大**，所以真实上下文到 36,781 时 pi 仍认为没到线。

**已在源头修正（2026-12-01）**：`models.json` 的 `example-provider` / `example-provider-rs` 改为 **49,152**
（`ds-64k` 的 65,536 未动；备份 `models.json.bak-20261201-0815`）。
修正后 pi 直接报 `window=49152 line=32768`，「window 校正」日志不再出现
（`tests/regression-models-json.log`）。

扩展仍保留运行时兜底：两侧不一致时校正并打日志，避免下次配置被改坏时静默失效。

### 4.2 真实压缩（`tests/phase4-auto-compact.log`）

三次 `read tests/en-60kb.txt`（第三次被准入截断），上下文到 36,781、pi 估 39,051：

| # | 触发 | `messages` | 序列化字符 | 摘要字符 | 摘要请求 usage |
|---|---|---|---|---|---|
| 1 | `threshold`（split） | 1 | 200 | 459 | prompt 333 / output 436 |
| 2 | `threshold` | 4 | 6,638 | 784 | prompt 2,055 / output 553 |

- 两次都打出 `session_compact：压缩条目已落盘`；
- 两次摘要都由扩展生成（`ctx.modelRegistry.complete`），pi 没有调自己的模型；
- 运行继续到 `DONE`，`exit=0`——没有 abort、没有重入。

第 1 次的 `messages=1` 是切点策略的结果：单批次三次 read 都在一轮里，
pi 的 `keepRecentTokens` 把切点顶到该轮开头，只剩用户消息可摘。不是摘要器的问题。

### 4.3 已排除的路线：`turn_end` 里 `ctx.compact()`

同一场景下实测（`tests/phase4-force-compact.log`）：

- `ctx.compact()` **会 abort 当前 run**（`usage prompt=0 stop=aborted`，随后 `This operation was aborted`）；
- `turn_end` 触发两次 → 两次 `compact()` 并发 → 一次被 abort、一次完成，最后报
  `Cannot read properties of undefined (reading 'signal')`，`exit=1`；
- 上下文小于 `keepRecentTokens` 时直接失败：`Nothing to compact (session too small)`。

**结论：不走这条路。** 用 4.1 的窗口校正让 pi 自己的阈值检查压，机制干净得多。

---

## 5. 阶段 5 · 压缩时机（抢先压）

用 `--session-id` 跑两次造出真正的多轮会话（`tests/phase5-run1.log`、`phase5-run2.log`），
线路压到 `line = 24,576` 以便在两次 read 内越线：

| 轮 | 事件 | 数值 |
|---|---|---|
| 1 | 两次 `read` | 上下文 21,864，未过线 |
| 2 | 一次 `read`（准入截断到 6,602） | 上下文 **28,598** > `line` 24,576 |
| 2 | `boundary compaction` | `cut=98b1b987`，摘 6 条，摘要 1,146 字符，耗时 55.9s |
| 2 | 下一次请求 | prompt **7,670**（从 28,598 降下来，**降了 73%**） |
| 2 | 结果 | 继续到 `DONE`，`exit=0`，**没有 abort** |

对比 §4.3 的 `ctx.compact()` 路线：同样过线，那条会 abort 当前 run 并以 `exit=1` 收场。

**结论**：

- `turn_end` 返回 compaction draft 是干净的抢先压缩方式，pi 自己 `appendCompaction` 并继续；
- 用精确计数决定"何时压"、用自己的切点决定"压到哪"，两个自由度都在扩展手里；
- 切点函数有单测（30/30，含"刚压完不重复压""全部在 keepRecent 内不压"）。

---

## 6. 回归（默认配置，2026-12-01）

```
node tests/unit-admission.mjs   → 30 passed, 0 failed
node tests/unit-serialize.mjs   → 19 passed, 0 failed
```

48K 正式配置（`tests/regression-48k.log`）：

| 检查项 | 结果 |
|---|---|
| 窗口校正 | 65,536 → 49,152 |
| `line` / `ceiling` | 32,768 / 36,864 |
| 50KB 日志准入 | `pass`（cost 18,268 ≤ room 36,386） |
| 记账残差 | **0** |
| 压缩 | 未触发（pi 估 13,295 < 32,768） |
| 结束 | `DONE` |

顺带印证了记账口径：同一条请求，**pi 估 13,295，真实 18,746**——日志类内容低估约 29%，
这正是"不能拿 `getContextUsage()` 当准入依据"的直接证据。

---

## 7. 工具集收窄：只给 bash 能不能工作

`--tools bash` 跑三次（`tests/bash-only.log`、`tests/bash-only-truncate.log`）：

| 场景 | 结果 |
|---|---|
| 读 + 写文件 | `head -n 2 README.md`、`printf 'OK' > .tmp/bash-only.txt`；19s，产物正确，残差 0 |
| 长结果截断 | `cat service.log`（**18,231**）→ `truncate admitted=11,794`，模型照常收尾 |
| 过线拦工具 | `wc -l` 两次被拦后停止重试，用已有信息作答 |

**结论：能工作**，但有一个前提——提示语不能假设 `read` 存在。已修：

- `buildDropNotice` / 拦截 reason 改为按 `toolName` 选提示（`narrowerRetryHint`）：
  `read` → `offset/limit`；`bash` → `head -n 50 / sed -n '1,50p' / grep -n`；其他 → 通用。
- 单测覆盖三种分支（37/37）。

**这次顺带查出的两个真问题**（都已修）：

1. `window` 被当成策略用：调到 16,384 后 pi 用夹输出 `max_tokens`，实测
   `stop=length`、`output=1`、整轮没有正文。窗口是引擎能力，策略要用 `reserveTokens`。
2. `compactWhenOverLine` 代码默认 `false`，文档写 `true`；照代码走会出现
   "Q1 全拦 + pi 不压"的死锁。已改为默认 `true`。

**没覆盖的**：`edit` / `write` 缺失后，用 bash 做精确编辑的可靠性（引号、CRLF、行号），
以及 Windows 上 bash 的语义差异——这组实验只证明了"能读写、能收尾"。

---

## 8. 8K 策略窗口 + 工具裁剪 + 输出夹紧

配置 `tests/harness.8k.json`：`window 8192`（策略上限）、`reserveTokens 4096`（line 4096）、
`toleranceTokens 1024`（ceiling 5120）、`safetyTokens 1024`、`toolAllowlist ["bash"]`。
日志：`tests/8k-tools-clamp.log`。

| 检查项 | 结果 |
|---|---|
| 工具裁剪 | `去掉 read,edit,write`；首请求 prompt **495**（4 工具时 1,182，省 **687**） |
| 输出夹紧 | `asked=16384 → 6675 / 2103 / 1670`，随上下文增长自动收缩 |
| 夹紧准确度 | 估 493 vs 实际 495；5,413 vs 5,365；48K 下 18,771 vs 18,746（+0.13%） |
| 截断 | `cat service.log` 18,227 → 放行 **4,501**（ceiling 5,120） |
| 结果 | 第一次引擎崩了（CUDA error 700，引擎侧），10s 后重试：`DONE`、`exit=0` |

**两条必须说清的口径**：

1. **`ceiling` 只约束工具结果。** 模型自己的回答会把上下文推过 ceiling
   （实测 5,046 → 5,347），但不会超过 window——输出预算被夹在
   `window − prompt − safetyTokens` 以内。
2. **单轮会话压不动。** 整段都在 `keepRecentTokens` 内时 `findCutEntryId` 返回 null，
   压缩不会发生。这时拦截语必须说"直接作答"，不能承诺"下一轮会压缩"（已按此改）。

**pi 的 4096 边距**（`simple-options.js`）：`margin = max(4096, 15% × estimate)`，
`estimate` 是 `chars/4`。所以真正 8K 的引擎上，pi 自己就把输出压到几百 token；
扩展的夹紧只能再往下、不能往上——要放宽必须改 pi 的常量或换更大的窗口。

---

## 9. GGUF 内嵌分词表（2026-12-01）

目的：不依赖"事先导出的目录"，直接读 `.gguf` 的 `tokenizer.ggml.*`。
**只读元数据段，不跑模型。**

| 文件 | 角色 | 结果 |
|---|---|---|
| `example-model-IQ3_S.gguf`（10.6GB，权重） | 正例 | 424,413 条 merges、200,058 项 tokens，与导出目录**逐项一致** |
| `example-model-dspark-Q8_0.gguf`（0.38GB，投机解码） | 正例 | 同一套表，同样可用 |
| `example-model-mmproj-BF16.gguf`（0.6GB，视觉） | 反例 | 明确报错：`GGUF 里没有分词表` |

计数对照（`node tests/verify-gguf-tokenizer.mjs`）：

| 语料 | 目录 | GGUF |
|---|---|---|
| service.log 前 20KB | 7,164 | 7,164 |
| en-60kb 前 20KB | 4,145 | 4,145 |
| 中文样本 | 1,450 | 1,450 |
| JSON 样本 | 2,580 | 2,580 |
| 混合样本 | 1,840 | 1,840 |

加载耗时：目录 402ms / GGUF 364ms（10.6GB 的文件也只读前面约 6MB）。

自包含单测 `tests/unit-gguf.mjs`：**14/14**（合成迷你 GGUF，覆盖"没有分词表 /
非 gpt2 / 未知预切分"三种报错）。

---

## 10. 准入边界的三处修正（2026-12-01）

1. **小结果例外显式化**：`room` 原来直接取 `max(minToolResultTokens, ceiling − used)`，
   日志只打 `room`，看不出哪次越了界。现在同时打 `avail`（真实剩余）与 `room`，
   越界时标 `(小结果例外)`；`06-implementation.md` §4 写清了代价上限（1,024）。

   实测（tight：line 8,192 / ceiling 12,288，一次消息里三次 read）：

   | 次序 | avail | room | 动作 |
   |---|---|---|---|
   | 1 | 11,676 | 11,676 | `pass`（10,636） |
   | 2 | 1,040 | 1,040 | `drop`（< minUsefulFragment 2,048） |
   | 3 | 958 | 1,024（小结果例外） | `drop` |

   最终 prompt 11,412，残差 **0**。

2. **无锚点时补 system 开销**：锚点缺失/作废时原来只数消息 content，漏掉
   `sections` + `toolsAdded`（4 工具约 1,000 token），`room` 会偏大。现在补上，
   单测覆盖（44/44）。

3. **单轮死角的放行与回收（②）**：没有合法切点时，拦截不再发生
   （`tool_call pass 无切点`）；准入照常截断。如果这条结果会把上下文推过
   `ceiling`，就回收它并提示下一轮用更窄范围重取；连续回收 2 次后恢复拦截。

   实测（`tests/harness.tight-llamacpp.json`：line 4,096 / ceiling 5,120）：

   | 步骤 | used | 动作 |
   |---|---|---|
   | 读 `README.md`（906） | 628 | `pass` |
   | 读 `en-60kb.txt`（9,602） | 1,617 | `truncate` 到 3,434 |
   | 再读 `README.md` | 5,130 | `reclaim`（streak 1） |
   | 再读 `README.md` | 5,292 | `reclaim`（streak 2） |
   | 再读 `README.md` | 5,453 | `block`（"直接作答"） |

   残差全程 **+10/+11**。日志：`tests/tight-llamacpp-reclaim.log`（单次回收）、
   `tests/tight-llamacpp-reclaim2.log`（两次回收后拦截）。

4. **没有分词表时整体退回原生（③）**：`tokenizer` 为 null / `"approx"` 时，
   除准入/拦截/压缩/夹紧外，系统提示裁剪与工具裁剪也一并关闭
   （`context_with_system` 直接返回），并 `console.warn` 一次。

   实测 `tests/native-fallback.log`：告警出现、`tokenizer=none(原生)`，
   没有任何 `prompt trim` / `output clamp` 行。
   （该轮 llama.cpp 已停，模型调用没完成；门控本身从日志可确认。）

48K 回归不变：`avail=room=36,386`、`pass` 18,268、残差 0。

---

## 11. llama.cpp + GGUF 端到端（2026-12-01）

环境：`llama-local/local_model` @ `127.0.0.1:8080`，
模型 `D:/models/example-model.gguf`
（GGUF v3，`tokenizer.ggml.pre = "qwen35"`，**248,320 tokens / 247,587 merges**）。

### 11.1 分词表与 llama.cpp 逐字符对账

| 素材 | 我们 | llama.cpp `/tokenize` |
|---|---|---|
| `tests/service.log`（58,807 字符） | 28,798 | **28,798** |
| 中文片段（×10 重复） | 220 | 220 |
| JSON 片段（×20 重复） | 300 | 300 |

### 11.2 `qwen35` 规则是反推 + 验证出来的

llama.cpp 的 `LLAMA_VOCAB_PRE_TYPE_QWEN35` = Qwen-2 规则 + 组合符（`\p{M}`）感知、
数字按**单字符**切。用 `/tokenize` 当 oracle，46 组语料（真实文件切片 + 边界用例）
逐个候选正则对账（`tests/verify-llamacpp-tokenizer.mjs`）：

| 候选 | 命中 |
|---|---|
| gpt2 | 32/46 |
| o200k | 43/46 |
| qwen2 / qwen2 + `\p{N}{1,3}` | 37/46 |
| llama3 | 43/46 |
| **qwen35** | **46/46** |

### 11.3 pi 端到端记账

`tests/llamacpp-e2e.log`：读 58KB 日志 → 准入截断到 19,802 → 下一次请求
`prompt 20,398` vs 预测 `20,387`，**残差 +11（0.05%）**——来自聊天模板标记。
输出夹紧同时生效：`asked=16384 → 10520`（window 32,768）。

### 11.4 顺带发现

`models.json` 里 `llama-local` 声明 `contextWindow = 32,768`，而引擎 `/props` 的
`n_ctx = 65,536`——这次是**声明偏小**（与最初某个 provider 声明偏大的情况相反）。
扩展会按 `.pi/harness.json` 的 `window` 把 pi 的窗口**上调**并告警；本次配置用 32,768，
所以没触发。要吃到完整的 65,536，把 `window` 改成 65536 即可。

### 11.5 端口写法（`tokenizer: "http://127.0.0.1:8080/tokenize"`）

规范形式就是 llama.cpp 的端点名 `/tokenize`（也接受 `/tokenizer` 或裸地址）；
后缀只作标记，免得和 WebUI 地址混淆。

`tests/llamacpp-url-e2e.log`：

```
[harness] tokenizer 来自 http://127.0.0.1:8080/tokenize → D:/models/example-model.gguf
[harness] tokenizer 自检通过（http://127.0.0.1:8080/tokenize）
[harness] admit pass ... cost=9602
[harness] usage prompt=10206 ... predict=10195 residual=11
```

设计取舍见 `06` §3：端口只在启动时用两次（`/props` 定位模型文件、`/tokenize` 抽样自检），
热路径仍然读本地表——一次截断要做十几次二分，走 HTTP 会让每个工具结果多几秒，
且引擎一抖动准入就失效。

单测 `tests/unit-tokenizer-http.mjs`：**8/8**（mock 服务器；覆盖端口识别、
`model_path` 解析、自检通过、不可达端口明确报错）。

### 11.6 未知 `pre` 的自动识别

把真实分词表复制一份、把 `tokenizer.ggml.pre` 改名为 `qwen36-mystery`（我们不认识），
让检测逻辑去问真实服务器：`tests/verify-detection-llamacpp.mjs`。

```
真实分词表：tokens=248320 merges=247587 pre="qwen35"
识别结果：qwen35（等价候选：qwen35, llama3）
PASS  未知名场景下仍识别出真实规则
PASS  未知 pre 会先抛错并提示 /tokenize
PASS  override 后计数与服务器一致
```

要点：

- 候选规则**逐项对账**，全等才采用；`o200k` 在"标点串 + 换行 + `/`"样本上被淘汰
  （4 vs 3），`llama3` 与 `qwen35` 在全套样本上等价，靠**声明名公共前缀**决胜；
- 两者不是随便选的：46 组语料上 `llama3` 是 44/46、`qwen35` 是 46/46；
- 识别结果只对**该文件**生效（`setPrePatternOverride`），不会污染其他模型。

单测 `tests/unit-pre-detect.mjs`：**6/6**（mock 服务器；覆盖识别、等价候选、
全不匹配报错、`/tokenize` 返回 404）。

### 11.7 预切分规则表补全（llama.cpp 全量）

原先只有 5 条规则（o200k / inkling2 / qwen35 / gpt2 / cl100k），遇到新模型要么手写
正则、要么靠 `/tokenize` 试。现在 `ext/lib/pre-rules.js` 按 llama.cpp 的 `pre_type`
**全量转录**了 19 个家族 + 30 多个别名：

| 家族 | 代表模型 |
|---|---|
| gpt2（= default） | GPT-2 / MPT / OLMo / Jais |
| llama3 | LLaMA-3 / Pixtral / Falcon-3（**`ignore_merges`**） |
| qwen2 | Qwen-2 / StableLM-2 / Hunyuan |
| qwen35 | Qwen-3.5（组合符感知、数字单字符） |
| dbrx | DBRX / Smaug |
| deepseekLlm / deepseekCoder / deepseekV3 | DeepSeek 三代（**多正则**） |
| falcon / starcoder / bloom / viking | 老一代 BPE（**多正则**） |
| chatglm4 / tekken / gpt4o / seedCoder / bailingMoe / grok2 | 新家族 |

两个容易漏的语义也已实现：

- **多正则**：按顺序对上一轮片段再切，匹配与间隙都保留；
- **`ignore_merges`**：片段本身是词表条目时直接算 1 个 token（LLaMA-3 / Tekken），
  漏了会让计数系统性偏大。

来源：llama.cpp `src/llama-vocab.cpp`；逐条转录并与
[oxillama 的同一份转录](https://docs.rs/oxillama-runtime/0.1.4/src/oxillama_runtime/gguf_vocab/pretok.rs.html)
交叉核对；社区里 [halo_tok.py](https://huggingface.co/ryugyosoft/onwx-halo/raw/main/onwx/halo_tok.py)
也做同样的事（同样因为"GGUF 自带词表与合并表，但正则不在文件里"）。

验证：

- `tests/unit-pre-rules.mjs`：**57/57**（全规则可编译、切分无损、数字分组、
  `ignore_merges`、别名解析、从 GGUF 装载时自动带词表）；
- qwen35 仍 **46/46**，58,807 字符日志与 `/tokenize` **0 差**；
- 端到端 `residual=+11` 不变。

> 诚实边界：其余 18 个家族没有对应模型可对账，规则是逐字转录而非实测；
> 真遇到偏差时用 `tests/verify-llamacpp-tokenizer.mjs` 拉该模型的 `/tokenize`
> 结果定位——比"按名字猜"可靠，但仍不如"有模型实测"。

### 11.8 本地 `tokenizer.json` 解析（不联网）

`tokenizer` 指向目录时，**优先用 `tokenizer.json` 的 `pre_tokenizer`**，而不是按 `pre`
名字查表。支持 `Sequence` / `Split(Regex|String, Isolated)` / `Digits` / `ByteLevel`；
`(?i:...)` 会展开成 JS 可编译的大小写字符类；`model.ignore_merges` 直接采信。
解释不了的结构返回 null，退回名字表。只有 `tokenizer.json` 的目录也能用
（词表/合并规则从 `model.vocab` / `model.merges` 取）。

真实文件验证（`D:/models/example-model/tokenizer.json`，26 MB）：

- `model.type=BPE`、`ignore_merges=true`、199,998 词条、424,413 条 merges（成对数组）；
- `pre_tokenizer` = `Sequence[Split(o200k 正则，含 [\r\n/]* 与 (?i:'s|'t|…)), ByteLevel]`
  ——正是我们 `o200k` 规则的那一条，说明当初的转录是对的。

与"导出目录 + 名字表"逐项对账：

| 语料 | HF 目录（tokenizer.json） | 导出目录（pre 名字表） |
|---|---|---|
| `tests/service.log`（58,807 字符） | 20,939 | 20,939 |
| `tests/en-60kb.txt` | 16,682 | 16,682 |
| `docs/06-implementation.md` | 7,032 | 7,032 |
| `README.md` | 1,090 | 1,090 |

两条路径 `ruleSource` 分别是 `tokenizer.json` / `pre-table`，结果 **0 差**。
`ignore_merges` 在这张表上没有造成计数差异（词表条目都能由合并规则得到）。

> 端到端换用 **llama.cpp** 验证（当前在跑的引擎）：用
> `tests/gen-hf-dir-from-gguf.mjs` 从示例模型的 GGUF 反向生成一份 HF 形状目录
> （`pre_tokenizer` 是带 `(?i:)` 的 qwen35 正则、`merges` 为成对数组、
> `ignore_merges=true`），`tokenizer` 指向它跑 pi：
> `tests/llamacpp-hfdir-e2e.log`，`cost=9602`、`residual=+11`，与 URL / GGUF 路径一致。

同一份 GGUF 的三条路径（`tokenizer.json` 解析 / `pre` 名字表 / 服务器 `/tokenize`）
在 4 份语料上逐项相等：

| 语料 | tokenizer.json | pre 名字表 | `/tokenize` |
|---|---|---|---|
| `tests/service.log` | 28,798 | 28,798 | 28,798 |
| `tests/en-60kb.txt` | 15,049 | 15,049 | 15,049 |
| `docs/06-implementation.md` | 6,287 | 6,287 | 6,287 |
| `README.md` | 902 | 902 | 902 |

单测 `tests/unit-hf-tokenizer.mjs`：**21/21**（`(?i:)` 翻译、五种结构、解释不了时
回退、`ignore_merges`、只有 `tokenizer.json` 的目录）。

## 日志不再写终端（2026-12-07）

**问题**：扩展每轮用 `console.log/warn/error` 输出判定细节，pi 的 TUI 把这些行直接画在界面上，
把编辑框挤掉（pi 自己在 `dist/core/extensions/loader.js` 里也注明：扩展的 console 输出会画在交互 TUI 上）。

**改法**：新增 `ext/lib/log.js`，所有日志追加到 `<pi agent 目录>/logs/harness.log`
（默认 `~/.pi/agent/logs/harness.log`，超过 2 MiB 滚动成 `.1`）；`ext/` 里不再有任何 `console.*`
（`probe.ts` 是一次性探针，不在加载列表里）。界面只在"需要你处理"的问题上用 `ctx.ui.notify`
弹**一次**；重复异常在日志里也只记第一条（之后每 50 次记一条汇总）。

**验证**（pi 1.6.1，模型指向未启动的 8080）：

```powershell
node "$env:USERPROFILE\.pi\agent\bin\pi-launcher.js" -p -a --no-session `
  --provider example-provider --model example-model "reply DONE"
```

| 检查 | 结果 |
|---|---|
| 终端 stdout | **0 字节** |
| 终端 stderr | 只有 pi 自己的 `Connection error.: connect ECONNREFUSED 127.0.0.1:8080` |
| 日志文件 | 19 行：1 条 factory、1 条分词表 `ERROR`、每轮 2 行 `DEBUG` |
| 重复异常 | 同一个分词表错误只写 1 条，不再每个钩子重复 |

单测：`tests/unit-log.mjs` **15/15**（路径解析 / debug 门控 / 滚动 / 写失败不上抛 / 不回退 console）、
`tests/smoke-no-stdout.mjs` **8/8**（真的 import `harness.ts`、调 factory、跑 9 个钩子，
全程监听 stdout/stderr，一个字节都不许出现）。