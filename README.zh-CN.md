# opencode-skill-router

[English](README.md) | **简体中文**

面向 [OpenCode](https://opencode.ai) 及一切基于 SKILL.md 注册技能的 LLM Agent 的三层技能路由器。

**痛点**：77 个技能全量注入 system prompt，实测每轮消耗约 9.9k tokens——平均每个技能约 150 tokens。本路由器将全部技能从提示词中隐藏，通过轻量离线瀑布按需解析，把固定开销降到 ~150 tokens/轮。

## 架构

```
                        ┌──────────────────────┐
                        │       用户查询        │
                        └──────────┬───────────┘
                                   │
                          ┌────────▼────────┐
              ┌───────────│  L1: 精确触发    │───────────┐
              │           │  匹配（技能名、  │           │
              │           │   /命令）        │           │
              │           └────────┬────────┘           │
              │                    │ 未命中              │
     ┌────────▼────────┐  ┌────────▼────────┐          │
     │ 返回 L1 结果     │  │  L2: 关键词打分  │          │
     │                 │  │  （中文 bigram + │          │
     │                 │  │   英文分词）     │          │
     │                 │  └────────┬────────┘          │
     │                 │           │                    │
     │                 │  ┌────────▼────────┐          │
     │                 │  │   score >= 5 ?  │          │
     │                 │  └───┬────────┬───┘           │
     │                 │      │ 是     │ 否            │
     │                 │  ┌───▼──┐  ┌──▼───────────┐  │
     │                 │  │ 返回  │  │ L3: LLM 兜底 │  │
     │                 │  │ L2   │  │  （API 带外） │  │
     │                 │  └──────┘  └──┬───────────┘  │
     │                 │               │ 失败          │
     │                 │           ┌───▼───────────┐  │
     │                 │           │ DEGRADED:     │  │
     │                 │           │ 离线 top-10   │  │
     │                 │           └───────────────┘  │
     └─────────────────┘───────────────────────────────┘
```

### 各层说明

| 层级 | 方法 | 延迟 | 成本 |
|------|------|------|------|
| L1 | 精确触发子串匹配（技能名、`/命令`、中文「…」提取） | <1ms | 免费 |
| L2 | 中文 bigram 分词 + 英文分词 × 加权打分 | <5ms | 免费 |
| L3 | 带外 LLM 调用（DeepSeek flash），全量技能列表作上下文 | ~1-5s | ~¥0.01-0.02 |
| DEGRADED | 无视置信阈值，按分数直接返回 top-10 | <5ms | 免费 |

### 指纹自愈

`computeFingerprint()` 检测到任意 SKILL.md 的 mtime 变化时自动重建索引。增删技能零维护，无需手动 `--force`（除非想强制重建）。

## 快速开始

```bash
# 1. 克隆
git clone https://github.com/JJ-zhang-92/opencode-skill-router.git
cd opencode-skill-router

# 2. 复制示例配置
cp router.config.example.json router.config.json
cp clusters.example.json clusters.json

# 3. 指向你的技能目录（或直接用内置示例）
# 编辑 router.config.json 的 scan_dirs

# 4. 建索引
node build_index.mjs

# 5. 检索
node search.mjs "convert pdf to word"
node search.mjs "帮我翻译文档" --no-api
```

### CLI 参数

| 参数 | 说明 |
|------|------|
| `--no-api` | 跳过 L3 LLM 兜底（纯离线） |
| `--json` | JSON 输出 |
| `--top N` | 返回前 N 条（默认 5） |
| `--config <path>` | router.config.json 路径 |
| `--log-pick <name> --query "<q>"` | 回写选中技能，供 eval 追踪 |
| `--force` | 强制重建索引 |

### 用内置示例技能试跑

```bash
cp clusters.example.json clusters.json
node build_index.mjs

# 应命中 pdf-tools
node search.mjs "merge these pdf files" --no-api

# 应命中 translator
node search.mjs "帮我翻译" --no-api
```

## OpenCode 集成

详细配置见 [docs/opencode-integration.md](docs/opencode-integration.md)。

核心技巧：在 `opencode.jsonc` 里全局 deny 所有技能，只放行路由器：

```jsonc
{
  "permission": {
    "skill": {
      "*": "deny",            // 屏蔽全部技能自动注入
      "skill-router": "allow" // 只有路由器保持可见
    }
  }
}
```

这样每轮 ~9.9k tokens 的固定开销就消失了。路由器按需发现并解析技能。

## 评估

```bash
# 离线跑示例评估集
node run_eval.mjs eval.example.jsonl --no-api

# 开启 API 兜底（需 DEEPSEEK_API_KEY 或 key_file）
node run_eval.mjs eval.example.jsonl --api
```

### 基线结果

| 模式 | Top-1 | Top-5（累计） | 备注 |
|------|-------|--------------|------|
| 离线（L1+L2+DEGRADED） | ~85% | ~100% | 仅触发词 + 关键词 |
| 完整（L1+L2+L3） | ~95% | ~100% | 含 DeepSeek flash 兜底 |

测于 78 技能语料、8 个簇、40 条评估查询。

## FAQ

### 为什么不用 embedding？

1. **冷启动**：加载 sentence-transformer 模型要 2-10s 才能响应首次查询。
2. **依赖重**：embedding 模型带来 200-500MB 依赖（onnxruntime、tokenizers 等）。
3. **离线取舍**：不装本地模型就得每次查询都调 API——成本翻倍、延迟增加。
4. **收益递减**：中文 bigram + 英文分词打分器离线 top-1 已达 85%，embedding 提升（~5-10%）不值这份开销。

### 和 OpenCode 官方未来的 lazy loading 是什么关系？

OpenCode 路线图可能包含原生懒加载，但本路由器：
- **框架无关**：任何能 `Read` 文件的 LLM Agent 都能用
- **即刻可用**：不用等上游功能
- **可扩展**：自定义触发语法、簇消歧、评估框架

### 不配 API key 能用吗？

能。L1 + L2 + DEGRADED 完全离线。API key 只在 L3 兜底（关键词打分置信度不足）时需要。加 `--no-api` 可强制纯离线。

### 簇（cluster）是干什么的？

簇把相关技能分组，当多个成员得分接近时打印一条消歧规则。例如：

```
[cluster:office] 按扩展名分流：创建/编辑 .docx→docx、.pdf→pdf
```

让用户（或 Agent）不必读完所有技能描述就能做出选择。

## 授权

MIT © 2026 [JJ-zhang-92](https://github.com/JJ-zhang-92)
