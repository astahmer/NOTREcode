import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { codexProtocol } from '../src/index.ts'
import { live } from './harness.ts'

/**
 * The prompt Codex builds from NOTREcode's arguments carries the whole project AGENTS.md, not its first 32 KiB: a
 * project file longer than Codex's default limit keeps its last rule. The real CLI, `codex debug prompt-input` (no model
 * call), on a scratch CODEX_HOME and a scratch project.
 *
 * The program is `NOTRECODE_CODEX_BIN` when set, else `codex` on PATH, else `/usr/local/bin/codex`. A host with none of
 * them skips the tests by name (a skipped test is not a pass).
 */

/** Codex's own default for `project_doc_max_bytes` (the bytes of AGENTS.md a turn reads). */
const codexDefaultProjectDocBytes = 32_768

const lastRule = 'LAST-RULE-7f3c9a'

/** A project file longer than the default limit, whose final line is the rule the test looks for. */
const longAgents = (): string => {
  const filler = 'Keep every change small, reviewed and tested on the fleet before it lands.\n'
  const lines = Math.ceil((codexDefaultProjectDocBytes + 1024) / filler.length)
  return `${filler.repeat(lines)}${lastRule}: the final rule of this file.\n`
}

/** The `-c key=value` overrides of a Codex argument list, the values only, in order. */
const configOf = (args: ReadonlyArray<string>) => args.flatMap((arg, index) => (arg === '-c' ? [args[index + 1] ?? ''] : []))

/** The codex program this host runs, or undefined when it has none. */
const findCodex = Effect.gen(function* () {
  const configured = yield* Config.option(Config.String('NOTRECODE_CODEX_BIN'))
  if (Option.isSome(configured)) return configured.value
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const onPath = yield* spawner.exitCode(ChildProcess.make('codex', ['--version'])).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )
  if (onPath) return 'codex'
  const fs = yield* FileSystem.FileSystem

  return (yield* fs.exists('/usr/local/bin/codex')) ? '/usr/local/bin/codex' : undefined
}).pipe(Effect.provide(NodeServices.layer), Effect.scoped)

const codexBinary = await Effect.runPromise(findCodex)

const timeout = 60_000

/** One prompt-input run with the turn's `-c` flags on a scratch project and CODEX_HOME; the prompt Codex builds. */
const promptOf = (binary: string, options: { readonly agents: string; readonly configToml?: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const project = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codex-agents-project-' })
    const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-codex-agents-home-' })
    yield* fs.writeFileString(path.join(project, 'AGENTS.md'), options.agents)
    if (options.configToml !== undefined) yield* fs.writeFileString(path.join(codexHome, 'config.toml'), options.configToml)

    const args = codexProtocol.args({ prompt: 'ping', sessionId: null, fullAccess: false })
    return yield* spawner.string(
      ChildProcess.make(binary, ['debug', 'prompt-input', ...configOf(args).flatMap(value => ['-c', value])], {
        cwd: project,
        env: { CODEX_HOME: codexHome },
        extendEnv: true,
      }),
    )
  }).pipe(Effect.scoped)

const codexIt = (name: string, test: (binary: string) => Effect.Effect<void, unknown, NodeServices.NodeServices>) =>
  codexBinary === undefined
    ? it.skip(`${name} (not run: no codex CLI on this host, set NOTRECODE_CODEX_BIN or put codex on PATH)`, () => {}, timeout)
    : live(name, () => test(codexBinary), timeout)

describe('codex project AGENTS.md', () => {
  codexIt('the prompt Codex builds with the turn arguments carries the last rule of an AGENTS.md larger than the default limit', binary =>
    Effect.gen(function* () {
      const agents = longAgents()
      assert.isAbove(Buffer.byteLength(agents), codexDefaultProjectDocBytes)

      const prompt = yield* promptOf(binary, { agents })

      assert.include(prompt, lastRule, 'the prompt Codex builds has lost the end of AGENTS.md')
    }),
  )

  codexIt('the turn flag wins over a profile config.toml that sets a smaller project_doc_max_bytes', binary =>
    Effect.gen(function* () {
      const prompt = yield* promptOf(binary, { agents: longAgents(), configToml: 'project_doc_max_bytes = 1024\n' })

      assert.include(prompt, lastRule, 'the profile config.toml limit won over the turn flag')
    }),
  )
})
