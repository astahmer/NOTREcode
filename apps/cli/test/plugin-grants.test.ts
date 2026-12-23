import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** A plugin that asks to read a secret and write its data directory: installing it needs a grant. */
const vaultFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'vault',
    name: 'Vault',
    description: 'Reads one secret.',
    version: '1.0.0',
    entry: 'src/vault.ts',
    capabilities: { operations: ['vault.ping'], permissions: ['secrets', 'fs'], access: { secrets: ['TOKEN'], fs: { write: ['$data'] } } },
  }),
  'src/vault.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
const ping = defineOperation({ id: 'vault.ping', kind: 'query', description: 'Answers pong.', input: Schema.Struct({}), output: Schema.String })
export default definePlugin({ id: 'vault', version: '1.0.0', operations: [ping], setup: Effect.succeed([contribute(ping).impl({ name: 'pong', run: () => Effect.succeed('pong') })]) })
`,
}

// Boots the runtime per command and starts the isolated plugin's Node child: seconds, not milliseconds.
const boots = 30_000

describe('notre plugins grants', () => {
  it.live(
    'install lists the requested permissions and refuses without them; --yes grants them; permissions shows the tier',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Inside the package, so the installed plugin resolves @notrecode/kernel and effect from this package's node_modules.
        const root = path.join(import.meta.dirname, '..', '.runtime', `grants-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        const source = path.join(root, 'vault')
        for (const [name, text] of Object.entries(vaultFiles)) {
          yield* fs.makeDirectory(path.dirname(path.join(source, name)), { recursive: true })
          yield* fs.writeFileString(path.join(source, name), text)
        }
        yield* fs.makeDirectory(project, { recursive: true })
        // The installed plugin runs isolated and is granted no `net`: on a host whose network sandbox cannot run (the
        // GitHub runner forbids unprivileged user namespaces) it is refused without this, and this test claims the
        // grants and the isolated tier, not the network denial.
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { isolationNetwork: { allowUnenforced: true } } }))
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.join(' ').replaceAll(root, '<tmp>')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace: [[root, '<tmp>']],
          })

        const refusedArgs = ['plugins', 'install', source]
        const refused = yield* notre(...refusedArgs)
        assert.strictEqual(refused.exitCode, 1)
        assert.include(refused.stdout, 'vault asks for:\n  fs.write:$data\n  secret:TOKEN')
        assert.include(refused.failure?.hint, "--grant 'secret:TOKEN'")
        assert.include(refused.failure?.hint, '--yes')
        yield* record('plugins-install-permissions', refusedArgs, refused)

        const acceptedArgs = ['plugins', 'install', source, '--yes']
        const accepted = yield* notre(...acceptedArgs)
        assert.isTrue(accepted.success, accepted.output)
        assert.match(accepted.stdout, /installed vault 1\.0\.0/u)
        yield* record('plugins-install-granted', acceptedArgs, accepted)
        assert.strictEqual(JSON.parse((yield* notre('--json', 'ops', 'run', 'vault.ping', '{}')).stdout), 'pong', 'the isolated plugin serves')

        const permissionsArgs = ['plugins', 'permissions', 'vault']
        const permissions = yield* notre(...permissionsArgs)
        assert.isTrue(permissions.success, permissions.output)
        assert.include(permissions.stdout, 'vault\tisolated\tinstalled')
        assert.include(permissions.stdout, '  granted  secret:TOKEN')
        yield* record('plugins-permissions', permissionsArgs, permissions)
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
