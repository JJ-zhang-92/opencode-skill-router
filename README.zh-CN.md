# opencode-skill-router

[English](README.md) | **简体中文**

面向 [OpenCode](https://opencode.ai) 及一切基于 SKILL.md 注册技能的 LLM Agent 的三级技能路由器。

把全部技能描述注入 system prompt 的 Agent，每一轮都在为所有技能付费。装了 77 个技能时，我们实测每条消息约 9.9k tokens 的固定开销——平均每个技能约 150 tokens。本路由器彻底消除这笔开销：技能不进提示词，由一个快速本地检索按需解析，固定成本降到单个技能条目的体量。

## 工作原理

```
                        ┌──────────────────────┐
                        │       用户查询        │
                        └──────────┬───────────┘
                                   │
                          ┌────────▼────────┐
                          │  L1 · 精确触发   │  技能名、/命令、
                          │  匹配           │  「…」中文短语
                          └────────┬────────┘
                                   │ 未命中
                          ┌────────▼────────┐
                          │  L2 · 关键词     │  中文 bigram + 英文分词，
                          │  打分           │  按字段加权
                          └────────┬────────┘
                                   │ 置信度不足
                          ┌────────▼────────┐
                          │  L3 · LLM 兜底  │  一次带外 API 调用，
                          │                 │  全量技能列表作上下文
                          └────────┬────────┘
                                   │ 无 key / 调用失败
                          ┌────────▼────────┐
                          │  DEGRADED       │  无视置信阈值，
                          │  离线降级       │  按分数返回 top 10
                          └─────────────────┘
```

查询沿管线逐级下落，直到某一级给出足够置信的答案。除 L3 外全部离线运行。

| 层级 | 方法 | 延迟 | 成本 |
|------|------|------|------|
| L1 | 精确触发匹配：技能名、`/命令`、「…」中文短语 | <1ms | 免费 |
| L2 | 关键词打分：中文 bigram + 英文分词，按字段加权 | <5ms | 免费 |
| L3 | 一次带外 LLM 调用，全量技能列表作上下文 | 1–5s | ~¥0.01–0.02 |
| DEGRADED | API 不可用时按分数直接返回 top 10 | <5ms | 免费 |

### 零维护索引

索引会自我重建。每次检索都校验 SKILL.md 路径与修改时间的指纹，有任何变化就先重建再检索。增删改技能无需任何手动操作——`--force` 只在你想手动触发重建时才用得上。

## 快速开始

```bash
# 1. 克隆
git clone https://github.com/JJ-zhang-92/opencode-skill-router.git
cd opencode-skill-router

# 2. 从示例创建你的配置
cp router.config.example.json router.config.json
cp clusters.example.json clusters.json

# 3. 把 router.config.json 的 scan_dirs 指向你的技能目录
#    （或保持默认，先用内置 examples/skills 试跑）

# 4. 建索引
node build_index.mjs

# 5. 检索
node search.mjs "convert pdf to word"
node search.mjs "帮我翻译文档" --no-api
```

### CLI 参数

| 参数 | 说明 |
|------|------|
| `--no-api` | 跳过 L3 LLM 兜底，完全离线 |
| `--json` | 机器可读的 JSON 输出 |
| `--top N` | 返回前 N 条（默认 5） |
| `--config <path>` | `router.config.json` 路径 |
| `--log-pick <name> --query "<q>"` | 记录选中的技能，供评估用 |
| `--force` | 强制重建索引 |

### 用内置示例试跑

仓库自带 4 个演示技能（`examples/skills/`），触发词中英双语，无需安装任何东西即可同时验证英文分词器和中文 bigram 匹配器：

```bash
cp clusters.example.json clusters.json
node build_index.mjs

# 经英文触发词 "pdf" 命中 pdf-tools
node search.mjs "merge these pdf files" --no-api

# 经中文触发词「翻译」命中 translator
node search.mjs "帮我翻译" --no-api
```

## OpenCode 集成

完整配置见 [docs/opencode-integration.md](docs/opencode-integration.md)。

核心思路：在 `opencode.jsonc` 里 deny 全部技能使其不进提示词，只放行路由器：

```jsonc
{
  "permission": {
    "skill": {
      "*": "deny",            // 屏蔽全部技能注入
      "skill-router": "allow" // 只有路由器保持可见
    }
  }
}
```

路由器在查询时发现并解析技能，Agent 用一次普通文件读取加载胜出的 SKILL.md。

## 评估

```bash
# 离线（仅 L1 + L2 + DEGRADED）
node run_eval.mjs eval.example.jsonl --no-api

# 开启 LLM 兜底（需 DEEPSEEK_API_KEY 或 key_file）
node run_eval.mjs eval.example.jsonl --api
```

在我们的生产语料上的结果——78 个技能、8 个簇、40 条查询：

| 模式 | Top-1 | Top-5 |
|------|-------|-------|
| 离线（L1 + L2 + DEGRADED） | 85% | 100% |
| 完整（L1 + L2 + L3） | 95% | 100% |

## FAQ

### 为什么用关键词打分而不是 embedding？

因为关键词打分器离线 top-1 已达 85%，而 embedding 模型的代价对这个任务来说不成比例：

- **冷启动**——加载 sentence-transformer 要 2–10s 才能响应首次查询
- **依赖沉重**——onnxruntime、tokenizers 加模型权重要 200–500MB
- **离线取舍**——不装本地模型，就得每次查询都调 API

剩下的错误用 L3 LLM 兜底来修比用 embedding 更便宜，而且路由器得以保持零依赖的单 Node 脚本形态。

### 和 OpenCode 官方未来的原生懒加载是什么关系？

OpenCode 上游可能最终会支持懒加载。在那之前——以及之后——本路由器：

- **框架无关**——任何能读文件的 Agent 都能用，包括 Claude Code
- **即刻可用**——不用等上游发版
- **可扩展**——自定义触发语法、簇消歧、内置评估框架

### 不配 API key 能用吗？

能。L1、L2、DEGRADED 完全离线。key 只在 L3 兜底（关键词打分置信度不足时）才用到。加 `--no-api` 强制纯离线。

### 簇（cluster）是干什么的？

多个相关技能得分接近时，路由器打印该簇的消歧规则，而不是强行盲选：

```
[cluster:office] Document processing → pdf-tools; document translation → translator
```

用户（或 Agent）不必读完所有技能描述就能做出选择。

## 授权

[MITNC-1.0 (MIT + NO CLAUDE)](LICENSE) © 2026 [JJ-zhang-92](https://github.com/JJ-zhang-92)
