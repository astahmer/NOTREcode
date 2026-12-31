import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/** Every accounts operation on every channel, moved next to the plugin that owns them (composition wave 6c). */
export const entries: ReadonlyArray<Exposure> = [
  { _tag: 'Internal', operation: 'accounts.announcement', reason: 'Quota guard input. codexResets.status exposes the tracker reading.' },
  { _tag: 'Internal', operation: 'accounts.removed', reason: 'Doctor checks missing declarations against deliberate removals. Only the finding is public.' },
  {
    _tag: 'Tool',
    operation: 'accounts.list',
    // `accounts` is an everyday `notre --help` entry: ai-accounts says so here, on its own exposure.
    cli: { capabilities: ['ai-accounts'], featured: true, server: { orHere: true } },
    completes: {
      fields: ['account'],
      value: 'account.id',
      label: 'account.displayName',
      mark: { kind: 'account.kind', provider: 'account.provider' },
    },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'ACCOUNT', value: '{account.id}' },
        { label: 'KIND', value: '{account.kind}' },
        { label: 'MACHINE', value: '{account.host}' },
        { label: 'ON', value: '{account.enabled|yes:on}{account.enabled|no:off}' },
        { label: 'AUTH', value: '{auth.state|default:unchecked}' },
        { label: 'LEFT', value: '{quota.remainingPercent|default:-}' },
        { label: 'AS OF', value: '{quota.checkedAt|time|default:-}' },
      ],
      empty: 'no accounts; `notre setup` adopts the CLI logins it finds, or add one with `notre accounts add --kind <kind>`.',
      after: [{ status: '[[{@count|unless:0} account(s); `notre accounts status <id>` checks a login, `notre models list` shows which models they serve]]' }],
    },
    // What an orchestrator choosing an account needs on one line: what is left of each plan window, when it comes back.
    brief: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          empty: 'no accounts',
          lines: [
            '{account.id|pad:18} {account.enabled|map:true=on,*=off|pad:3} session [[{left.session.percent}%]]{left.session|missing:-}[[ {left.session.resetsAt|until}]] · week [[{left.week.percent}%]]{left.week|missing:-}[[ {left.week.resetsAt|until}]]{quota.exhausted|yes: · exhausted}[[ · back {quota.exhaustedUntil|until}]] · [[read {quota.checkedAt|ago}]]{quota|missing:never read}',
          ],
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.add',
    // It stores an account and never signs in, so the human answer is the row it added and the next command its live status calls for.
    render: {
      _tag: 'Text',
      lines: ['added {id}\t{kind}\t{host}', '{runtimesEnabled|yes:agent CLIs enabled}', '[[next: {next}]]'],
    },
  },

  { _tag: 'Tool', operation: 'accounts.signIn' },

  {
    _tag: 'Tool',
    operation: 'accounts.status',
    render: {
      _tag: 'Text',
      lines: [
        '{account}\t{state}[[ ({method})]][[ — {detail}]]',
        // Only a signed-in CLI has a sign-in to end; a key is not one.
        '[[{state|map:authenticated=yes,*=|guard}sign in again before {signInEndsAt|time}]]',
        '[[{state|map:authenticated=yes,*=|guard}{method|map:api-key=,github-token=,*=yes|guard}when this sign-in ends: {signInEndsAt|missing:unknown}]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.quota',
    render: {
      _tag: 'Text',
      lines: [
        '{account}\t{state}[[ · {plan}]][[ · {remainingPercent}% left]]{exhausted|yes: · exhausted}[[ until {exhaustedUntil|time}]] · as of {checkedAt|time}[[ — {reason}]]',
        { each: 'windows', lines: ['  {label}: {usedPercent}% used[[ · resets {resetsAt|time}]]'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.quotaHistory',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'readings',
          lines: ['{firstAt|time} → {lastAt|time}', { each: 'windows', lines: ['  {label}: {usedPercent}% used[[ · resets {resetsAt|time}]]'] }],
          empty: 'no quota reading recorded in this window.',
        },
      ],
    },
  },

  {
    _tag: 'View',
    operation: 'accounts.next',
    reason: 'page-only: the quota ring and quota panel read which account the next turn would use; accounts.list names every account on every channel',
  },

  { _tag: 'Tool', operation: 'accounts.enable' },

  { _tag: 'Tool', operation: 'accounts.disable' },

  { _tag: 'Tool', operation: 'accounts.remove', destructive: true },

  { _tag: 'Tool', operation: 'accounts.refresh' },

  {
    _tag: 'Tool',
    operation: 'accounts.detect',
    render: {
      _tag: 'Text',
      lines: [
        { each: 'logins', lines: ['{kind}\t{profileDir} — {hint}'], empty: 'no CLI profiles found; run notre setup to add an account' },
        '[[next: notre accounts adopt ({pending|unless:0} available)]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.adopt',
    render: {
      _tag: 'Text',
      lines: [
        { each: 'adopted', lines: ['adopted {id}\t{kind}'], empty: 'no new logins adopted' },
        { each: 'skipped', lines: ['skipped {profileDir} — {reason}'] },
        '{runtimesEnabled|yes:agent CLIs enabled}',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.mergeHomes',
    render: {
      _tag: 'Text',
      lines: [
        { each: 'groups', lines: ['{profileDir}\tkeeps {kept}\tfolds {folded|join}'], empty: 'every CLI home is one account' },
        '[[folded into the kept ids; {files} config file(s) rewritten{applied|yes:x|guard}{groups|guard}]]',
        '[[next: notre accounts merge-homes --yes{applied|no:x|guard}{groups|guard}]]',
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.update',
    cli: { positional: ['account'] },
    render: {
      _tag: 'Text',
      lines: [
        'updated {id}\t{displayName}\textra usage {allowExtraUsage|yes:on}{allowExtraUsage|no:off}{spendCredit|map:false=\tAPI credit off,*=}{runVibe|map:false=\tVibe off,*=}',
      ],
    },
  },

  { _tag: 'Tool', operation: 'accounts.declare' },

  {
    _tag: 'Tool',
    operation: 'accounts.clearRefusal',
    render: { _tag: 'Text', lines: ['{account.id}\t{account.displayName}\t{auth.state|default:unchecked}'] },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.models.allowed',
    cli: { positional: ['kind'] },
    render: {
      _tag: 'Text',
      lines: [
        '{kind}\t{list|default:every model}\t{counts.allowed} of {counts.offered} offered',
        { each: 'models', lines: ['  {id}\t{allowed|yes:allowed}{allowed|no:not allowed}{offered|yes:}{offered|no:\tno longer offered}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.models.allow',
    cli: { positional: ['kind'] },
    render: {
      _tag: 'Text',
      lines: [
        '{kind}\t{list|default:every model}\t{counts.allowed} of {counts.offered} offered',
        { each: 'models', lines: ['  {id}\t{allowed|yes:allowed}{allowed|no:not allowed}{offered|yes:}{offered|no:\tno longer offered}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.modelSettings',
    render: {
      _tag: 'Text',
      lines: [
        '{account} · {kind}\tinherits provider defaults: {inherit|yes:yes}{inherit|no:no}',
        { each: 'models', lines: ['  {id}\t{shown|yes:shown}{shown|no:hidden}\t{effort|default:auto}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.modelSettings.update',
    render: {
      _tag: 'Text',
      lines: [
        '{account} · {kind}\tinherits provider defaults: {inherit|yes:yes}{inherit|no:no}',
        { each: 'models', lines: ['  {id}\t{shown|yes:shown}{shown|no:hidden}\t{effort|default:auto}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.move',
    render: { _tag: 'Text', lines: [{ each: '', lines: ['{id}\t{kind}\t{displayName}'] }] },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.recovery',
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: ['{account}\t{kind}\t{state}[[ until {until|time}]]\t{hint}'], empty: 'every enabled account is usable right now.' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.thread',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: 'accounts',
          lines: ['{kind}\t{account}{pinned|yes:\t(pinned)}[[\tlast turn ran as {standIn}]]'],
          empty: 'no account has routed this thread yet.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.useForThread',
    render: { _tag: 'Text', lines: ['{thread}\t{kind}\t{account}{pinned|yes:\tpinned}'] },
  },

  {
    _tag: 'Tool',
    operation: 'accounts.working',
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: ['{account}\t{threads|count:} thread(s)\t{threads|join: }'], empty: 'no account is working on a thread right now.' }],
    },
  },

  { _tag: 'Tool', operation: 'accounts.provision.plan' },

  { _tag: 'Tool', operation: 'accounts.provision.approve', destructive: true },

  { _tag: 'Tool', operation: 'accounts.provision.send' },

  { _tag: 'Tool', operation: 'accounts.provision.revoke', destructive: true },

  { _tag: 'Tool', operation: 'accounts.provision.list' },

  {
    _tag: 'Internal',
    operation: 'accounts.provision.receive',
    reason:
      'remote installation seam: the receiving machine accepts a sealed provisioning delivery from its federation transport and writes only to this machine\u2019s secret store',
  },

  { _tag: 'Internal', operation: 'accounts.watch', reason: 'subscription: the account panels follow it to read again; accounts.list is the exposed read' },

  { _tag: 'Internal', operation: 'accounts.markRefused', reason: 'model routing seam: a provider adapter marks an account refused' },

  { _tag: 'Internal', operation: 'accounts.observeRateLimits', reason: 'model routing seam: provider adapters feed observed rate limits' },

  { _tag: 'Internal', operation: 'accounts.rank', reason: 'model routing seam: ranks accounts for one call' },

  { _tag: 'Internal', operation: 'accounts.select', reason: 'model routing seam: picks the account a call runs as' },

  {
    _tag: 'Tool',
    operation: 'harness.versions',
    cli: { capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Table',
      columns: [
        { label: 'CLI', value: '{provider}' },
        { label: 'INSTALLED', value: '{version|default:-} ({installedState})' },
        { label: 'OWNER', value: '{installOwner}' },
        { label: 'LATEST', value: '{latest|default:-} ({latestState}[[, {latestTrust}]][[, {latestCompatibility}]])' },
        { label: 'PATH', value: '{resolvedPath|default:-}' },
      ],
      after: [{ status: 'Use --refresh for public registry metadata; --json shows path evidence, shadowed copies and recovery hints.' }],
    },
  },

  {
    _tag: 'Tool',
    operation: 'harness.installPlan',
    render: {
      _tag: 'Text',
      lines: [
        'plan {planId} (expires {expiresAt|time}): `notre harness install --plan-id {planId} --yes` installs the ready rows.',
        { each: 'targets', lines: ['{provider}\t{state}\t{targetVersion|default:-}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'harness.install',
    destructive: true,
    render: { _tag: 'Text', lines: ['plan {planId}: {outcome}'] },
  },

  {
    _tag: 'Tool',
    operation: 'harness.updateNow',
    destructive: true,
    render: {
      _tag: 'Text',
      lines: ['plan {planId}\tfinished {finishedAt|time}', { each: 'outcomes', lines: ['{provider}\t{state}\t{verifiedVersion|default:-}'] }],
    },
  },

  {
    _tag: 'Internal',
    operation: 'harness.versionTargets',
    reason: 'composition seam: each agent CLI lists the versions a check reads; argv can carry private settings, so it is never exposed as a tool',
  },

  {
    _tag: 'Tool',
    operation: 'harness.updatePlan',
    cli: { path: ['harness', 'plan'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'targets', lines: ['{provider}\t{state}\t{fromVersion|default:-} → {targetVersion|default:-}\t{installOwner}'] },
        { each: 'targets', where: { field: 'state', equals: 'ready' }, lines: ['  {provider}: {hint}'] },
        { each: 'targets', where: { field: 'state', equals: 'manual' }, lines: ['  {provider}: {hint}'] },
        {
          status:
            'plan {planId} (expires {expiresAt|time}): `notre harness update --plan-id {planId} --yes` runs the ready rows; --json shows the exact argv, its effects, how to undo it and what a manual row needs instead.',
        },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'harness.update',
    destructive: true,
    cli: { path: ['harness', 'update'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'outcomes', lines: ['{provider}\t{state}\t{fromVersion|default:-} → {targetVersion|default:-}\tverified {verifiedVersion|default:-}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'failed' }, lines: ['  {provider}: {message} {hint}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'busy' }, lines: ['  {provider}: {hint}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'manual' }, lines: ['  {provider}: {hint}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'harness.grants',
    render: {
      _tag: 'Text',
      lines: [
        { status: 'machine {machineId}' },
        {
          each: 'grants',
          lines: ['{grantId}\t{recipient}\texpires {expiresAt|time}\t{providers|default:every CLI|join:,}[[\trevoked {revokedAt|time}]][[  ({note})]]'],
          empty: 'no machine may ask this installation to update its CLIs; `notre harness grant --recipient <principal> --yes` allows one.',
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'harness.grant', destructive: true },

  { _tag: 'Tool', operation: 'harness.grantRevoke', destructive: true },

  {
    _tag: 'Tool',
    operation: 'harness.peers',
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: ['{peerId}\t{kind}\t{principal}\t{machineId}[[\t{note}]]'],
          empty:
            'no machine is enrolled; `notre harness peer-enroll --url ws://HOST:PORT --token-ref secret:ALIAS` names one this installation may ask to update itself.',
        },
      ],
    },
  },

  { _tag: 'Tool', operation: 'harness.peerEnroll', destructive: true },

  { _tag: 'Tool', operation: 'harness.peerRemove', destructive: true },

  {
    _tag: 'Tool',
    operation: 'harness.receipts',
    render: {
      _tag: 'Text',
      lines: [
        { each: '', lines: ['{receiptId}\t{state}\t{peerId} ({machineId})\t{finishedAt|time}\t{planId}'] },
        { each: 'outcomes', lines: ['  {provider}\t{state}\t{fromVersion|default:-} → {verifiedVersion|default:-}'] },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'harness.fleetPlan',
    cli: { path: ['harness', 'plan', 'fleet'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'machines', lines: ['{peerId}\t{state}\tgrant {grant}\t{summary.ready} ready / {summary.current} current\t{planId|default:-}'] },
        { each: 'machines', where: { field: 'state', equals: 'no-grant' }, lines: ['  {peerId}: {hint}'] },
        { each: 'machines', where: { field: 'state', equals: 'unreachable' }, lines: ['  {peerId}: {hint}'] },
        { status: 'plan {planId} (expires {expiresAt|time}): `notre harness update fleet --plan-id {planId} --yes` asks each ready machine to update itself.' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'harness.fleetUpdate',
    destructive: true,
    cli: { path: ['harness', 'update', 'fleet'], capabilities: ['ai-accounts'] },
    render: {
      _tag: 'Text',
      lines: [
        { each: 'outcomes', lines: ['{peerId}\t{state}\t{message}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'refused' }, lines: ['  {peerId}: {hint}'] },
        { each: 'outcomes', where: { field: 'state', equals: 'unknown-outcome' }, lines: ['  {peerId}: {hint}'] },
        { status: 'batch {batchId}: `notre harness receipts` keeps what every machine did.' },
      ],
    },
  },

  {
    _tag: 'Tool',
    operation: 'releases.verify',
    render: {
      _tag: 'Text',
      lines: [
        { status: '{trusted|yes:trusted}{trusted|no:not trusted}: digest {sums}, attestation {attestation}' },
        { status: '{artifact}: SHA-256 {digest}[[ (SHA256SUMS: {expectedDigest})]]' },
        { status: '{evidence}' },
        { status: '{hint}' },
      ],
    },
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.rateLimits',
    reason: 'agent CLIs report rate limits of a wrapped official CLI; accounts.quota is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.planCheck',
    reason: 'agent CLIs ask it while a wrapped official CLI runs; accounts.quota is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.modelAllowed',
    reason: 'agent CLIs ask it about the model a wrapped official CLI reported; `ai-accounts.cli.<kind>.only` is the exposed setting',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.room',
    reason: 'agent CLIs ask it for the message queue; accounts.quota is the exposed read',
  },

  { _tag: 'Internal', operation: 'agent.external.accountFailed', reason: 'agent CLIs report a refused account; accounts.status is the exposed read' },

  {
    _tag: 'Internal',
    operation: 'peers.accounts.provisionCopy',
    reason: 'call from another installation under its own account-provision grant: copies a sealed provisioning delivery onto this machine',
  },

  {
    _tag: 'Internal',
    operation: 'peers.accounts.deviceLoginStart',
    reason: 'call from another installation under its own peers.accounts.deviceLoginStart grant: starts an official CLI sign-in on an account holder',
  },

  {
    _tag: 'Internal',
    operation: 'peers.accounts.deviceLoginRead',
    reason: 'call from another installation under its own peers.accounts.deviceLoginRead grant: reads the code or state of a device sign-in',
  },

  {
    _tag: 'Internal',
    operation: 'peers.accounts.deviceLoginCancel',
    reason: 'call from another installation under its own peers.accounts.deviceLoginCancel grant: stops a device sign-in on an account holder',
  },

  {
    _tag: 'Internal',
    operation: 'peers.accounts.holderStatus',
    reason: 'call from another installation under its own peers.accounts.holderStatus grant: projected auth status of one account; never a key or profile path',
  },

  {
    _tag: 'Internal',
    operation: 'peers.accounts.holderQuota',
    reason:
      'call from another installation under its own peers.accounts.holderQuota grant: projected quota reading of one account; never a key or profile path',
  },

  {
    _tag: 'Internal',
    operation: 'harness.federatedPlan',
    reason: 'call from another installation under the maintenance allowlist: a fleet coordinator plans a remote machine’s agent CLI update',
  },

  {
    _tag: 'Internal',
    operation: 'harness.federatedUpdate',
    reason: 'call from another installation under the maintenance allowlist: a fleet coordinator asks a remote machine to update its own agent CLIs',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.account',
    reason: 'agent CLIs report the account of a wrapped official CLI; accounts.status is the exposed read',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.cli',
    reason: 'seam: the agent CLI integration resolves the official CLI it wraps (binary and args) from settings; reads no state',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.models',
    reason: 'seam: the agent CLI integration answers the model ids an agent CLI offers its enabled accounts; the agents and models reads carry them',
  },

  {
    _tag: 'Internal',
    operation: 'agent.external.session.carry',
    reason: 'seam: the agent CLI integration copies one CLI session between account profiles so the next turn resumes it',
  },
]

/** The harness catalog’s ai-accounts rows, moved next to the plugin that owns them (composition wave 6c). */
