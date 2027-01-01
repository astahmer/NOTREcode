---
readme: plugins/notreclaude-themes/README.md
---

The six NOTREclaude themes for the web UI: Dark, Light, colour-blind friendly dark and light, and ANSI dark and light.
Each is a `Theme` UI contribution whose text holds WCAG AA; Settings › Appearance offers them as cards with a light |
dark preview. Off by default: the NOTREclaude pack turns it on and picks `notreclaude-dark`. The colours are our own,
picked to read like Claude Code's `/theme` choices; nothing was taken from Claude Code. Turning the plugin off leaves
the built-in themes.

## Use cases

1. **A different look**: Settings › Appearance, pick a card; the page repaints at once and every open page follows.
2. **Colour-blind friendly or terminal colours**: pick the daltonized or ANSI pair beside the default pair.
3. **From the command line or an agent**: enable the plugin, then `notre config set web.theme '{"mode":"dark","name":"notreclaude-dark"}'`.
