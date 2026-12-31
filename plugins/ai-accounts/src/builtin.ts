import { AiAccountsOptions } from './options.ts'

/**
 * The `ai-accounts` built-in entry, as data: several accounts per provider through the official CLIs. Off by default
 * (`notre setup` and the commands that route turns enable it); its onboarding step adopts the CLI logins already on
 * this machine.
 */
export const aiAccountsBuiltin = {
  id: 'ai-accounts',
  description: 'AI accounts: Claude Code, Codex, OpenCode and Copilot sign-ins (one CLI profile each) and API keys, routed per turn (accounts.*).',
  enabledByDefault: false,
  config: AiAccountsOptions,
  // What a person decides: which models a provider's accounts may run (`cli.<kind>.only`) changes what every account of
  // it offers and what a turn may run there, and a person is the one asked about it.
  personSettings: ['enabled', 'cli', 'maximumReadingAgeMs'],
  // What the status bar, the limit card and the quota ring draw, as values: one `config.values` for the page.
  pageSettings: ['agents', 'limitCard', 'quotaRing', 'statusBar', 'statusBarOff', 'usageHidden'],
  personAsks: {
    cli: 'Ask for it with accounts.models.allow: the provider, the models before and after, and which accounts follow the change are on a card, and the person answers there.',
  },
  manifest: {
    area: 'models' as const,
    tags: ['agents', 'security'] as const,
    name: 'AI accounts',
    capabilities: { operations: ['accounts.*', 'harness.*', 'releases.*'], permissions: ['fs' as const, 'process' as const] },
    onboarding: [
      {
        // First, like Raycast's import from the launcher you used before (plans/work/marketplace-plan.md D10): the
        // accounts someone already signed in to DSH come over on the same CLI homes, with no second sign-in.
        id: 'import-dsh',
        title: 'Bring your accounts over from DSH',
        hint: 'Each DSH account becomes a notrecode account on the same official CLI home or secret: nothing is copied and nothing signs in again. No DSH on this machine? Skip this step.',
        // Done when the preview has no account left to attach: an imported row reads as held, not as one to import.
        check: { operation: 'accounts.importFrom', input: { source: 'dsh' }, path: 'counts.home', anyOf: [0], personOnly: true },
        action: { operation: 'accounts.importFrom', input: { source: 'dsh', apply: true }, label: 'Import from DSH' },
        command: 'notre accounts import-from dsh --apply',
        optional: true,
        // Creating accounts is the owner's decision: unattended setup leaves it, like adopting a login.
        unattended: 'leave' as const,
      },
      {
        id: 'adopt-logins',
        title: 'Use the CLI sign-ins already on this machine',
        // One hint for both states: it may not claim a profile exists before the check looked, and on a machine with
        // none it says what to do instead.
        hint: 'Adopt a Claude Code, Codex, OpenCode, Copilot or Vibe sign-in as an account: notrecode runs the official CLI on its own profile and never reads its tokens. If none is listed, sign in to one of those CLIs, then check again.',
        // Done once any detected login has an account: `adopted` counts them, so the second login adopted counts too.
        check: { operation: 'accounts.detect', path: 'adopted' },
        action: { operation: 'accounts.adopt', input: {}, label: 'Adopt sign-ins' },
        command: 'notre accounts adopt',
        optional: true,
      },
      {
        // Dogfooding F7: an adopted subscription runs turns only as its CLI's agent, and no runtime was loaded.
        id: 'agent-runtimes',
        title: 'Enable the agent CLI of your signed-in subscription',
        hint: 'A signed-in Claude Code or Codex account runs turns only through its official CLI, as the `claude-code` or `codex` agent: turn on their agent CLIs.',
        // Done when no signed-in subscription waits for a runtime (`runtimesMissing` empty) or models are not loaded.
        check: { operation: 'models.recommend', path: 'runtimesMissing', anyOf: [[], null] },
        action: { operation: 'plugins.enable', input: { id: 'agent-runtimes' }, label: 'Enable the agent CLIs' },
        command: 'notre plugins enable agent-runtimes',
        optional: true,
      },
    ],
  },
  /** A CLI release, a relayed device login and a sign-in that ends, declared here so the center accepts them and Notification rules names them. */
  notificationKinds: async () => {
    const [updates, logins, ends] = await Promise.all([
      import('./notification.ts'),
      import('./device-login-notification.ts'),
      import('./sign-in-end-notice.ts'),
    ])
    return [...updates.harnessNotificationKinds, ...logins.deviceLoginNotificationKinds, ...ends.signInEndNotificationKinds]
  },
  load: async (config: AiAccountsOptions) => {
    const { aiAccountsEntryPlugins } = await import('./builtin-plugins.ts')
    return aiAccountsEntryPlugins(config)
  },
}
