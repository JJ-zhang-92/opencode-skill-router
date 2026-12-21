# opencode-skill-router

**English** | [简体中文](README.zh-CN.md)

A three-stage skill router for [OpenCode](https://opencode.ai) and any LLM agent that registers tools through SKILL.md files.

Agents that inject every skill description into the system prompt pay for all of them on every turn. With 77 skills installed we measured ~9.9k tokens of fixed overhead per message — about 150 tokens per skill. This router removes that overhead entirely: skills stay out of the prompt, and a fast local search resolves the right one on demand. The fixed cost drops to the size of a single skill entry.

## How it works

```
                        ┌──────────────────────┐
                        │      User query      │
                        └──────────┬───────────┘
                                   │
                          ┌────────▼────────┐
                          │  L1 · Exact     │  skill names, /commands,
                          │  trigger match  │  quoted CJK phrases
                          └────────┬────────┘
                                   │ no hit
                          ┌────────▼────────┐
                          │  L2 · Keyword   │  CJK bigrams + English
                          │  scoring        │  tokens, field-weighted
                          └────────┬────────┘
                                   │ low confidence
                          ┌────────▼────────┐
                          │  L3 · LLM       │  one out-of-band API call,
                          │  fallback       │  full skill list as context
                          └────────┬────────┘
                                   │ no API key / call fails
                          ┌────────▼────────┐
                          │  DEGRADED       │  top 10 by raw score,
                          │  offline mode   │  no confidence gate
                          └─────────────────┘
```

A query walks down the pipeline until a stage produces a confident answer. Everything except L3 runs offline.

| Stage | Method | Latency | Cost |
|-------|--------|---------|------|
| L1 | Exact trigger match: skill names, `/commands`, quoted CJK phrases (`「…」`) | <1 ms | free |
| L2 | Keyword scoring: CJK bigrams + English tokens, weighted by field | <5 ms | free |
| L3 | One out-of-band LLM call with the full skill list as context | 1–5 s | <$0.01 |
| DEGRADED | Top 10 by raw score, used when the API is unavailable | <5 ms | free |

### Zero-maintenance index

The index rebuilds itself. Every search checks a fingerprint of SKILL.md paths and modification times; if anything changed, the index is rebuilt before searching. Adding, editing, or removing skills requires no manual step — `--force` exists only when you want to trigger a rebuild by hand.

## Quick start

```bash
# 1. Clone
git clone https://github.com/JJ-zhang-92/opencode-skill-router.git
cd opencode-skill-router

# 2. Create your config from the examples
cp router.config.example.json router.config.json
cp clusters.example.json clusters.json

# 3. Point scan_dirs in router.config.json at your skill directories
#    (or leave it on the bundled examples/skills to try things out)

# 4. Build the index
node build_index.mjs

# 5. Search
node search.mjs "convert pdf to word"
node search.mjs "帮我翻译文档" --no-api
```

### CLI flags

| Flag | Description |
|------|-------------|
| `--no-api` | Skip the L3 LLM fallback and stay fully offline |
| `--json` | Machine-readable JSON output |
| `--top N` | Return the top N results (default 5) |
| `--config <path>` | Path to `router.config.json` |
| `--log-pick <name> --query "<q>"` | Record which skill was chosen, for evaluation |
| `--force` | Force an index rebuild |

### Try the bundled examples

The repository ships four demo skills (`examples/skills/`) with bilingual triggers, so you can exercise both the English tokenizer and the CJK bigram matcher without installing anything:

```bash
cp clusters.example.json clusters.json
node build_index.mjs

# Hits pdf-tools via the English trigger "pdf"
node search.mjs "merge these pdf files" --no-api

# Hits translator via the Chinese trigger "翻译"
node search.mjs "帮我翻译" --no-api
```

## OpenCode integration

See [docs/opencode-integration.md](docs/opencode-integration.md) for the full setup.

The core idea: deny all skills in `opencode.jsonc` so none of them are injected into the prompt, and allow only the router:

```jsonc
{
  "permission": {
    "skill": {
      "*": "deny",            // keep every skill out of the prompt
      "skill-router": "allow" // only the router stays visible
    }
  }
}
```

The router then discovers and resolves skills at query time, and the agent loads the winning SKILL.md with a plain file read.

## Evaluation

```bash
# Offline (L1 + L2 + DEGRADED only)
node run_eval.mjs eval.example.jsonl --no-api

# With the LLM fallback enabled (requires DEEPSEEK_API_KEY or a key_file)
node run_eval.mjs eval.example.jsonl --api
```

Results on our production corpus — 78 skills, 8 clusters, 40 queries:

| Mode | Top-1 | Top-5 |
|------|-------|-------|
| Offline (L1 + L2 + DEGRADED) | 85% | 100% |
| Full (L1 + L2 + L3) | 95% | 100% |

## FAQ

### Why keyword scoring instead of embeddings?

Because the keyword scorer already gets 85% top-1 accuracy offline, and the costs of an embedding model are out of proportion for this job:

- **Cold start** — loading a sentence-transformer adds 2–10 s before the first query answers.
- **Heavy dependencies** — onnxruntime, tokenizers, and model weights add 200–500 MB.
- **Offline trade-off** — without a local model, every query needs an API call.

The remaining errors are cheaper to fix with the L3 LLM fallback than with embeddings, and the router stays a zero-dependency Node script.

### How does this relate to native lazy skill loading in OpenCode?

OpenCode may eventually ship lazy loading upstream. Until then — and beyond it — this router is:

- **Framework-agnostic** — it works with any agent that can read a file, including Claude Code.
- **Available now** — no waiting on upstream releases.
- **Extensible** — custom trigger syntax, cluster disambiguation, and a built-in eval harness.

### Can I use it without an API key?

Yes. L1, L2, and DEGRADED are fully offline. The key is only used by the L3 fallback, when keyword scoring isn't confident enough. Pass `--no-api` to force offline operation.

### What are clusters for?

When several related skills score close together, the router prints the cluster's disambiguation rule instead of forcing a blind pick:

```
[cluster:office] Document processing → pdf-tools; document translation → translator
```

The user (or the agent) can then choose without reading every skill description.

## License

[MITNC-1.0 (MIT + NO CLAUDE)](LICENSE) © 2026 [JJ-zhang-92](https://github.com/JJ-zhang-92)
