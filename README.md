# ShortContextExt

面向小上下文窗口模型的 **pi（`pi-coding-agent`）上下文治理扩展**。  
无需修改 pi 源码，仅通过扩展钩子（Hook）即可实现精确 Token 计数、工具结果准入控制、系统提示与工具声明裁剪、输出预算夹紧、过线拦截以及自定义压缩。

> [!WARNING]
> **重要声明**
> - 本项目**大量代码由 AI 生成**。
> - 目前**仅验证了 `llama.cpp` 与 `strata` 这两个推理引擎**，**不保证其他推理引擎能正常使用**。
> - 当前仅验证过 **pi `1.6.1`**（Node.js ≥ `22.19.0`），其他 pi 版本的兼容性不作保证。

---

## 核心能力

所有能力均支持在 `.pi/harness.json` 中按 `provider/modelId`（支持通配符）独立配置：

| 能力 | 触发时机 | 说明 |
|---|---|---|
| **系统提示词裁剪** | 每次请求前 | 移除 `docs` / `skills` 等指定段落，减少固定上下文开销 |
| **工具声明裁剪** | 每次请求前 | 通过 `toolAllowlist` 仅保留必要工具，降低工具 schema 的 token 占用 |
| **输出预算夹紧** | 每次请求前 | 基于精确 prompt 计数动态收紧 `max_tokens`，保证 `prompt + 输出 ≤ window − safetyTokens` |
| **工具结果准入** | 工具返回时 | 按剩余预算决定整条放行、截断到行边界（附带续读命令）或丢弃（提示缩小范围） |
| **过线拦截** | 工具调用时 | 上下文超过压缩线 `line` 时拦下工具调用；无合适切点时放行并回收推高 `ceiling` 的旧结果 |
| **自定义压缩** | `turn_end` / 压缩前 | 抢先触发压缩并自主生成摘要，支持保留 thinking 思考块 |

---

## 设计原则

- **无分词表不治理**：`tokenizer` 未配置或为 `null` 时，扩展整体退回 pi 原生行为（界面提示一次 + 日志），不使用 `chars / 4` 等粗估方式做上下文治理决策。
- **不静默降级**：配置了分词表但加载失败、格式不匹配或遇到不支持的类型（如 SentencePiece）时，记一条 `ERROR` 并提示一次，然后同样退回原生——不会猜测，也不会每轮重复抛异常。
- **不写终端**：所有日志写 `~/.pi/agent/logs/harness.log`（`logFile` / `PI_HARNESS_LOG` 可改），pi 的交互界面不会被日志盖住。
- **只改内存请求**：所有裁剪与准入改写仅作用于内存中的请求负载，不修改磁盘上的原始会话记录。

---

## 分词表支持

`tokenizer` 支持以下四种来源：

1. **HuggingFace 目录**：包含 `tokenizer.json` 的目录，或导出的 `vocab.json` + `merges.txt`（可选 `tokenizer.json`）。
2. **GGUF 模型文件**：直接指向 `.gguf` 文件，仅读取文件头与 `tokenizer.ggml.*` 元数据段，不加载模型权重。
3. **`llama.cpp` HTTP 端点**：如 `http://127.0.0.1:8080/tokenize`，启动时通过 `/props` 定位模型并抽样核对 `/tokenize`，运行期计数在本地完成。
4. **`null`**：禁用治理，退回 pi 原生模式。

> **注意**：当前不支持 SentencePiece（`tokenizer.ggml.model = "llama"`）分词器。

---

## 快速开始

### 1. 注册扩展

在目标项目的根目录创建或编辑 `.pi/settings.json`（可参考本仓库的 [settings.json](.pi/settings.json)），指向 `ext/harness.ts`（建议在外部项目中使用绝对路径）：

```json
{
  "extensions": [
    "D:/path/to/ShortContextExt/ext/harness.ts"
  ]
}
```

### 2. 配置模型策略

在目标项目根目录创建 `.pi/harness.json`（可参考本仓库的 [harness.json](.pi/harness.json)），按 `provider/modelId` 填写窗口与预算参数：

```json
{
  "defaults": {
    "minToolResultTokens": 1024,
    "minUsefulFragmentTokens": 2048,
    "dropSystemSections": ["docs", "skills"],
    "debug": false
  },
  "models": {
    "your-provider/your-model": {
      "window": 32768,
      "reserveTokens": 16384,
      "toleranceTokens": 4096,
      "safetyTokens": 2048,
      "tokenizer": "D:/path/to/model.gguf"
    }
  }
}
```

> 若使用独立打包发布版，也可从 **Releases** 下载最新的 `shortcontext-ext-*.zip`（包内附带部署文档、配置模板与自检工具）。

### 3. 看日志

扩展**不往终端打印任何东西**（pi 的 TUI 会被扩展的 stdout 盖住），所有日志写到：

```text
~/.pi/agent/logs/harness.log
```

`debug: true` 才有判定细节；单个文件超过 2 MiB 自动滚动成 `harness.log.1`。
路径可用配置项 `logFile` 或环境变量 `PI_HARNESS_LOG` 改。界面只在需要你处理的问题上弹一次通知。

---

## 目录结构

```text
ext/        扩展源码（ext/harness.ts 为唯一入口，pi 通过 jiti 直接加载；ext/lib/ 为分词、记账、准入与配置模块）
tests/      单元测试与示例语料
docs/       设计与调研文档（实现细节见 docs/06-implementation.md，验证记录见 docs/07-verification.md）
.pi/        本仓库示例配置（settings.json 与 harness.json）
```

## 相关文档

- 实现架构与记账口径：[docs/06-implementation.md](docs/06-implementation.md)
- 验证记录与测试数据：[docs/07-verification.md](docs/07-verification.md)
- pi 扩展 API 调研：[docs/01-extension-api.md](docs/01-extension-api.md)
