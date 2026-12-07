# tests

公开仓库只保留**不需要模型**的部分：

| 内容 | 说明 |
|---|---|
| `unit-*.mjs` | 10 个单测，纯函数/库，秒级 |
| `smoke-no-stdout.mjs` | 冒烟：import `ext/harness.ts` 后 stdout/stderr 必须为空 |
| `fixtures/` | 单测用的示例配置与小分词表 |
| `service.log` | 固定语料（准入测试用） |

```powershell
node tests/unit-config.mjs
node tests/unit-admission.mjs
node tests/unit-serialize.mjs
node tests/unit-gguf.mjs
node tests/unit-hf-tokenizer.mjs
node tests/unit-pre-rules.mjs
node tests/unit-pre-detect.mjs
node tests/unit-tokenizer-http.mjs
node tests/unit-log.mjs
node tests/smoke-no-stdout.mjs
```

- `unit-config` 默认读 `tests/fixtures/`；用 `PI_MODELS_JSON` / `PI_HARNESS_JSON` 指向自己的 `models.json` / `harness.json`。
- `unit-admission` 默认用 `tests/fixtures/tokenizer`；用 `TOKENIZER_DIR` 指向真实分词表目录。

e2e 日志、测试配置与 `verify-*` 脚本只保留在维护者的私有仓库，不随公开仓库发布。
