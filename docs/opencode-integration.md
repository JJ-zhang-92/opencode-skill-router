# OpenCode Integration Guide

## Problem

OpenCode loads all skills listed in `opencode.jsonc` into the system prompt on every turn. With 77 skills this consumes ~9.9k tokens per turn — roughly ¥0.015 per message (via API) or ~150 unnecessary tokens per skill.

## Solution: Hidden Skill Router

Use `permission.skill` to deny all skills except the router, keeping them out of the prompt entirely. The router resolves them at query time.

### 1. `opencode.jsonc` Permission Gate

```jsonc
{
  "permission": {
    "skill": {
      "globally": "deny",   // block all skill auto-loading
      "allow": ["skill-router"]  // only the router can be loaded
    }
  }
}
```

This prevents the ~9.9k token flood. Skills are hidden from the LLM — only the router knows where they live.

### 2. `AGENTS.md` Router Registration

Add this block to your project's `AGENTS.md` (or `CLAUDE.md`):

```markdown
# skill-router

凡新任务（非纯问答、非当前任务的延续）必先跑：
`node path/to/skill-router/search.mjs "<用户原话>"`

从 top-5 选定 → Read 该 SKILL.md 全文并遵循 → 回写：
`node path/to/skill-router/search.mjs --log-pick <name> --query "<原话>"`

DEGRADED 全部 0 分 → 无适用 skill，正常干活，不强行套 skill。
```

### 3. Register the router as a skill with known path

Create a SKILL.md for the router itself (used by `skill` tool to inject its instructions):

```markdown
---
name: skill-router
description: 技能路由器（定位技能的唯一入口）。开始任何可能存在专用技能的任务前，或用户提到某个技能名、/命令时，先加载本技能检索适用 skill。
---

# skill-router

Run: `node path/to/skill-router/search.mjs "<query>"`
Read the skill's SKILL.md → follow it → log the pick.
```

Place this file (e.g., `~/.config/opencode/skills/skill-router/SKILL.md`) so it's discoverable by the router's own scan_dirs.

### 4. Config file

Create `router.config.json` in your project root:

```json
{
  "scan_dirs": ["~/.config/opencode/skills", "~/.claude/skills"],
  "api": {
    "base_url": "https://api.deepseek.com/chat/completions",
    "models": ["deepseek-chat"],
    "key_file": "~/.config/opencode/auth.json"
  },
  "clusters_file": "clusters.json",
  "data_dir": "."
}
```

Then run: `node build_index.mjs` to build the initial index.

## How It Works

```
User query → AGENTS.md triggers router → search.mjs:
  L1: explicit trigger match (skill name or /command)
  L2: keyword scoring (CJK bigram + English token)
  L3: LLM fallback via out-of-band API call
  DEGRADED: offline score-based fallback
→ Top-5 skills → user picks one → SKILL.md loaded via Read
```

## Security Note

`markitdown-mcp` has an arbitrary file read vulnerability. Do not run it as a persistent MCP server when handling sensitive data. Use the CLI version instead and pass content through the router's output.
