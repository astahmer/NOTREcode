import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import type { AccountView, DetectedLogin } from '../src/contracts.ts'
import type { FleetMachine, FleetPlan, HarnessUpdatePlan, HarnessUpdateTarget } from '../src/harness.ts'

/**
 * Settings › Harnesses as scenes (`plugins/ai-accounts/src/ui/harnesses.ts`): no harness CLI on the machine, the first
 * read in flight, the read a browser with no grant gets refused (the panel's empty shape with the owner's command), and a
 * machine with a CLI to update, one up to date, one Nix owns and one missing, beside an enrolled worker. A scene answers
 * `harness.updatePlan` and `harness.fleetPlan` with the outputs they send, so the screenshot runner renders the same
 * values through the real component. `ai-accounts-loading-harnesses` declares no fixture: its read never settles.
 *
 * The `-status` scenes are the status bar's account chips (`src/ui/status.ts`): three signed-in accounts with a known
 * quota, one of them nearly spent, as `accounts.list` and `accounts.refresh` answer them. Resets are left unread so the
 * capture does not move with the clock.
 *
 * The `-accounts` scenes are Settings › Accounts (`src/ui/settings-accounts.ts`): nothing found and nothing stored, the
 * first read in flight, a detection that failed, and one signed-in account beside a login it offers to add, on a desktop
 * and a phone. They answer `accounts.detect` and `accounts.list`; every path is synthetic and no scene answers a write.
 */

const target = (patch: Partial<HarnessUpdateTarget> & Pick<HarnessUpdateTarget, 'provider'>): HarnessUpdateTarget => ({
  executable: patch.provider,
  resolvedPath: `/usr/local/bin/${patch.provider}`,
  realPath: `/usr/local/lib/node_modules/${patch.provider}`,
  installOwner: 'npm',
  state: 'ready',
  fromVersion: '2.1.314',
  targetVersion: '2.1.400',
  channel: 'registry latest',
  manager: 'npm',
  argv: ['/usr/local/bin/npm', 'install', '--global', '--ignore-scripts', `${patch.provider}@2.1.400`],
  effects: `Replaces the ${patch.provider} package inside /usr/local with 2.1.400 through npm; lifecycle scripts do not run.`,
  rollback: `npm install --global --ignore-scripts ${patch.provider}@2.1.314`,
  lockKey: '/usr/local',
  fingerprint: `fp-${patch.provider}`,
  hint: `Runs \`npm install\`, then re-reads ${patch.provider} to prove the version changed.`,
  ...patch,
})

const planOf = (targets: ReadonlyArray<HarnessUpdateTarget>): HarnessUpdatePlan => ({
  planId: 'plan-1',
  createdAt: 0,
  expiresAt: 600_000,
  targets,
  summary: {
    ready: targets.filter(each => each.state === 'ready').length,
    current: targets.filter(each => each.state === 'current').length,
    manual: targets.filter(each => each.state === 'manual').length,
    missing: targets.filter(each => each.state === 'missing').length,
  },
})

const fleetOf = (machines: ReadonlyArray<FleetMachine>): FleetPlan => ({
  planId: 'fleet-plan-1',
  createdAt: 0,
  expiresAt: 600_000,
  providers: null,
  targetVersion: null,
  machines,
  summary: { machines: machines.length, ready: machines.filter(machine => machine.state === 'ready').length },
})

const absent = (provider: HarnessUpdateTarget['provider']) =>
  target({
    provider,
    state: 'missing',
    installOwner: 'manual',
    resolvedPath: null,
    realPath: null,
    channel: null,
    manager: null,
    fromVersion: null,
    targetVersion: null,
    argv: [],
    lockKey: null,
    hint: `Install the ${provider} CLI, then press Check for updates.`,
  })

const machine: HarnessUpdateTarget[] = [
  target({ provider: 'claude' }),
  target({ provider: 'codex', fromVersion: '0.160.0', targetVersion: '0.160.0', state: 'current', argv: [] }),
  target({
    provider: 'opencode',
    installOwner: 'nix',
    state: 'manual',
    targetVersion: null,
    argv: [],
    lockKey: null,
    hint: 'The executable resolves inside the Nix store, which notrecode never modifies: change the flake input that installs it, run `nixapply`, then re-read.',
  }),
  absent('gemini'),
]

const worker: FleetMachine = {
  peerId: 'build-box',
  kind: 'worker',
  principal: 'installation:coordinator',
  machineId: 'build-box-machine',
  reachable: true,
  grant: 'valid',
  state: 'ready',
  planId: 'build-box-plan',
  targets: [target({ provider: 'claude' })],
  summary: { ready: 1, current: 0, manual: 0, missing: 0 },
  hint: '1 CLI on build-box can be updated by its own installer.',
}

const ok = <A>(output: A) => ({ ok: true as const, output })

const readAt = 1_767_225_600_000

