# @notrecode/device-cockpit

iOS Simulators and Android devices beside a thread, live and touchable, for you and for agents you allow. It lists the
simulators, emulators and connected Android phones of a thread, opens a device in a live panel with touch control and a
tools panel, can float the device over the conversation, and gives agents a set of device tools when you turn that on.

Off by default (`plugins.builtin.device-cockpit.enabled`, `notre plugins enable device-cockpit`): it downloads and runs
outside tools and spends machine time (`npm`, `expo-device-hub`, `agent-device`, `xcrun`, `adb` and the Android phone
helper). Turning it on only loads the plugin: nothing is downloaded and no process starts until you agree in Device
setup, and agents get no device tool until **Agents can use devices** is turned on too.

## What it gives

- **A live device beside a thread.** Open a thread and press **Device** to see its iOS Simulators, Android emulators and
  connected Android phones. Press **Start** or **Open** to show a live screen with controls: Home, Back and Recents
  (Android), rotate, appearance, text size, screenshot download, 3D or flat view, and **Tools** for apps, URLs,
  accessibility frames, location, permissions, push notifications (iOS) and the event log (iOS). Tap, long-press, drag
  and scroll on the picture and type with your keyboard. **Stop** powers off a virtual device and **Stop all devices**
  powers off all running virtual devices.
- **A floating device.** Choose **Float device over chat** in the device menu to keep the device over the conversation;
  **Device** in the thread header docks it back. Drag the bar above the picture to move it, drag its edges to resize it,
  and hover to show its buttons. Its place and open device are kept for the browser tab until you close the device.
- **Agents that use devices.** Turn on **Allow agent control** in the **Agent access** setup step (off by default), or
  **Agents can use devices** in **Settings › Devices**. Each project gets its own switch under **Per project**, which
  overrides the global one. Agents can list, open, screenshot and close devices, launch apps, tap, type, change settings,
  snapshot and record the screen. Where the thread's approval mode asks, a person is asked before an agent opens a device
  and before it powers one off. **Agents can use devices** is not a security lock: an agent with a free shell on this
  machine can get around it.

The device hub runs on this machine only. After the downloads below, the plugin itself sends nothing to other servers;
the only outside requests are those tool downloads and, when an agent first uses an iOS Simulator, its helper, whose
checksum is checked.

## What you need on the machine

- **For iOS Simulators:** macOS with Xcode and at least one installed iOS Simulator runtime (Xcode Settings →
  Components).
- **For Android emulators:** the Android SDK with Platform-Tools and the Emulator, at least one virtual device, and
  `ffmpeg` with libx264. The SDK is found through `ANDROID_HOME` or `ANDROID_SDK_ROOT`, the default Android SDK folder
  of this user, or beside `adb` on `PATH`; `ffmpeg` is found on `PATH`, in `/opt/homebrew/bin` or `/usr/local/bin`, or
  through `SERVE_EMU_FFMPEG`.
- **For Android phones:** the Android SDK Platform-Tools (`adb`), USB debugging on the phone, and the Android phone
  helper that setup offers when a phone is connected and the hub is on.
- **To install the device hub and agent tools:** Node.js 24 with `npm` beside `node`, and network access for the first
  downloads.

Devices stay off until you turn them on in setup, and each download asks before it starts. The **Set up devices** dialog
has three steps: **Device hub**, **Simulators** and **Agent access**.

## What is downloaded, when and from where

Nothing is downloaded and no process starts before you agree in Device setup or turn on agent access. Each download
shows its package, source, size and destination before the **Download and install** button.

| Tool                                   | Version | Source                                                                           | Licence    | Size as the code states it | Folder under the data folder                                                        | What starts it                                                                                                          |
| -------------------------------------- | ------- | -------------------------------------------------------------------------------- | ---------- | -------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `expo-device-hub`                      | 0.26.1  | `https://registry.npmjs.org/expo-device-hub/-/expo-device-hub-0.26.1.tgz`        | MIT        | 39,185,346 bytes           | `tools/expo-device-hub-0.26.1`                                                      | **Download and install** in the **Device hub** setup step                                                               |
| `agent-device`                         | 0.22.0  | `https://registry.npmjs.org/agent-device/-/agent-device-0.22.0.tgz`              | MIT        | 5,428,822 bytes            | `tools/agent-device-0.22.0`                                                         | **Download and install** in the **Agent access** setup step, after **Allow agent control**                              |
| Android phone helper (`scrcpy-server`) | 4.0     | `https://github.com/Genymobile/scrcpy/releases/download/v4.0/scrcpy-server-v4.0` | Apache-2.0 | 732,226 bytes              | `tools/expo-device-hub-0.26.1/node_modules/expo-device-hub/vendor/serve-emu/vendor` | **Download and install** in the **Simulators** setup step, offered when an Android phone is connected and the hub is on |

