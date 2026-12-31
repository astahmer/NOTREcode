import { Schema } from 'effect'
import { browseVersion } from './version.ts'

const BrowserUseConfig = Schema.Struct({
  sites: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/u))).annotate({
      description:
        'Sites by address, each as `https://example.com`. With “Only listed sites” on, agents use these and no other. Otherwise list an address of your own network here, and agents open it without asking.',
    }),
  ),
  onlyListedSites: Schema.optionalKey(Schema.Boolean).annotate({
    title: 'Only listed sites',
    description: 'Agents use only the sites you list, and none while the list is empty. Off by default: they use every website.',
  }),
  askFirst: Schema.optionalKey(Schema.Boolean).annotate({
    title: 'Ask me first',
    description:
      'Agents ask you before the first page of a thread and before each button, and leave a page with a password, code or card field to you. Off by default.',
  }),
  ownPage: Schema.optionalKey(Schema.Literals(['closed', 'look only', 'everything'])).annotate({
    title: 'NOTREcode pages',
    default: 'look only',
    description:
      'Browser use only. WebMCP keeps its own rules. Closed blocks access. Look only (default) allows reading and scrolling. Everything lets agents approve, deny, answer and send as you when you ask.',
  }),
  tailnetAsPublic: Schema.optionalKey(Schema.Boolean).annotate({
    title: 'Tailscale names are websites',
    default: true,
    description:
      'Agents open a Tailscale name (`*.ts.net`) without asking, like any website. On by default. Any page an agent opens can then reach the devices of your tailnet by name. Switch it off to be asked first, as for this computer and your home network.',
  }),
  command: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description: 'The OpenCode Browse command, when it is not `browse` on the PATH.',
  }),
})
type BrowserUseConfig = typeof BrowserUseConfig.Type

/**
 * The `browser-use` built-in entry, as data (`chrome.*`). Off by default: it reaches every site a person is signed in to.
 * Only a person enables it and changes its settings.
 */
export const browserUseBuiltin = {
  id: 'browser-use',
  description:
    'Lets agents use your own Chrome, on every website, signed in as you, without asking each time. An agent can then also buy, send or delete something in your name. You can stop it at any moment, and the settings can make it ask first or keep it to the sites you list. Works through the OpenCode Browse extension.',
  enabledByDefault: false,
  config: BrowserUseConfig,
  personSettings: ['enabled', 'sites', 'onlyListedSites', 'askFirst', 'tailnetAsPublic', 'ownPage', 'command'],
  manifest: {
    name: 'Browser use',
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['chrome.*'], permissions: ['process'] as const },
    // Every step is the person's own: none installs anything for them, and an unattended setup leaves them all.
    onboarding: [
      {
        id: 'browse',
        title: 'Install OpenCode Browse',
        hint: 'Browse is the program that reaches your Chrome. Press Run to install it in a terminal you can see, or copy the command into your own terminal on the machine Chrome runs on.',
        check: { operation: 'chrome.status', path: 'installed' },
        package: { name: '@opencode/browse', version: browseVersion, bin: 'browse' },
        note: `Only version ${browseVersion} is accepted: it is the one tried with this plugin. If this computer has no package manager, install Node.js from nodejs.org first (it brings npm).`,
        unattended: 'leave' as const,
        firstRun: false,
      },
      {
        id: 'extension',
        title: 'Add its extension to Chrome and pair it',
        hint: 'After this last step, agents can use every website you are signed in to. They can also buy, send or delete in your name without asking. If you want to be asked first, or to allow only some sites, switch that on in Settings, Plugins, Browser use before you pair. To go on, press Run, then follow its two steps in Chrome.',
        check: { operation: 'chrome.status', path: 'connected' },
        command: 'browse install --agent none',
        note: 'The extension itself can read and change every site you open, whatever the settings say. Remove it when you do not use it.',
        unattended: 'leave' as const,
        firstRun: false,
      },
    ],
  },
  notificationKinds: async () => (await import('./notification.ts')).chromeNotificationKinds,
  // Imported lazily: a boot with the entry off never evaluates the plugin.
  load: async (config: BrowserUseConfig) => {
    const { browserUsePlugin } = await import('./plugin.ts')
    return [browserUsePlugin(config)]
  },
}
