---
readme: plugins/device-cockpit/README.md
screenshots: plugins/device-cockpit/artifacts/panel-desktop.png, plugins/device-cockpit/artifacts/panel-phone.png
---

iOS Simulators, Android emulators and connected Android phones beside a thread, live and touchable, for you and for agents you allow. It downloads its outside tools only after you agree in Device setup, and agents get device tools only when agent access is also on.

## Use cases

1. **Watch and touch a simulator beside its thread**: open Device in a thread header, press Start or Open, then tap, type, rotate, change appearance or take a screenshot on the live picture.
2. **Keep a device over the conversation**: choose Float device over chat to drag and resize a live preview that remembers its place for the tab.
3. **Let an agent check a mobile app**: turn on Allow agent control in setup (and the project's switch in Settings › Devices), then the agent lists, opens, screenshots and drives the device through its bound command.

## Key settings

Device Cockpit keeps its settings in Settings › Devices (`Use devices`, `Agents can use devices`, per-project choices and `Auto-show floating preview`), stored in the plugin's own data folder rather than in `config.schema`.
