/**
 * Opt-in smoke test against the real CLIs: never run by vitest. `NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts`
 *
 * 1. Adds one fresh account per CLI kind found on PATH (claude, codex, opencode, copilot), each in a new private profile,
 *    and asks each CLI for its auth status: a fresh profile must answer "signed out", which proves the profile
 *    variable reaches the real CLI and isolates it from the person's own login.
 * 2. With NOTRECODE_SMOKE_CLAUDE_PROFILE and/or NOTRECODE_SMOKE_CODEX_PROFILE set to a signed-in CLI config home, adopts it
 *    and reads its status and quota (Claude `get_usage`, Codex app-server `account/rateLimits/read`). No prompt is
 *    sent, so no tokens are spent.
 * 3. With NOTRECODE_SMOKE_ADOPT_DEFAULT=1, adopts this machine's own `~/.claude` and reads its status: the CLI runs without
 *    `CLAUDE_CONFIG_DIR`, which is what keeps a macOS keychain login keyed by that variable working (plans/17 ON1). The
 *    account is adopted into the scratch database only, and a status read never writes to the profile.
 *
 * Prints states, methods, window percentages and resets only: never a token, an email or the CLI's raw output.
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { envSecrets } from '@notrecode/models'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Config, Console, Effect, FileSystem, Layer, Option, Path } from 'effect'
import { accountsAdd, accountsAdopt, accountsQuota, accountsStatus, type AccountKind } from './src/contracts.ts'
import { aiAccountsPlugin } from './src/plugin.ts'

const kinds: ReadonlyArray<Exclude<AccountKind, 'api'>> = ['claude', 'codex', 'opencode', 'copilot']

interface QuotaLine {
  readonly state: string
  readonly remainingPercent: number | null
  readonly exhausted: boolean
  readonly windows: ReadonlyArray<string>
  readonly extraUsageEnabled: boolean | null
  readonly reason: string | null
}

interface ReportLine {
  readonly account: string
  readonly status: string
  readonly hint?: string
  readonly quota?: QuotaLine | string
}

const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-smoke-accounts-' })
  const services = yield* Layer.build(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: path.join(root, 'accounts.db') }), envSecrets))
  const kernel = yield* makeKernel([aiAccountsPlugin({ profilesRoot: path.join(root, 'profiles') })]).pipe(Effect.provideContext(services))
  const report: Array<ReportLine> = []
  for (const kind of kinds) {
    const account = yield* kernel.invoke(accountsAdd, { kind, id: `fresh-${kind}` })
    const status = yield* Effect.result(kernel.invoke(accountsStatus, { account: account.id }))
    if (status._tag === 'Success') report.push({ account: account.id, status: status.success.state })
    else
      report.push({ account: account.id, status: `failed: ${status.failure._tag}`, hint: ('hint' in status.failure ? status.failure.hint : undefined) ?? '' })
  }
  // ON1: this machine's own Claude Code login, on the real HOME with the scratch database and profiles root.
  if ((yield* Config.String('NOTRECODE_SMOKE_ADOPT_DEFAULT').pipe(Config.withDefault(''))) === '1') {
    const adopted = yield* kernel.invoke(accountsAdopt, { kinds: ['claude'] })
    const account = adopted.adopted.find(each => each.id === 'claude-default')
    if (account === undefined)
      report.push({ account: 'claude-default', status: 'absent', hint: 'sign in once with `claude` (it creates ~/.claude), then run this again' })
    else {
      const status = yield* Effect.result(kernel.invoke(accountsStatus, { account: account.id }))
      report.push({
        account: account.id,
        status: status._tag === 'Success' ? `${status.success.state} (${status.success.method ?? 'no method'})` : `failed: ${status.failure._tag}`,
      })
    }
  }
  const adopted = [
    ['claude', yield* Config.option(Config.String('NOTRECODE_SMOKE_CLAUDE_PROFILE'))],
    ['codex', yield* Config.option(Config.String('NOTRECODE_SMOKE_CODEX_PROFILE'))],
  ] as const
  for (const [kind, profile] of adopted) {
    if (Option.isNone(profile)) continue
    const account = yield* kernel.invoke(accountsAdd, { kind, id: `adopted-${kind}`, profileDir: profile.value })
    const status = yield* Effect.result(kernel.invoke(accountsStatus, { account: account.id }))
    const quota = yield* Effect.result(kernel.invoke(accountsQuota, { account: account.id }))
    report.push({
      account: account.id,
      status: status._tag === 'Success' ? `${status.success.state} (${status.success.method ?? 'no method'})` : `failed: ${status.failure._tag}`,
      quota:
        quota._tag === 'Success'
          ? {
              state: quota.success.state,
              remainingPercent: quota.success.remainingPercent,
              exhausted: quota.success.exhausted,
              windows: quota.success.windows.map(
                window => `${window.label} ${window.usedPercent}% used${window.resetsAt === null ? '' : `, resets ${new Date(window.resetsAt).toISOString()}`}`,
              ),
              extraUsageEnabled: quota.success.extraUsage?.enabled ?? null,
              reason: quota.success.reason,
            }
          : `failed: ${quota.failure._tag}`,
    })
  }
  yield* Console.log(JSON.stringify(report, null, 2))
})

Effect.gen(function* () {
  if ((yield* Config.String('NOTRECODE_SMOKE_ACCOUNTS').pipe(Config.withDefault(''))) !== '1')
    return yield* Console.log('Skipped: set NOTRECODE_SMOKE_ACCOUNTS=1 to ask the real CLIs for status and quota (no prompt is sent).')
  yield* main
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer), NodeRuntime.runMain)
