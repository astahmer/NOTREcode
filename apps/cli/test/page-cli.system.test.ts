import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium } from '@playwright/test'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { runChild } from '@notrecode/kernel-test/child'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { builtCli } from '@notrecode/cli-testing/served'

const Ready = Schema.fromJsonString(Schema.Struct({ url: Schema.String, wsUrl: Schema.String, home: Schema.String }))

const repository = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..', '..'))

/** A child's whole stdout and stderr, its exit code, and the two derived views the assertions read. */
const run = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.map(runChild({ ...options, killSignal: 'SIGKILL' }), ran => ({
    ...ran,
    success: ran.exitCode === 0,
    output: `${ran.stdout}${ran.stderr}`,
  }))

const startDev = (options: { readonly cwd: string; readonly node: string; readonly home: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(options.node, ['apps/web/src/dev.ts', '--port', '0', '--server-port', '0', '--home', options.home], {
        cwd: options.cwd,
        // A fresh dev home would open `?setup` on its first visit; this page drives the shell.
        env: { NOTRECODE_OPEN: '0', NOTRECODE_WEB_SETUP_OPENS: 'never' },
        extendEnv: true,
        killSignal: 'SIGKILL',
      }),
    )
    const line = yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('READY ')),
      Stream.runHead,
      Effect.timeout('60 seconds'),
      Effect.catchTag('TimeoutError', () => Effect.die(new Error('the dev server printed no READY line in 60 s'))),
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`the dev server exited (${yield* child.exitCode}) before READY`))
    return yield* Schema.decodeUnknownEffect(Ready)(line.value.slice('READY '.length))
  })

describe('notre page', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'requires an authenticated exact pairing to list, call or revoke page tools',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const cwd = yield* repository
          const node = globalThis.process.execPath
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-page-' })
          const dev = yield* startDev({ cwd, node, home })
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            browser => Effect.promise(() => browser.close()),
          )
          const page = yield* Effect.promise(async () => {
            const page = await browser.newPage()
            // A cold dev server transforms the shell on its first load: a loaded lander took past Playwright's 30 s default.
            await page.goto(dev.url, { timeout: 120_000 })
            await page.getByRole('button', { name: 'Pair WebMCP', exact: true }).click()
            return page
          })
          const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
          if (token === null) return yield* Effect.die('The dev fixture did not include its own browser credential')
          const pairing = yield* Effect.promise(() => page.locator('#webmcp-pairing-id').innerText())
          const remote = dev.wsUrl.replace(/^ws/u, 'http')
          const args = ['--remote-url', remote, '--pairing', pairing]
          const cli = yield* builtCli
          const notre = (argv: ReadonlyArray<string>) =>
            run({
              command: node,
              args: [cli, ...argv],
              cwd,
              env: { NOTRECODE_HOME: home, NOTRECODE_OPEN: '0', NOTRECODE_SECRET_WEB_DEV_TOKEN: token },
            })
          const listed = yield* notre(['page', 'tools', ...args])
          assert.isTrue(listed.success, listed.output)
          assert.include(listed.stdout, 'page.state')
          assert.include(listed.stdout, 'page.layout.open')
          assert.notInclude(listed.stdout, 'page.approval.approve')
          const didOpen = yield* notre(['page', 'call', 'page.layout.open', '--input', '{"kind":"settings"}', ...args])
          assert.isTrue(didOpen.success, didOpen.output)
          assert.include(didOpen.stdout, 'settings')
          const unconfirmed = yield* notre(['page', 'call', 'page.layout.reset', ...args])
          assert.isFalse(unconfirmed.success)
          assert.include(unconfirmed.output, 'confirm')
          yield* Effect.promise(() => page.getByRole('button', { name: 'Revoke WebMCP', exact: true }).click())
          const revoked = yield* notre(['page', 'call', 'page.state', ...args])
          assert.isFalse(revoked.success)
          assert.include(revoked.output, 'revoked')
          // The webmcp plugin's features and README cite these recordings: write them where they are read.
          const recordings = (yield* Path.Path).join(cwd, 'plugins', 'webmcp', 'artifacts')
          yield* recordOutput({
            directory: recordings,
            name: 'page-cli',
            command: 'notre page tools --remote --pairing <pairing>',
            text: listed.stdout,
            replace: [[dev.url, '<browser-origin>']],
          })
          yield* recordOutput({
            directory: recordings,
            name: 'page-cli-revoked',
            command: 'notre page call page.state --remote --pairing <pairing> (after Revoke WebMCP)',
            text: revoked.output,
            replace: [
              [pairing, '<pairing>'],
              [remote, '<server-origin>'],
            ],
          })
        }),
      180_000,
    )
  })
})
