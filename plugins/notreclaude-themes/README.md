# @notrecode/notreclaude-themes

The six themes of the NOTREclaude pack, as `Theme` UI contributions the web UI offers in Settings › Appearance next to
the built-in and `plugins/themes` ones: **Dark**, **Light**, **Dark, colour-blind friendly**, **Light, colour-blind
friendly**, **Dark, terminal colours** and **Light, terminal colours** (`notreclaude-dark`, `notreclaude-light`,
`notreclaude-daltonized-dark`, `notreclaude-daltonized-light`, `notreclaude-ansi-dark`, `notreclaude-ansi-light`).

Off by default: the NOTREclaude pack turns it on and picks `notreclaude-dark`. Turning it off leaves the built-in themes
(golden rule 1). It adds no operation and loads no code: a theme is data mapped through `@notrecode/design/theme`, which
places its seventeen colour roles on NOTREcode's semantic colors and fits every text role to WCAG AA (4.5:1 for text,
3:1 for the focus ring and field and selection edges).

## Where the colours come from

**The values are our own.** Claude Code is all rights reserved (© Anthropic PBC, Commercial Terms), so nothing was
extracted from its binary, npm package or repository — no colour values, strings, images or other assets
([plans/work/notreclaude.md](../../plans/work/notreclaude.md) C3). The colours in `src/catalog.ts` were picked to read
like the product's `/theme` choices: near-black and off-white grounds, quiet greys and one warm terracotta-orange
accent, with green and red diff roles. The daltonized pair swaps the green/red diff roles for blue/orange; the ANSI pair
uses the standard 16 ANSI colours (VS Code's default terminal palette) for its text, accent and diff roles. Each theme's
`provenance` says so.

The plugin is unofficial and is not affiliated with or endorsed by Anthropic. It carries no Anthropic logo or mark;
"Claude" is a trademark of Anthropic.

## Terminal

These are **web UI themes** (`Theme` contributions read through `ui.contributions`). The terminal TUI draws from its
own built-in design tokens (`@notrecode/design/tokens`, `apps/tui/src/app/theme.ts`) and does not read contributed
themes yet; that remains a gap recorded with the plan's audit.

## Tests

`pnpm exec vitest run plugins/notreclaude-themes/test` — the six themes register in a real kernel, each declares one
scheme, their ids collide with neither the built-in themes nor `plugins/themes`, and every text, ring, field and
selection pair passes the design package's WCAG AA floors. Screenshots of Settings › Appearance and a thread in
`notreclaude-dark` live in `artifacts/` and are named in `features.json`.
