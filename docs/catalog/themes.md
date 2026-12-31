---
readme: plugins/themes/README.md
---

Every theme of the owner's DSH plugins for the web UI: Neutral, Slate blue, Moss, Warm contrast, Dracula with Alucard, and the gallery themes with a picture behind the thread (Koi Pond, Koi Mosaic, Night Reef, Aurora…). Each is a `Theme` UI contribution whose text holds WCAG AA; Settings › Appearance offers them as cards with a light | dark preview. On by default; it adds no operation, and a theme's picture loads only while that theme shows.

## Use cases

1. **A different look**: Settings › Appearance, pick a card; the page repaints at once and every open page follows.
2. **From the command line or an agent**: `notre config set web.theme '{"mode":"dark","name":"night-reef"}'`.
3. **A moving picture**: turn on Motion in Settings › Appearance (`web.theme.motion`); a system that asks for reduced motion keeps it still.
