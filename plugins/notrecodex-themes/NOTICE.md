# NOTREcodex palette provenance

- Codex: <https://github.com/openai/codex>, revision `cfbdbdcc4a6308425c91e70d30fca332f1bdd530` (2026-12-28),
  Apache-2.0, Copyright OpenAI. Files read: `codex-rs/tui/src/style.rs` (the fixed UI accent, light accent, light
  selection fill and warning colours, and the user-message/prompt fills),
  `codex-rs/tui/src/render/highlight.rs` (the adaptive default syntax theme: Catppuccin Mocha on a dark terminal,
  Catppuccin Latte on a light one), `codex-rs/tui/src/style.rs` `warning_notice_style_for` for the muted warning. The
  licence is in [LICENSE-APACHE-2.0](LICENSE-APACHE-2.0); Codex's own [NOTICE](#codex-notice) follows below.
- Catppuccin Mocha and Catppuccin Latte: <https://github.com/catppuccin/catppuccin> (as bundled by two-face 0.5.1 and
  bat's theme assets, `catppuccin-bat-sub` @ `ccf194fdc9322d3566a7a178817763434c0dd088`), MIT, Copyright (c) 2021
  Catppuccin; the licence is in [LICENSE-CATPPUCCIN-MIT](LICENSE-CATPPUCCIN-MIT). The palette values come from the two
  `Catppuccin Mocha.tmTheme` and `Catppuccin Latte.tmTheme` files, with the selection/find washes used by the theme
  roles.
- Changes: the colour values are expressed as a plain palette document (`palettes/codex.json`, t3code's minimal palette
  shape) mapped by `@notrecode/notret3-themes/palette` onto NOTREcode's seventeen roles. The dark scheme is the
  document's base appearance and the light scheme is its `variants.light`; the `syntax` record is the dark (Mocha)
  token map. No code, logos, marks or artwork are taken.

## Codex notice

```text
OpenAI Codex
Copyright 2025 OpenAI

This project includes code derived from [Ratatui](https://github.com/ratatui/ratatui), licensed under the MIT license.
Copyright (c) 2016-2022 Florian Dehau
Copyright (c) 2023-2025 The Ratatui Developers
```
