import { deviceCockpitPluginName } from './device-cockpit-identity.ts'
import type { Device, DevicePlatform } from './device-values.ts'
import { shellQuote } from './shell-quote.ts'
import { platformLabel } from './device-values.ts'

export interface AgentOpenGuideInput {
  readonly device: Pick<Device, 'id' | 'name' | 'version' | 'platform' | 'physical'>
  readonly command: string
  readonly leadingWarning?: string
}

const platformNote = (platform: DevicePlatform): string =>
  platform === 'ios'
    ? 'On an iOS simulator, the first use builds an XCTest runner and can take a couple of minutes; later commands are fast.'
    : 'On Android, the snapshot helper installs itself on first use.'

export const agentOpenGuide = (input: AgentOpenGuideInput): string => {
  const command = /^[A-Za-z0-9_./-]+$/u.test(input.command) ? input.command : shellQuote(input.command)
  const label = platformLabel(input.device.platform)
  const lines = [
    `You are driving ${input.device.name} (${input.device.version}) on ${label}. The person is watching this device in the Device panel.`,
    '',
    `Use this exact command, including its full path (a login shell can reset PATH): ${command}`,
    'It is already bound to this device and session. Do not pass platform, udid, serial, config or session flags; the command adds them.',
    '',
    `Start the app with \`${command} open <bundle-or-package-id>\` before snapshots, screenshots or input. Opening an app starts the session and the device; \`device_screenshot\` only looks at the screen. You can list installed apps with \`${command} apps\`.`,
    'To see the picture, open the returned `path` with your image reading tool (Read, view_image); without such a tool, call `artifacts_get` with `{ id }`, the part of the returned `uri` after `artifact:`, and the picture is attached to your next step. In a thread with a folder, a picture written by `' +
      command +
      ' screenshot <file>` must be inside the workspace, or a tool confined to the workspace cannot open it.',
    '',
    'Examples, in the order to reach for them:',
    `- \`${command} open <bundle> --relaunch\` (add \`--metro-port <port>\` when Metro is not on its default port)`,
    `- \`${command} open <bundle> <deep-link-url>\``,
    `- \`${command} snapshot -i\` (accessibility tree with \`@eN\` refs)`,
    `- \`${command} press "@e3" --settle\``,
    `- \`${command} fill "@e5" "text" --settle\``,
    `- \`${command} alert accept\``,
    `- \`${command} settings appearance dark\` (also text size and permission grants)`,
    `- \`${command} screenshot ./shot.png\` (inside the workspace; on iOS, screenshots are 1x points; add \`--pixel-density 3\` for more detail)`,
    `- \`${command} record start --scope device /tmp/run.mp4\`, then \`${command} record stop\``,
    `- \`${command} install <app> <path-to-.app-or-.apk>\``,
    '',
    'Prefer snapshot refs over coordinates. Use the exact command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot, recording, snapshot and input. Do not use `xcrun simctl`, `idb`, `adb`, ssh, or scripts that wrap them for those actions. Those tools stay allowed for builds, installs, code sync, Metro, port forwards, logs, project test runners and tasks agent-device cannot do; come back to this command for UI actions and screenshots so the person can watch.',
    '',
    'Each `device_open` returns its own command, and opening another device does not retarget this one. This command disappears when the device closes or the server restarts. If it is missing, call `device_open` again.',
    '',
    platformNote(input.device.platform),
    '',
    'If a command fails with `DEVICE_IN_USE`, call `device_list` and open another device, or wait for the other thread.',
    '',
    `${deviceCockpitPluginName} stops normal agent use through these tools when Agents can use devices is off or this project is not allowed. It is not a security lock: an agent with a free shell on this computer can get around it.`,
  ]
  const warning = input.leadingWarning?.trim() ?? ''
  return warning === '' ? lines.join('\n') : `${warning}\n\n${lines.join('\n')}`
}
