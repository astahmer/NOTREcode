---
readme: plugins/notret3-themes/README.md
screenshots: plugins/notret3-themes/artifacts/notret3-themes-01-appearance-desktop.webp, plugins/notret3-themes/artifacts/notret3-themes-01-appearance-phone.webp, plugins/notret3-themes/artifacts/notret3-themes-02-thread-desktop.webp, plugins/notret3-themes/artifacts/notret3-themes-02-thread-phone.webp
---

t3code's default look and its five built-in colour palettes, ported for the NOTREt3 pack: Default, Chat, Grove, Ocean,
Ember and Iris, each with a light and a dark scheme. They are plain palette documents loaded by a generic loader that other packs can reuse for their
own palettes. Each is a `Theme` UI contribution whose text holds WCAG AA; Settings › Appearance offers them as cards with
a light | dark preview. Off by default until the NOTREt3 pack turns it on; it adds no operation, and turning it off
leaves the built-in themes.

## Use cases

1. **The NOTREt3 look**: the pack enables this plugin and picks Default; Settings › Appearance lists the six themes.
2. **Any of the six**: pick Default, Chat, Grove, Ocean, Ember or Iris in Settings › Appearance, light or dark.
3. **From the command line or an agent**: `notre config set web.theme '{"mode":"dark","name":"notret3-ocean"}'`.
