---
readme: plugins/thread-titles/README.md
---

Generated thread titles: choose a model route (an API model or a CLI subscription), and it names a thread in a few words when you ask (Generate title), or automatically after its first answer when automatic titles are on. A title you typed is never replaced automatically. On by default and idle until a title model is chosen: `notre plugins disable thread-titles` turns it off.

## Use cases

1. **Scan parallel threads**: ten threads started from pasted errors read as "Fix the flaky checkout test", "Port the usage page" instead of ten stack-trace first lines.
2. **Name a long thread now**: ask for a new title from the thread’s messages as they are now, with the person's messages and newest answers in an 8,000-character budget; a title that still fits is kept.
3. **Use the subscription you already pay for**: pick a `claude-code`, `codex` or `opencode` model; the title runs as one isolated official-CLI turn on its temporary, hidden thread.
4. **Keep your own name**: rename a thread before or while it answers; automatic titles never replace it.
5. **Bring your own titler**: a plugin replaces `threads.suggestTitle` with a local model or a rule, and both automatic titles and Generate title use it.
