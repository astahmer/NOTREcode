---
readme: plugins/docklayout/README.md
screenshots: apps/web/artifacts/shell-desktop-02-thread-in-sidebar.png, apps/web/artifacts/shell-desktop-04-right-sidebar.png, apps/web/artifacts/web-keyboard/sheet-phone.png
recordings: apps/cli/artifacts/docklayout-presets.txt
---

Dockable panel layouts for the web UI, per device, with named presets saved by the user, plus the panel kinds and slot items plugins contribute.

## Use cases

1. **Arrange your workbench**: split, drag and resize panels; the layout is saved per device, so the laptop and the phone keep their own.
2. **Switch layouts by task**: save a "review" preset and a "chat" preset (`docklayout.presets.save`, the web layout menu) and switch with one command or one click from any device.
3. **Keep a setup across devices**: presets are stored on the installation, not in one browser, so `notre docklayout presets list` shows every named layout you saved.
