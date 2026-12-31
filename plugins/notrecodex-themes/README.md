# @notrecode/notrecodex-themes

The Codex palette as a `Theme` UI contribution for the NOTREcodex pack. Off by default: the NOTREcodex pack turns the
plugin on (`plugins.builtin.notrecodex-themes.enabled: true`) and selects the palette with
`web.theme: { mode: "dark", name: "codex" }`. Turning the plugin off leaves the built-in themes and every other plugin's
themes, as a `Theme` contribution is only data.

The palette is one plain document in `palettes/codex.json`, decoded by `PaletteDocument` and mapped by the generic
`loadPaletteThemes` loader from `@notrecode/notret3-themes/palette` onto NOTREcode's seventeen theme roles. It carries a
dark scheme and a light `variants.light` scheme, plus the dark syntax token colours. The id is `codex`, the title is
Codex.

## Colours and provenance

Codex's TUI draws most text in the terminal's own colours and takes its adaptive default syntax theme from the terminal
background: Catppuccin Mocha on a dark background, Catppuccin Latte on a light one
(`codex-rs/tui/src/render/highlight.rs`, `adaptive_default_theme_selection`). Its fixed UI colours are the accent
`#63a8f8` on dark and `#1c64c8` on light (`UI_ACCENT`/`LIGHT_BG_ACCENT_RGB` in `codex-rs/tui/src/style.rs`), the light
selection fill `#a4cdfb` (`CHATGPT_BLUE_100`), and the muted warning `#c4a767` on dark and `#8b6214` on light
(`warning_notice_style_for`). The prompt fills are Codex's blends over the terminal background: white at 12 % on dark
(`#393947` over Mocha's base) and black at 4 % on light (`#e5e7eb` over Latte's base).

The document is taken from:

- openai/codex `cfbdbdcc4a6308425c91e70d30fca332f1bdd530` (2026-12-28), Apache-2.0: the fixed UI colours above and the
  adaptive default theme selection (the local codex checkout is not in `~/.references`; the same commit was read from
  the parent thread's reference checkout and verified against GitHub raw files);
- Catppuccin Mocha and Latte (the two themes Codex picks by default, as bundled in two-face 0.5.1 / bat), MIT: the base
  palette colours (`#1e1e2e`/`#cdd6f4` and `#eff1f5`/`#4c4f69`), syntax colours and washes.

No OpenAI or Codex logo, app icon or artwork is taken; only the colour values described above. Full licence texts and
the Codex notice are in [NOTICE.md](NOTICE.md) and the two `LICENSE-*` files beside it.

## Test

```sh
pnpm exec vitest run plugins/notrecodex-themes
```
