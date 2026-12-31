---
readme: plugins/output-styles/README.md
---

Output styles: named system-prompt text blocks that change how the agent writes, chosen with `output-styles.style`.
Built-in concise, explanatory, learning and proactive styles ship with the plugin; Markdown files in
`~/.claude/output-styles` and a trusted project’s `.claude/output-styles` add more, with the same familiar `name` and
`description` front matter. The picked style joins the agent’s instructions on every turn. Off by default: the
NOTREclaude pack turns it on. The built-in wording is our own; nothing is copied from Claude Code.

## Use cases

1. **Reply like a senior engineer, not a report**: `notre config set plugins.builtin.output-styles.config.style concise` makes every answer lead with the result and keep the diff small.
2. **Bring a style from Claude Code**: drop `review.md` with `name` and `description` front matter into `~/.claude/output-styles`, then `notre output-styles list` shows it and `notre output-styles get review` prints its instructions.
3. **A style a team shares in the repository**: commit `.claude/output-styles/api-review.md`; in a trusted project the list shows it and `style: api-review` uses it, while an untrusted checkout leaves it out and says why.

## Key settings

1. `output-styles.style`: the name of the style to apply on every turn; empty, `none` or `default` applies no style.
