import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema, type Scope } from 'effect'
import { runCliIn, runMainIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

/** The pnpm release the repository pins (`packageManager`): the floor the `tools` check holds a checkout to. */
const pinnedPnpm = '12.23.0'

/**
 * The toolchain the `tools` check reads, as fixtures in front of the host's own `PATH`: `pnpm` prints `pnpm`, and `git`
 * and `jj` answer `--version` at their floors and hand every other call to the host's binary. Without it the check reads
 * whatever the machine running the test has first on `PATH` (a lander with pnpm 12.9.0 from nix failed every test).
 * Node stays the host's: it is the process running this test. The release puts `PATH` back.
 */
const toolchainOnPath = (pnpm: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-doctor-tools-' })
    const hostPath = process.env.PATH ?? ''
    const onHost = (tool: string) =>
      Effect.findFirst(
        hostPath.split(':').filter(directory => directory.length > 0),
        directory => fs.exists(path.join(directory, tool)).pipe(Effect.orElseSucceed(() => false)),
      ).pipe(Effect.map(found => Option.getOrNull(Option.map(found, directory => path.join(directory, tool)))))
    const stub = (tool: string, banner: string) =>
      Effect.gen(function* () {
        const host = yield* onHost(tool)
        const rest = host === null ? 'exit 127' : `exec "${host}" "$@"`
        yield* fs.writeFileString(path.join(bin, tool), `#!/bin/sh\nif [ "$1" = --version ]; then echo '${banner}'; exit 0; fi\n${rest}\n`)
        yield* fs.chmod(path.join(bin, tool), 0o755)
      })
    yield* stub('pnpm', pnpm)
    yield* stub('git', 'git version 2.45.0')
    yield* stub('jj', 'jj 0.46.0')
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.PATH = `${bin}:${hostPath}`
      }),
      () =>
        Effect.sync(() => {
          process.env.PATH = hostPath
        }),
    )
  })

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        yield* toolchainOnPath(pinnedPnpm)
        yield* test()
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    timeout,
  )

const Report = Schema.fromJsonString(
  Schema.Struct({
    worst: Schema.Literals(['ok', 'warn', 'fail']),
    findings: Schema.Array(
      Schema.Struct({
        check: Schema.String,
        status: Schema.Literals(['ok', 'warn', 'fail', 'skipped']),
        summary: Schema.String,
        hint: Schema.NullOr(Schema.String),
      }),
    ),
  }),
)
const reportOf = (text: string) => Schema.decodeUnknownSync(Report)(text)

type Report = typeof Report.Type
type Finding = Report['findings'][number]

/**
 * The report a person reads: the failures first, each with the one command that fixes it, then the warnings the same
 * way, then how many checks passed. A check that passed prints no row of its own — `--json` has its words — and a
 * skipped one says which plugin is off instead of counting as a problem.
 */
const expectedText = (report: Report) => {
  const withStatus = (status: Finding['status']) => report.findings.filter(finding => finding.status === status)
  const plural = (many: number, one: string) => `${many} ${many === 1 ? one : `${one}s`}`
  const rows = (glyph: string, findings: ReadonlyArray<Finding>) =>
    findings.flatMap(finding => [
      `  ${glyph} ${finding.check.padEnd(10)}${finding.summary}`,
      ...(finding.hint === null ? [] : [`${' '.repeat(14)}next: ${finding.hint}`]),
    ])
  const fails = withStatus('fail')
  const warns = withStatus('warn')
  const oks = withStatus('ok')
  const skipped = withStatus('skipped')
  return [
    ...(fails.length === 0 ? [] : [`✗ ${plural(fails.length, 'problem')}`, ...rows('✗', fails)]),
    ...(warns.length === 0 ? [] : [`! ${plural(warns.length, 'warning')}`, ...rows('!', warns)]),
    ...(oks.length === 0 ? [] : [`✓ ${plural(oks.length, 'check')} ok · --json has the detail`]),
    ...skipped.map(finding => `· ${finding.check} skipped: ${finding.summary}`),
  ].join('\n')
}

