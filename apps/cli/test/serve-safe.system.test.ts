import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { ServedAddress } from '../src/served.ts'
import { runMainIn, startCli } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Reads stdout lines until one starts with `prefix`: a server prints its endpoints before it announces the way in. */
const untilLine = (stream: { readonly nextLine: Effect.Effect<string> }, prefix: string) =>
  Effect.gen(function* () {
    for (;;) {
      const line = yield* stream.nextLine
      if (line.startsWith(prefix)) return line
    }
  }).pipe(Effect.timeout('10 seconds'))

/**
 * The boot record `notre serve` writes (`<home>/servers/served.json`), read once it exists: the address it bound is known
 * only after it printed it, so the file's appearance is the signal.
 */
const servedRecord = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(home, 'servers', 'served.json')
    const text = yield* fs
      .readFileString(file)
      .pipe(
        Effect.option,
        Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: Option.isSome }),
        Effect.timeoutOption('10 seconds'),
        Effect.map(Option.flatten),
      )

    return Option.flatMap(text, body => Schema.decodeUnknownOption(Schema.fromJsonString(ServedAddress))(body))
  })

/**
 * A home whose project would break a normal boot: the project is trusted, so its `.notrecode/config.json` is decoded and its
 * `.notrecode/plugins` are loaded, and both are broken on purpose. Under `--safe` neither is read, so the same home boots.
 */
const brokenProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ trust: { default: 'trusted' }, server: { host: '127.0.0.1', port: 0 } }))
  yield* fs.makeDirectory(path.join(dirs.project, '.notrecode', 'plugins'), { recursive: true })
  yield* fs.writeFileString(path.join(dirs.project, '.notrecode', 'config.json'), '{ "server": ')
  yield* fs.writeFileString(
    path.join(dirs.project, '.notrecode', 'plugins', 'never.plugin.ts'),
    "throw new Error('a project plugin must never load under --safe')\n",
  )

  return dirs
})

describe('notre serve --safe', () => {
  live(
    'boots core plugins only and records safe mode with the way out',
    () =>
      Effect.gen(function* () {
        const dirs = yield* brokenProject
        const cli = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--safe', '--port', '0'] })
        const url = yield* untilLine(cli, 'http')
        const record = yield* servedRecord(dirs.home)
        const address = Option.getOrUndefined(record)

        assert.isDefined(address, '`notre serve` records the address it bound')
        assert.strictEqual(address?.url, url, 'the record names the address it printed')
        assert.strictEqual(address?.safe, true, 'safe mode reaches the served host, so the page can say so')
        assert.strictEqual(
          address?.safeHint,
          "Restart without --safe or unset NOTRECODE_SAFE to boot with this installation's profile, project config and plugin files.",
        )
        // The broken project config and plugin file above would fail a normal boot: reaching the address is the proof
        // that neither was read.
        const stderr = yield* cli.stderr
        assert.include(stderr, 'safe mode: core plugins only')
        assert.notInclude(stderr, 'never.plugin')
        assert.notInclude(stderr, 'a project plugin must never load')

        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'serve-safe',
          command: 'notre serve --safe --port 0',
          text: [
            'safe mode: core plugins only, no profile or project plugins (no profile settings, no project config, no plugin files). Drop --safe or unset NOTRECODE_SAFE to boot normally.',
            url,
            `# ${dirs.home}/servers/served.json: ${JSON.stringify({ safe: address?.safe, safeHint: address?.safeHint })}`,
          ].join('\n'),
          replace: [[url, '<address>']],
        })
        yield* cli.stop
      }),
    // The first boot of the module graph plus a real server: the 10 s default leaves no room on a loaded runner.
    20_000,
  )

  live('a normal boot on the same home does read the project and fails', () =>
    Effect.gen(function* () {
      const dirs = yield* brokenProject
      const result = yield* runMainIn({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'] })
      assert.strictEqual(result.exitCode, 1)
      assert.include(result.stderr, '.notrecode/config.json')
    }),
  )
})
