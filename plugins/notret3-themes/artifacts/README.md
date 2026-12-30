# NOTREt3 theme screenshots

Captured on a sealed scratch instance (`node verification/src/scratch/main.ts up`, scripted model, no tokens) with
`NOTRECODE_SCREENSHOTS=1`, on the revision whose parent is `rqzvykwq`. Plugin enabled with
`notre plugins enable notret3-themes`; `web.theme` set to `{"mode":"light","name":"notret3-chat"}`; thread
`1eba1882-8128-4b71-8436-c2ee3eacf2b4` ("hello from the NOTREt3 Chat theme") created with `notre -- -p "…"` so the
scripted reply is on screen.

| File                                        | Viewport | Scheme / theme         | Actions                                                                                                                               | `--expect`      |
| ------------------------------------------- | -------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `notret3-themes-01-appearance-desktop.webp` | 1280×800 | light / `notret3-chat` | `--select '#open-settings' --select '[data-theme-name="notret3-chat"]'`                                                               | `Grove`         |
| `notret3-themes-01-appearance-phone.webp`   | 390×844  | light / `notret3-chat` | `--phone-tap More --select '#open-settings' --select '[data-settings-section="general"]' --select '[data-theme-name="notret3-chat"]'` | `Grove`         |
| `notret3-themes-02-thread-desktop.webp`     | 1280×800 | light / `notret3-chat` | `--at '/?thread=1eba1882-8128-4b71-8436-c2ee3eacf2b4'`                                                                                | `Scratch reply` |
| `notret3-themes-02-thread-phone.webp`       | 390×844  | light / `notret3-chat` | `--at '/?thread=1eba1882-8128-4b71-8436-c2ee3eacf2b4'`                                                                                | `Scratch reply` |

The page reported `document.documentElement.dataset.theme = "notret3-chat"`, `--notre-color-bg: #fdf7fd` and
`--notre-color-bg-sidebar: #f2e1f4` after the theme contribution loaded.