const account = (fields: {
  readonly id: string
  readonly kind: AccountView['account']['kind']
  readonly name: string
  readonly plan: string
  readonly windows: ReadonlyArray<{ readonly id: string; readonly label: string; readonly kind: 'session' | 'weekly'; readonly usedPercent: number }>
}) =>
  ({
    account: {
      id: fields.id,
      kind: fields.kind,
      displayName: fields.name,
      host: 'local',
      profileDir: `/home/pat/.notrecode/accounts/${fields.id}`,
      secret: null,
      provider: null,
      enabled: true,
      priority: 0,
      labels: [],
      allowExtraUsage: false,
      createdAt: readAt,
    },
    auth: { account: fields.id, state: 'authenticated', method: 'subscription', detail: 'Signed in.', plan: fields.plan, checkedAt: readAt },
    readDueAt: null,
    quota: {
      account: fields.id,
      state: 'known',
      windows: fields.windows.map(window => ({ ...window, resetsAt: null, windowMinutes: window.kind === 'session' ? 300 : 10_080 })),
      extraUsage: null,
      plan: fields.plan,
      exhausted: false,
      exhaustedUntil: null,
      remainingPercent: 100 - Math.max(...fields.windows.map(window => window.usedPercent)),
      reason: null,
      checkedAt: readAt,
    },
  }) satisfies AccountView

/** Claude for work nearly spent this session, a personal Codex and a second Codex with room. */
const accounts = [
  account({
    id: 'claude-work',
    kind: 'claude',
    name: 'Claude Work',
    plan: 'max',
    windows: [{ id: 'five_hour', label: 'Session', kind: 'session', usedPercent: 86 }],
  }),
  account({
    id: 'codex-pat',
    kind: 'codex',
    name: 'Codex Pat',
    plan: 'plus',
    windows: [{ id: 'primary', label: 'Session', kind: 'session', usedPercent: 34 }],
  }),
  account({
    id: 'codex-team',
    kind: 'codex',
    name: 'Codex Team',
    plan: 'team',
    windows: [{ id: 'secondary', label: 'Weekly', kind: 'weekly', usedPercent: 12 }],
  }),
]

const chips = [
  { operation: 'accounts.list', reply: ok(accounts) },
  { operation: 'accounts.refresh', reply: ok(accounts) },
  { operation: 'accounts.working', reply: ok([{ account: 'claude-work', threads: ['thr_1'] }]) },
]

/** A login found on this machine that no account uses yet: adding it is what the populated scene offers. */
const adoptable: DetectedLogin = {
  kind: 'codex',
  profileDir: '/home/sandbox/.codex',
  adoptable: true,
  account: null,
  hint: 'Add it to route Codex turns through this login.',
}

/** `accounts.detect`'s answer: the logins found, and how many of them no account uses yet. */
const detected = (logins: ReadonlyArray<DetectedLogin>) => {
  const pending = logins.filter(login => login.adoptable && login.account === null).length
  return {
    operation: 'accounts.detect',
    reply: ok({ logins, pending, adopted: logins.filter(login => login.account !== null).length, settled: pending === 0 }),
  }
}

const found = [detected([adoptable]), { operation: 'accounts.list', reply: ok(accounts.slice(0, 1)) }]

const refusal =
  'no grant on this machine covers web-dev: it can neither read nor update the CLIs here. — Its owner grants it here: `notre harness grant --recipient web-dev --yes` on this machine, then retry.'

export default defineScenes({
  plugin: 'ai-accounts',
  scenes: [
    {
      id: 'ai-accounts-empty-harnesses',
      label: 'No harness CLI on this machine',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'harness.updatePlan', reply: ok(planOf([absent('claude'), absent('codex')])) },
        { operation: 'harness.fleetPlan', reply: ok(fleetOf([])) },
      ],
    },
    { id: 'ai-accounts-loading-harnesses', label: 'Reading the CLI versions', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'ai-accounts-error-harnesses',
      label: 'A browser with no grant: the owner’s command to copy, and Check again',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'harness.updatePlan', reply: { ok: false, error: refusal } },
        { operation: 'harness.fleetPlan', reply: { ok: false, error: refusal } },
      ],
    },
    {
      id: 'ai-accounts-populated-harnesses',
      label: 'One CLI to update, one current, one Nix owns, one missing, and an enrolled worker',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'harness.updatePlan', reply: ok(planOf(machine)) },
        { operation: 'harness.fleetPlan', reply: ok(fleetOf([worker])) },
      ],
    },
    {
      id: 'ai-accounts-populated-status',
      label: 'The status bar: three accounts, one nearly spent this session',
      state: 'populated',
      viewport: 'desktop',
      fixtures: chips,
    },
    { id: 'ai-accounts-phone-status', label: 'The account chips on a phone', state: 'phone', viewport: 'phone', fixtures: chips },
    {
      id: 'ai-accounts-empty-accounts',
      label: 'No login found and no account yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [detected([]), { operation: 'accounts.list', reply: ok([]) }],
    },
    // No fixture on purpose: `accounts.detect` never settles, so the scene shows the first read in flight.
    { id: 'ai-accounts-loading-accounts', label: 'Reading the logins on this machine', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'ai-accounts-error-accounts',
      label: 'The detection failed, so the section names why',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'accounts.detect',
          reply: { ok: false, error: 'AccountCliFailure: the claude CLI answered nothing within 5 s — run `claude auth status` by hand' },
        },
        { operation: 'accounts.list', reply: ok([]) },
      ],
    },
    { id: 'ai-accounts-populated-accounts', label: 'One signed-in account, and one login to add', state: 'populated', viewport: 'desktop', fixtures: found },
    { id: 'ai-accounts-phone-accounts', label: 'An account and a login to add on a phone', state: 'phone', viewport: 'phone', fixtures: found },
    {
      id: 'ai-accounts-phone-harnesses',
      label: 'The refused read on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'harness.updatePlan', reply: { ok: false, error: refusal } },
        { operation: 'harness.fleetPlan', reply: { ok: false, error: refusal } },
      ],
    },
  ],
})
