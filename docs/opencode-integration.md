# OpenCode Integration Guide

## The problem

OpenCode injects every registered skill's name and description into the system prompt on every turn. With 77 skills installed, that came to ~9.9k tokens of fixed overhead per message — about 150 tokens per skill — paid whether or not any skill was used.

## The solution: a hidden skill router

Deny all skills through `permission.skill` so none of them reach the prompt, allow only the router, and let the router resolve skills at query time.

### 1. Permission gate in `opencode.jsonc`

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

With this in place, the LLM never sees the skill list — only the router knows where the skills live.

> Note: the router deliberately **excludes itself from its own index** (self-reference guard), so `--log-pick skill-router` is rejected.

### 2. Routing rules in `AGENTS.md`

Add a block like this to your project's `AGENTS.md` (or `CLAUDE.md`):

```markdown
# skill-router

For every new task (not plain Q&A, not a continuation of the current task), run first:
`node path/to/skill-router/search.mjs "<user's request>"`

Pick the best match from the top 5 → read that SKILL.md in full and follow it → log the pick:
`node path/to/skill-router/search.mjs --log-pick <name> --query "<user's request>"`

If DEGRADED returns all zero scores → no skill applies; proceed normally without forcing one.
```

### 3. Register the router itself as a skill

Create a SKILL.md for the router, so the `skill` tool can inject its instructions:

```markdown
---
name: skill-router
description: Skill router — the single entry point for locating skills. Load this before starting any task that might have a dedicated skill, or whenever the user mentions a skill name or /command.
---

# skill-router

Run: `node path/to/skill-router/search.mjs "<query>"`
Read the selected skill's SKILL.md, follow it, then log the pick.
```

Place the file where OpenCode discovers skills (e.g. `~/.config/opencode/skills/skill-router/SKILL.md`). The router excludes itself from its own index automatically.

### 4. Router config

Create `router.config.json` next to the router:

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

Then build the initial index:

```bash
node build_index.mjs
```

## Request flow

```
User query → AGENTS.md rule triggers the router → search.mjs:
  L1: exact trigger match (skill name or /command)
  L2: keyword scoring (CJK bigrams + English tokens)
  L3: LLM fallback via one out-of-band API call
  DEGRADED: offline score-based fallback
→ top-5 skills → the agent picks one → its SKILL.md is loaded with a file read
```
