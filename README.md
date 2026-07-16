# opencode-skill-router

A three-layer skill router for [OpenCode](https://opencode.ai) and any LLM agent that uses SKILL.md-based tool registrations.

**Pain point**: With 77 skills injected into the system prompt every turn, we measured ~9.9k tokens/turn — roughly 150 tokens per skill. This router eliminates that cost by keeping skills hidden and resolving them on demand via a lightweight offline waterfall.

## Architecture

```
                        ┌──────────────────────┐
                        │    User Query         │
                        └──────────┬───────────┘
                                   │
                          ┌────────▼────────┐
              ┌───────────│  L1: Exact      │───────────┐
              │           │  Trigger Match  │           │
              │           │  (skill name,   │           │
              │           │   /command)     │           │
              │           └────────┬────────┘           │
              │                    │ no hit             │
     ┌────────▼────────┐  ┌────────▼────────┐         │
     │ RETURN L1       │  │  L2: Keyword    │         │
     │ results         │  │  Scoring        │         │
     │                 │  │  (CJK bigram +  │         │
     │                 │  │   EN token)     │         │
     │                 │  └────────┬────────┘         │
     │                 │           │                   │
     │                 │  ┌────────▼────────┐         │
     │                 │  │ score >= 5 ?   │         │
     │                 │  └───┬────────┬───┘         │
     │                 │      │ yes    │ no           │
     │                 │  ┌───▼──┐  ┌──▼───────────┐ │
     │                 │  │ L2   │  │ L3: LLM      │ │
     │                 │  │RETURN│  │ Fallback (API)│ │
     │                 │  └──────┘  └──┬───────────┘ │
     │                 │               │ fail         │
     │                 │           ┌───▼───────────┐ │
     │                 │           │ DEGRADED:     │ │
     │                 │           │ Offline top-10│ │
     │                 │           └───────────────┘ │
     └─────────────────┘────────────────────────────┘
```

### Layers

| Layer | Method | Latency | Cost |
|-------|--------|---------|------|
| L1 | Exact trigger substring match (skill name, `/command`, CJK 「…」 extract) | <1ms | Free |
| L2 | CJK bigram tokenizer + English word tokenizer × weighted scoring | <5ms | Free |
| L3 | Out-of-band LLM call (DeepSeek flash) with full skill list as context | ~1-5s | ~¥0.01-0.02 |
| DEGRADED | Raw top-10 by score regardless of confidence threshold | <5ms | Free |

### Fingerprint Self-Healing

The index is auto-rebuilt when `computeFingerprint()` detects any change in SKILL.md mtimes. No manual `--force` needed unless you want to force a rebuild.

## Quick Start

```bash
# 1. Clone and prepare
git clone https://github.com/JJ-zhang-92/opencode-skill-router.git
cd opencode-skill-router

# 2. Copy example config
cp router.config.example.json router.config.json
cp clusters.example.json clusters.json

# 3. Point to your skills or use the built-in examples
# Edit router.config.json: set scan_dirs to your skills directories

# 4. Build index
node build_index.mjs

# 5. Search
node search.mjs "convert pdf to word"
node search.mjs "帮我翻译文档" --no-api
```

### CLI Flags

| Flag | Description |
|------|-------------|
| `--no-api` | Skip L3 LLM fallback (offline-only) |
| `--json` | JSON output |
| `--top N` | Return top N results (default 5) |
| `--config <path>` | Path to router.config.json |
| `--log-pick <name> --query "<q>"` | Log skill selection for eval trace |
| `--force` | Force index rebuild |

### With Example Skills

```bash
# Build index using examples
cp clusters.example.json clusters.json
node build_index.mjs

# Should return pdf-tools
node search.mjs "merge these pdf files" --no-api

# Should return translator
node search.mjs "帮我翻译" --no-api
```

## OpenCode Integration

See [docs/opencode-integration.md](docs/opencode-integration.md) for detailed configuration.

The key trick: deny all skills globally in `opencode.jsonc` and only allow the router:

```jsonc
{
  "permission": {
    "skill": {
      "globally": "deny",
      "allow": ["skill-router"]
    }
  }
}
```

This prevents the ~9.9k token per turn overhead. The router discovers and resolves skills on demand.

## Eval

```bash
# Run evaluation on the example suite (offline)
node run_eval.mjs eval.example.jsonl --no-api

# With API fallback enabled (requires DEEPSEEK_API_KEY or key_file)
node run_eval.mjs eval.example.jsonl --api
```

### Baseline Results

| Mode | Top-1 | Top-5 (cumulative) | Notes |
|------|-------|-------------------|-------|
| Offline (L1+L2+DEGRADED) | ~85% | ~100% | Trigger + keyword only |
| Full (L1+L2+L3) | ~95% | ~100% | With DeepSeek flash fallback |

Measured on a 78-skill corpus with 40 eval queries across 8 clusters.

## FAQ

### Why not use embeddings?

1. **Cold start delay**: Loading a sentence-transformer model adds 2-10s before the first query.
2. **Dependency weight**: embedding models add 200-500MB of dependencies (onnxruntime, tokenizers, etc.).
3. **Offline tradeoff**: Without a local model, you'd need an API call for every query — doubling cost and adding latency.
4. **Diminishing returns**: Our CJK bigram + EN token keyword scorer already achieves 85% top-1 accuracy offline. The embedding lift (~5-10%) doesn't justify the overhead for a skill router.

### How is this different from OpenCode's planned lazy loading?

OpenCode's roadmap may include native lazy skill loading, but this router is:
- **Framework-agnostic**: works with any LLM agent that can `Read` a file
- **Immediately available**: no waiting for upstream features
- **Extensible**: custom trigger syntax, cluster disambiguation, eval framework

### Can I use this without any API key?

Yes. L1 + L2 + DEGRADED are fully offline. You only need an API key for the L3 fallback (when the keyword scorer isn't confident enough). Pass `--no-api` to force offline mode.

### How do clusters work?

Clusters group related skills and print a disambiguation rule when multiple members score similarly. Example:

```
[cluster:office] 按扩展名分流：创建/编辑 .docx→docx、.pdf→pdf
```

This lets the user (or agent) make an informed choice without reading all skill descriptions.

---

# opencode-skill-router

三层技能路由器，为 OpenCode / Claude Code 等 AI 编程助手提供按需技能发现。

**痛点**：77 个技能全量注入 system prompt 每轮消耗约 9.9k tokens（≈¥0.015），本工具通过三层瀑布（精确匹配 → 关键词打分 → LLM 兜底）将全量技能隐藏，按需解析，实测离线 top-1 召回 85%、top-5 100%。

授权：MIT | 作者：JJ-zhang-92 | [GitHub](https://github.com/JJ-zhang-92/opencode-skill-router)
