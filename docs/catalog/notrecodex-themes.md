---
readme: plugins/notrecodex-themes/README.md
---

The Codex palette for the web UI: Codex's TUI default colours — Catppuccin Mocha on dark and Latte on light, with
Codex's fixed accent and warning colours — as a plain palette document that the shared loader maps onto NOTREcode's
theme roles. Off by default until the NOTREcodex pack turns it on; it adds no operation.

## Use cases

1. **The NOTREcodex look**: the pack enables this plugin and picks `codex` in `web.theme`; Settings › Appearance lists the Codex palette as a card.
2. **Pick it yourself**: `notre config set web.theme '{"mode":"dark","name":"codex"}'`, or choose it in Settings › Appearance.
3. **Ship your own palette**: another plugin reuses `@notrecode/notret3-themes/palette` with its own document.
