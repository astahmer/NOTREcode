# Device tool packages

These package manifests and lock files are copied into a private staging folder and installed with
`npm ci --ignore-scripts --no-audit --no-fund` (no retries) after the person confirms install in the Device panel.

## Received integrity values (registry and release, 2026-12-28)

- `expo-device-hub@0.26.1` — `https://registry.npmjs.org/expo-device-hub/-/expo-device-hub-0.26.1.tgz`
  - sha512: `sha512-TpGCGXt8iOpAI0JJ1kiMGiYjy9pc06LrytZDJx+toQF7qy/utTGUblCUgr5wLr8PN11fQ7c9ZSQzMqP5Ff7OOg==`
  - unpacked size from registry: 39,185,346 bytes
- `agent-device@0.22.0` — `https://registry.npmjs.org/agent-device/-/agent-device-0.22.0.tgz`
  - sha512: `sha512-NFcWfsypSHlH1uZ7AejwtC5RLzmYTHyvPoqNezdgr5ONB/tie5ZeFni8Di5ZXkKSMf0EegM8BnjkcUercghngg==`
  - unpacked size from registry: 5,428,822 bytes
- `scrcpy-server-v4.0` — `https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0`
  - sha256: `84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a`
  - size: 732,226 bytes
  - checksum source: the scrcpy project's own published
    `https://github.com/Genymobile/scrcpy/releases/download/v4.0/SHA256SUMS.txt` (with its detached `SHA256SUMS.txt.asc`).

The hub and agent lock files pin their whole dependency tree with integrity values and are installed as complete
trees; the Android phone helper is never fetched by the hub. It is downloaded only by our tool installer after its own
consent, checked against the fixed sha256 above, and put at the exact path the hub's vendored serve-emu reads:
`tools/expo-device-hub-0.26.1/node_modules/expo-device-hub/vendor/serve-emu/vendor/scrcpy-server-v4.0`.
