---
readme: apps/web/README.md
screenshots: apps/web/artifacts/pwa-desktop-light-01-offline.png, apps/web/artifacts/pwa-phone-dark-02-install.png
---

Web UI settings shared by every browser of the installation, such as the theme, so the laptop and the phone look the same.

## Use cases

1. **Pick dark or light once**: set the theme from Settings or `notre config set web.theme`; every browser of the installation follows it.
2. **Install the web UI on a phone**: the web app is a PWA; the settings travel with the installation, not the device.
3. **Read on a phone at night**: set dark mode once from the laptop; the phone's installed web app opens dark too, because the setting belongs to the installation.

## Key settings

1. `web.theme`: `{ mode, name }` — `system` (follow the OS), `light` or `dark`, plus a built-in theme (graphite, warm, high contrast); a change reaches every open page.
