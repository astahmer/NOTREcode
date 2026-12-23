import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'

// Boots the runtime per command, and the Python example starts its own interpreter: seconds, not milliseconds.
const boots = 60_000

const hasPython = await Effect.runPromise(
  FileSystem.FileSystem.use(fs => fs.exists('/usr/bin/python3')).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(NodeServices.layer),
  ),
)

describe.skipIf(!hasPython)('notre plugins: plugins written in Python, WebAssembly and Lua', () => {
  it.live(
    'install from a manifest kind (stdio, wasm, lua), then call their operations from the CLI like any plugin',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-polyglot-cli-' })
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        yield* fs.makeDirectory(project, { recursive: true })
        const examples = path.resolve(import.meta.dirname, '..', '..', '..', 'packages', 'language-host', 'examples')
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.join(' ').replaceAll(examples, '<examples>')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [
              [root, '<tmp>'],
              [examples, '<examples>'],
            ],
          })

        for (const directory of ['python', 'wasm', 'lua']) {
          const args = ['plugins', 'install', path.join(examples, directory), '--yes']
          const installed = yield* notre(...args)
          assert.isTrue(installed.success, installed.output)
          yield* record(`polyglot-install-${directory}`, args, installed)
        }

        const calls = [
          {
            name: 'polyglot-python-wordcount',
            args: ['--json', 'ops', 'run', 'text.wordcount', '{"text":"three small words"}'],
            expected: { words: 3, characters: 17 },
          },
          { name: 'polyglot-wasm-shout', args: ['--json', 'ops', 'run', 'text.shout', '{"text":"quiet"}'], expected: { text: 'QUIET' } },
          {
            name: 'polyglot-lua-normalize',
            args: ['--json', 'ops', 'run', 'tags.normalize', '{"tags":["Beta"," alpha","beta"]}'],
            expected: { tags: ['alpha', 'beta'] },
          },
        ]
        for (const call of calls) {
          const result = yield* notre(...call.args)
          assert.isTrue(result.success, result.output)
          assert.deepStrictEqual(JSON.parse(result.stdout), call.expected)
          yield* record(call.name, call.args, result)
        }

        // Golden rule 3: the exposed operation of a Lua plugin is a generated `notre` command, flags from its JSON Schema.
        const generatedArgs = ['--json', 'tags', 'normalize', '--tags', 'B', '--tags', 'a']
        const generated = yield* notre(...generatedArgs)
        assert.isTrue(generated.success, generated.output)
        assert.deepStrictEqual(JSON.parse(generated.stdout), { tags: ['a', 'b'] })
        yield* record('polyglot-lua-generated-command', generatedArgs, generated)

        // I2: the contract of any live operation (here the Lua plugin's) as JSON Schema with its fingerprint, from a generated command.
        const contractsArgs = ['--json', 'operations', 'contracts', '--ids', 'tags.normalize']
        const contracts = yield* notre(...contractsArgs)
        assert.isTrue(contracts.success, contracts.output)
        const manifest = JSON.parse(contracts.stdout)
        assert.strictEqual(manifest.encoding, 'effect-canonical-json')
        assert.deepStrictEqual(
          manifest.operations.map((contract: { readonly id: string }) => contract.id),
          ['tags.normalize'],
        )
        assert.match(manifest.operations[0].fingerprint, /^[0-9a-f]{16}$/u)
        yield* record('operations-contracts', contractsArgs, contracts)

        const typedErrorArgs = ['ops', 'run', 'text.wordcount', '{"text":"  "}']
        const typedError = yield* notre(...typedErrorArgs)
        assert.strictEqual(typedError.exitCode, 1)
        assert.include(`${typedError.failure?.message} ${typedError.failure?.hint}`, 'Pass a text with at least one word.')
        yield* record('polyglot-python-typed-error', typedErrorArgs, typedError)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    boots,
  )
})