describe('notre doctor', () => {
  it.live(
    'tools holds a checkout to the pinned pnpm: a release below it fails with the upgrade, the pinned one is ok',
    () =>
      Effect.gen(function* () {
        const tools = (pnpm: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* toolchainOnPath(pnpm)
              const dirs = yield* scratch
              const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['doctor', '--json'] })

              return reportOf(json.stdout).findings.find(finding => finding.check === 'tools')
            }),
          )
        const below = yield* tools('12.9.0')
        assert.strictEqual(below?.status, 'fail', 'a checkout cannot build with a pnpm below the pin')
        assert.strictEqual(below?.summary, `pnpm 12.9.0 is below ${pinnedPnpm}`)
        assert.include(below?.hint ?? '', `corepack install -g pnpm@${pinnedPnpm}`)
        const pinned = yield* tools(pinnedPnpm)
        assert.strictEqual(pinned?.status, 'ok', pinned?.summary)
        assert.include(pinned?.summary ?? '', `pnpm ${pinnedPnpm}`)
        assert.isNull(pinned?.hint ?? null)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
    // Two full CLI profiles in this process (SQLite, every capability): over 2 s at load 30.
    60_000,
  )

  live(
    'is the generated command of installation.doctor: --json carries findings, the text shows each hint, and an invalid config fails before it runs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })

        const json = yield* notre('doctor', '--json')
        assert.isTrue(json.success, json.output)
        const report = reportOf(json.stdout)
        assert.deepStrictEqual(
          report.findings.map(finding => finding.check),
          // `queries` names which path served the last one-shot query, `tools` reads this machine's developer toolchain, `network` resolves one public name so an offline machine
          // says so, `aliases` compares the one-letter shortcuts plugins claim, `git-lock` is the workspace check for a stale packed-refs.lock, `skills` is the skills plugin's check that no folder hides a shipped skill, `secrets` is what the
          // secret-stores built-in appends, `inhibitor` what keep-awake appends: the store a new key would land in, and the OS sleep inhibitor it holds; `cli-homes` is
          // ai-accounts' check that no two accounts share one CLI home.
          [
            'home',
            'database',
            'config',
            'plugins',
            'trust',
            'lkg',
            'accounts',
            'clis',
            'model',
            'health',
            'disk',
            'queries',
            'tools',
            'network',
            'aliases',
            'git-lock',
            'skills',
            'secrets',
            'inhibitor',
            'cli-homes',
          ],
        )
        // A fresh home has no last known good build; a generated command boots every capability, so ai-accounts runs
        // and finds no account (it is `skipped` only in a profile that leaves the plugin off, e.g. the runtime tests).
        assert.strictEqual(report.findings.find(finding => finding.check === 'lkg')?.status, 'warn')
        assert.strictEqual(report.findings.find(finding => finding.check === 'accounts')?.status, 'ok')
        // Nothing answers a turn yet: a warning with the next step (no account on a fresh install), never hidden.
        assert.deepEqual(
          report.findings.find(finding => finding.check === 'model'),
          {
            check: 'model',
            status: 'warn',
            summary: 'no model account: nothing answers a turn yet',
            hint: 'notre setup (adopt a login) or notre accounts adopt',
          },
        )
        assert.strictEqual(report.worst, 'warn')

        const text = yield* notre('doctor')
        assert.isTrue(text.success, text.output)
        // The report a person reads, byte for byte from the report the same home answered: the failures, then the
        // warnings with the command that fixes each, then how many checks passed.
        assert.strictEqual(text.stdout.trimEnd(), expectedText(report), text.stdout)
        assert.include(text.stdout, '! model     no model account: nothing answers a turn yet')
        assert.notInclude(text.stdout, '\t')
        assert.notInclude(text.stdout, 'worst: warn')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'doctor',
          command: 'notre doctor',
          text: text.stdout,
          replace: [
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
            [dirs.root, '<tmp>'],
          ],
        })

        // A configured model (here the scripted one) answers: the model check turns ok and worst may still be warn (lkg).
        const script = yield* withScript(dirs, [{ text: ['hi'] }])
        const scripted = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args: ['doctor', '--json'],
          env: script,
        })
        assert.isTrue(scripted.success, scripted.output)
        const scriptedReport = reportOf(scripted.stdout)
        const scriptedModel = scriptedReport.findings.find(finding => finding.check === 'model')
        assert.strictEqual(scriptedModel?.status, 'ok')
        // A scripted provider is a fallback, not a subscription: with zero accounts nothing is signed in, so the check
        // names the model that answers instead of claiming a sign-in that does not exist.
        assert.include(scriptedReport.findings.find(finding => finding.check === 'accounts')?.summary ?? '', '0 account')
        assert.notInclude(scriptedModel?.summary ?? '', 'signed-in', 'no account is signed in here')
        assert.include(scriptedModel?.summary ?? '', 'scripted/', 'the model that answers, named')
        assert.include(scriptedModel?.summary ?? '', 'without a model account', 'and why it answers with nothing configured')

        // An invalid config never reaches a check: the runtime refuses to boot, names the file and exits 1.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ server: { port: 'nope' } }))
        const invalid = yield* notre('doctor')
        assert.strictEqual(invalid.exitCode, 1)
        assert.include(invalid.failure?.message ?? '', 'config.json')
        assert.isFalse(invalid.success)
      }),
    // Boots the full CLI profile four times (generated manifest, doctor, doctor with a scripted model, refused config):
    // over 2 s at load 30.
    90_000,
  )

  live(
    'a config saved with the retired agent-loop.defaultAgent still boots: doctor warns once, and unsetting it clears the warning',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'agent-loop': { config: { defaultAgent: 'codex' } } } } }),
        )
        const saved = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['doctor', '--json'] })
        const findings = reportOf(saved.stdout).findings
        assert.strictEqual(findings.find(finding => finding.check === 'config')?.status, 'ok', 'the saved file still decodes')
        const model = findings.find(finding => finding.check === 'model')
        assert.strictEqual(model?.status, 'warn')
        assert.include(model?.summary ?? '', 'agent-loop.defaultAgent (codex) is retired')
        assert.include(model?.hint ?? '', 'notre config unset agent-loop.defaultAgent')

        const unset = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['config', 'unset', 'agent-loop.defaultAgent'] })
        assert.isTrue(unset.success, unset.output)
        const cleared = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['doctor', '--json'] })
        assert.notInclude(reportOf(cleared.stdout).findings.find(finding => finding.check === 'model')?.summary ?? '', 'defaultAgent')
      }),
    // Three full CLI profiles in this process (SQLite, every capability): over 2 s at load 30.
    60_000,
  )

  live(
    'with --remote-url it asks the running serve for every check instead of inspecting the client home',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const server = yield* scratch
        const client = yield* scratch
        yield* fs.writeFileString(
          path.join(server.home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
        )
        // The client needs the server token to authenticate, and a last known good build of its own: if the checks ran
        // in the client process, lkg would be ok; asked of the server, it warns that the server home has none.
        yield* fs.writeFileString(
          path.join(client.home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }),
        )
        yield* fs.makeDirectory(path.join(client.home, 'lkg'), { recursive: true })
        yield* fs.writeFileString(path.join(client.home, 'lkg', 'current'), '0.0.0-client')
        const env = { NOTRECODE_SECRET_ME: 'me-token' }
        const local = yield* runCliIn({ home: server.home, project: server.project, args: ['doctor', '--json'], env })
        assert.isTrue(local.success, local.output)

        const serving = yield* startCli({ home: server.home, project: server.project, args: ['serve', '--port', '0'], env })
        const url = yield* serving.nextLine
        assert.match(url, /^http:\/\//u)
        const remote = yield* runCliIn({ home: client.home, project: client.project, args: ['doctor', '--remote-url', url, '--json'], env })
        assert.isTrue(remote.success, remote.output)
        assert.deepStrictEqual(
          reportOf(remote.stdout).findings.map(finding => finding.check),
          reportOf(local.stdout).findings.map(finding => finding.check),
        )
        const findings = reportOf(remote.stdout).findings
        // Every check ran on the server: the home and database it inspected are the server's, and lkg belongs to the
        // server home (warn), not the client home that has one pinned.
        assert.include(findings.find(finding => finding.check === 'home')?.summary ?? '', server.home)
        assert.include(findings.find(finding => finding.check === 'database')?.summary ?? '', server.home)
        assert.strictEqual(findings.find(finding => finding.check === 'lkg')?.status, 'warn')
        assert.notInclude(JSON.stringify(findings), client.home)
        yield* serving.stop
      }),
    // `notre serve` plus two full CLI profiles in this process (SQLite, every capability): over 2 s at load 30.
    60_000,
  )

  live(
    'exits 1 when a check fails, so a script that runs it cannot pass on a broken installation',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A plugin file that throws: the plugins check answers fail, so the report is not healthy.
        const plugins = path.join(dirs.home, 'plugins')
        yield* fs.makeDirectory(plugins, { recursive: true })
        yield* fs.writeFileString(path.join(plugins, 'boom.plugin.ts'), "throw new Error('this plugin is broken')\n")
        const text = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['doctor'] })
        // The report is printed in full before the exit code: the failure leads, with the command that fixes it.
        assert.match(text.stdout, /^✗ \d+ problems?$/mu, text.stdout)
        assert.include(text.stdout, '  ✗ plugins')
        assert.include(text.stdout, 'next: ')
        assert.strictEqual(text.exitCode, 1)
        assert.include(text.stderr, 'notre doctor reported worst fail')
        // --json keeps the report on stdout and the failure envelope on stderr, and still exits 1.
        const json = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['doctor', '--json'] })
        assert.strictEqual(json.exitCode, 1)
        assert.match(json.stdout, /"worst": "fail"/u)
        assert.include(json.stderr, '"ok":false')
      }),
    20_000,
  )
})