The two npm packages install with their pinned lock files through `npm ci --ignore-scripts --no-audit --no-fund`; the
Android phone helper is downloaded directly and its SHA-256 is checked against the recorded
`84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a` — a mismatch deletes it and stops the install. The
iOS helper that `agent-device` fetches when an agent first uses an iOS Simulator
(`agent-device-ios-local-runner-0.22.0.tar.gz`) also has its SHA-256 checked against the recorded value; a mismatch
stops the download and nothing from it is used.

## What is written where

Everything Device Cockpit saves stays in `<NOTRECODE_HOME>/plugins/device-cockpit/data` (usually
`~/.notrecode/plugins/device-cockpit/data`):

- `tools/` — the downloaded tools, their `expo-device-hub-0.26.1` and `agent-device-0.22.0` folders, and the Android
  phone helper inside the hub's `vendor/serve-emu/vendor` folder. Staging folders under `tools/` are temporary and removed
  after each install.
- `npm-home/` and `npm-cache/` — the private npm home and cache used when installing the two npm tools.
- `settings/settings.json` — Device Cockpit settings, written atomically (an unreadable file is treated as off).
- `hub/` — the device hub's own state (`state/`, `serve-sim/`), its `process.json` record, its `argent-empty.log` log and,
  when an emulator refuses `-no-metrics`, the small SDK shim it uses.
- `agent/` — `agent-device`'s daemon state (`agent-device/`), its `claims/` and per-session private launchers and configs
  (`targets/`), `owner.json` (the process that controls the agent tools; a service takes over when that process has
  ended), the short-lived `owner.claim` it uses to take over, and the iOS helper guard, receipt and refusal files
  (`ios-helper-guard.mjs`, `ios-helper-received.json`, `ios-helper-refused.txt`).

The floating preview's place and open device are kept in the browser tab (`sessionStorage`), never in a file. **Save
screenshot** downloads the PNG through your browser; a screenshot an agent takes is stored by NOTREcode as an artifact and
is given to that agent, so it goes to that agent's model provider.

## Turn it off and remove it

In **Settings › Devices**, turn off **Use devices**: live streams close, the device hub stops, agent access is turned
off, allowed projects are cleared (refused ones stay), and the devices keep running until you press **Stop** or **Stop
all devices** in the Device panel, or turn the whole plugin off with `notre plugins disable device-cockpit`.

To remove everything: turn the plugin off, stop any simulator or emulator you started, close the tabs that held a floating
preview, and delete `<NOTRECODE_HOME>/plugins/device-cockpit/data`. That folder holds every downloaded tool, the settings,
the logs and the daemon state; nothing else is kept on disk.

## Limits

The automated checks use fixtures. Real Android hardware, real Linux devices, real simulators, downloads from the
upstream servers and the single-file binary remain unverified.

Review sampled the hub and device services, launchers, handlers, platform adapters, live transport, UI, tests,
budgets and generated lists. It did not cover every rendering path, 3D calculation, input mapping, fixture,
generated row or upstream dependency source file.

- Typing on an iOS Simulator is mapped for French and US keyboard layouts; other layouts send physical key positions, and
  a layout change needs the device opened again.
- Android emulators need `ffmpeg` with libx264 for live view; Android phones need the Android phone helper for live view and
  input.
- The event log is iOS only.
- After installing or updating the Android SDK or `ffmpeg` while devices are on, turn **Use devices** off in **Settings**
  and press **Device** again: setup returns at **Device hub**, the hub reads them again, and you must also turn **Allow
  agent control** and your allowed projects back on.
- The first time an agent uses an iOS Simulator, its helper is prepared and can take a few minutes.
- Closing the whole right panel does not float the device; press **Float device over chat** in the device menu first.
- On a page opened over plain HTTP from another machine, Android shows no live picture; use HTTPS or this machine.
- 3D view needs WebGL, which nearly every browser has, and is off while accessibility frames are shown.
- Installing the device hub and the agent tools needs `npm` beside the `node` that runs NOTREcode: setup looks for `npm` in the same folder as the running program and starts the hub with that program as Node. With the single-file `notre` binary they are not found; run NOTREcode with Node for this plugin.
- Taking agent access away from one project ends the agent commands running in every project.
- After the plugin is reloaded while the hub runs, the device list may stay empty until you refresh it.
- A viewer on a very slow connection falls behind the live picture instead of skipping frames, then reconnects.
- **Agents can use devices** is not a security lock: an agent with a free shell on this machine can get around it.
