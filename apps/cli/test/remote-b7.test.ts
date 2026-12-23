import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import type { CliResult } from '@notrecode/cli-testing'
import type { Scratch } from '@notrecode/cli-testing/scratch'
import { notre, parityRecorder, remoteParity } from './parity.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The admin batch of the remote-cmds plan (B7): the hand-written commands that must ask, merge flags over current state
 * or read a document on this machine before calling an operation — `budgets set|resume`, `plugins install|add|update|
 * enable|disable` and `packs preview|install|update`. Their baselines were recorded from the hand-written commands with
 * `NOTRECODE_RENDER_BASELINE=1`; the `--remote-url` path must print the same text as the local one.
 */

/** A plugin source the CLI installs: `greet.say`, no config, and one onboarding step that stays pending. */
const greeterFiles = {
  'notrecode.plugin.json': JSON.stringify({
    id: 'greeter',
    name: 'Greeter',
    description: 'Greets people.',
    version: '1.0.0',
    entry: 'src/greeter.ts',
    capabilities: { operations: ['greet.say'] },
    onboarding: [
      {
        id: 'greeting',
        title: 'Choose a greeting',
        hint: 'notre plugins info greeter',
        check: { operation: 'plugins.info', input: { id: 'greeter' }, path: 'config.greeting' },
      },
    ],
  }),
  'src/greeter.ts': `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
const greet = defineOperation({ id: 'greet.say', kind: 'query', description: 'Greets.', input: Schema.Struct({ name: Schema.String }), output: Schema.String })
export default definePlugin({
  id: 'greeter',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.succeed([contribute(greet).impl({ name: 'hi', run: input => Effect.succeed(\`hello \${input.name}\`) })]),
})
`,
}

/** A plugin that asks to read a secret and write its data directory: installing it needs a grant the CLI asks for. */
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

/**
 * A scratch installation whose plugins can resolve `@notrecode/kernel`: the installed plugin files are copied under the
 * package, so they import this package's `node_modules` (a home in the OS temp directory would not).
 */
const packageScratch: Effect.Effect<Scratch, unknown, FileSystem.FileSystem | Path.Path | Scope.Scope> = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.join(import.meta.dirname, '..', '.runtime', `remote-b7-${WallClock.randomId()}`)
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(project, { recursive: true })
  // The parity cases install an untrusted plugin; on a host whose network sandbox cannot run (the GitHub runner forbids
  // unprivileged user namespaces) it is refused at load, so the installation runs such plugins with the network anyway.
  // This test claims what the commands print, not the network denial.
  yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ plugins: { isolationNetwork: { allowUnenforced: true } } }))

  return {
    root,
    home,
    project,
    file: (name: string) => path.join(project, name),
    write: (name: string, text: string) => fs.writeFileString(path.join(project, name), text),
    writeFile: (target: string, text: string) => fs.writeFileString(target, text),
    read: (name: string) => fs.readFileString(path.join(project, name)),
  }
})

/** Writes one plugin source under the package and returns the directory `plugins install` takes. */
const pluginSource = (dirs: Scratch, name: string, files: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const source = path.join(dirs.root, name)
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(source, file)), { recursive: true })
      yield* fs.writeFileString(path.join(source, file), text)
    }

    return source
  })

/** A pack document this machine writes and `packs preview|install|update` read before calling the operation. */
const packDocument = {
  format: 'notrecode.pack',
  schema: 2,
  name: 'parity-pack',
  description: 'A pack the remote parity test installs.',
  version: '1.0.0',
  skills: [
    {
      name: 'parity-skill',
      files: { 'SKILL.md': '---\nname: parity-skill\ndescription: A skill the remote parity test installs.\n---\n\nSay hello.\n' },
    },
  ],
}

const packPath = (dirs: Scratch) => dirs.file('parity-pack.json')

const writePack = (dirs: Scratch) => dirs.write('parity-pack.json', JSON.stringify(packDocument))

const setState = (dirs: Scratch, args: ReadonlyArray<string>) => notre(dirs, args)

describe.concurrent('the admin batch prints what the hand-written commands printed', () => {
  it.live(
    'budgets set/resume, plugins install/add/update/enable/disable and packs preview/install/update',
    () =>
      Effect.gen(function* () {
        const dirs = yield* packageScratch
        const source = yield* pluginSource(dirs, 'greeter', greeterFiles)
        const vault = yield* pluginSource(dirs, 'vault', vaultFiles)
        yield* writePack(dirs)
        const parity = yield* parityRecorder(dirs)
        const check = parity.check

        // Budgets: creating one turns the built-in on, the flags validate against budgets.set's own Schema, a later set
        // merges over the stored definition, and a resume with nothing held still answers.
        yield* check('b7-budgets-set-create', ['budgets', 'set', 'daily', '--scope', 'installation', '--metric', 'calls', '--window', 'day', '--limit', '5'])
        yield* check('b7-budgets-set-invalid', [
          'budgets',
          'set',
          'hourly',
          '--scope',
          'installation',
          '--metric',
          'tokens',
          '--window',
          'rolling',
          '--limit',
          '10',
        ])
        yield* check('b7-budgets-set-incomplete', ['budgets', 'set', 'incomplete'])
        yield* check('b7-budgets-set-update', ['budgets', 'set', 'daily', '--limit', '9'])
        yield* check('b7-budgets-resume-none', ['budgets', 'resume', 'daily'])
        yield* check('b7-budgets-resume-missing', ['budgets', 'resume', 'nope'])

        // Plugins: a source that asks for a permission nobody granted (a pipe cannot be asked), a missing source, a
        // granted install and a repeat, an update with nothing to fetch, then the two toggles.
        yield* check('b7-plugins-install-no-grant', ['plugins', 'install', source])
        yield* check('b7-plugins-install-missing', ['plugins', 'install', `${dirs.root}/no-plugin`])
        // The permissions a plugin asks for: the CLI lists them and asks once; a pipe cannot be asked, so it refuses.
        yield* check('b7-plugins-install-needs-grant', ['plugins', 'install', vault])
        yield* check('b7-plugins-install', ['plugins', 'install', source, '--grant', 'trusted'])
        yield* check('b7-plugins-install-again', ['plugins', 'install', source, '--grant', 'trusted'])
        yield* check('b7-plugins-update', ['plugins', 'update'])
        yield* check('b7-plugins-update-missing', ['plugins', 'update', 'nobody'])
        yield* check('b7-plugins-disable', ['plugins', 'disable', 'greeter'])
        yield* check('b7-plugins-enable', ['plugins', 'enable', 'greeter', '--grant', 'trusted'])
        yield* check('b7-plugins-enable-missing', ['plugins', 'enable', 'nobody', '--grant', 'trusted'])

        // `plugins add` walks the onboarding steps after installing: remove first so it installs again.
        const removed = yield* setState(dirs, ['plugins', 'remove', 'greeter', '--yes'])
        assert.isTrue(removed.success, removed.output)
        yield* check('b7-plugins-add', ['plugins', 'add', source, '--grant', 'trusted'])

        // Packs: the document is read here and sent, a name resolves only on the side that runs the operation, and the
        // writes ask first (a pipe cannot be asked).
        yield* check('b7-packs-preview-doc', ['packs', 'preview', packPath(dirs)])
        yield* check('b7-packs-preview-missing', ['packs', 'preview', 'nothing-here'])
        yield* check('b7-packs-install-unconfirmed', ['packs', 'install', packPath(dirs)])
        yield* check('b7-packs-install', ['packs', 'install', packPath(dirs), '--yes'])
        yield* check('b7-packs-preview-installed', ['packs', 'preview', packPath(dirs)])
        yield* check('b7-packs-update', ['packs', 'update', 'parity-pack', '--yes'])
        yield* check('b7-packs-update-missing', ['packs', 'update', 'nope', '--yes'])
        assert.deepStrictEqual(parity.mismatches, [])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // About twenty-five in-process boots of the full CLI profile, one of them loading the greeter plugin from disk.
    300_000,
  )
})

/** The token `remoteParity` writes into `server.tokens`: its secret variable has to be set for a `--remote-url` call. */
const tokenEnv = { NOTRECODE_SECRET_ME: 'me-token' }

describe.concurrent('the same admin commands over --remote-url print what the local ones print', () => {
  it.live(
    'budgets, plugins and packs commands match locally and on the server, and the writes land there',
    () =>
      Effect.gen(function* () {
        const dirs = yield* packageScratch
        const source = yield* pluginSource(dirs, 'greeter', greeterFiles)
        const vault = yield* pluginSource(dirs, 'vault', vaultFiles)
        yield* writePack(dirs)
        const run = (args: ReadonlyArray<string>) => notre(dirs, args, tokenEnv)
        // A budget exists before the server boots, so both sides read the same definition.
        const seeded = yield* run(['budgets', 'set', 'daily', '--scope', 'installation', '--metric', 'calls', '--window', 'day', '--limit', '5'])
        assert.isTrue(seeded.success, seeded.output)
        const parity = yield* remoteParity(dirs, { expose: ['@default', '@admin'], env: tokenEnv })
        const over = (args: ReadonlyArray<string>) => notre(dirs, [...args, '--remote-url', parity.url], tokenEnv)
        const check = parity.check

        // The flags merge over the stored definition, so both sides update the same budget and print the same line.
        yield* check('b7-budgets-set-update', ['budgets', 'set', 'daily', '--limit', '9'])
        // Refusals: the input Schema in both places, a budget that holds nothing, a missing budget.
        yield* check('b7-budgets-set-invalid', [
          'budgets',
          'set',
          'hourly',
          '--scope',
          'installation',
          '--metric',
          'tokens',
          '--window',
          'rolling',
          '--limit',
          '10',
        ])
        yield* check('b7-budgets-set-incomplete', ['budgets', 'set', 'incomplete'])
        yield* check('b7-budgets-resume-none', ['budgets', 'resume', 'daily'])
        yield* check('b7-budgets-resume-missing', ['budgets', 'resume', 'nope'])

        // The permission ask happens here and the refusal reads the same as the one the operation sends back.
        yield* check('b7-plugins-install-needs-grant', ['plugins', 'install', vault])
        yield* check('b7-plugins-install-missing', ['plugins', 'install', `${dirs.root}/no-plugin`])
        yield* check('b7-plugins-update-missing', ['plugins', 'update', 'nobody'])
        // `plugins add` on an uninstalled plugin: the install runs there, the onboarding walk asks here.
        yield* check('b7-plugins-add-missing', ['plugins', 'add', `${dirs.root}/no-plugin`])

        // The document is read here and sent; a missing name is only resolved by the operation.
        yield* check('b7-packs-preview-doc', ['packs', 'preview', packPath(dirs)])
        yield* check('b7-packs-preview-missing', ['packs', 'preview', 'nothing-here'])
        yield* check('b7-packs-install-unconfirmed', ['packs', 'install', packPath(dirs)])
        yield* check('b7-packs-update-missing', ['packs', 'update', 'nope', '--yes'])

        const assertRan = (result: CliResult, expected: string) => {
          assert.isTrue(result.success, result.output)
          assert.include(result.stdout, expected)
          return result
        }
        // The writes run on the server, where a config watcher reloads the generation; their counters are therefore not
        // compared with a local run's, and what they leave behind is asserted instead (the same home, on this machine).
        assertRan(yield* over(['plugins', 'install', source, '--grant', 'trusted']), 'installed greeter 1.0.0')
        assert.include((yield* run(['plugins', 'list'])).stdout, 'greeter', 'the server wrote this home')
        assertRan(yield* over(['plugins', 'update']), 'greeter: up to date')
        assertRan(yield* over(['plugins', 'disable', 'greeter']), 'disabled greeter')
        assertRan(yield* over(['plugins', 'enable', 'greeter', '--grant', 'trusted']), 'enabled greeter')
        assertRan(yield* over(['plugins', 'remove', 'greeter', '--yes']), 'removed greeter')
        // `plugins add` installs there and walks the steps there too: the server knows the manifest's onboarding.
        const added = assertRan(yield* over(['plugins', 'add', source, '--grant', 'trusted']), 'installed greeter 1.0.0')
        assert.include(added.stdout, 'Choose a greeting')
        assert.include(added.stdout, '1 step left')

        // Packs: the document crossed the wire, the server installed it, and this home holds the skill it added.
        assertRan(yield* over(['packs', 'install', packPath(dirs), '--yes']), 'installed pack parity-pack')
        assert.include((yield* run(['skills', 'list'])).stdout, 'parity-skill')
        assertRan(yield* over(['packs', 'update', 'parity-pack', '--yes']), 'updated pack parity-pack: nothing to change')
        const preview = yield* over(['packs', 'preview', packPath(dirs)])
        assert.include(preview.stdout, 'update pack parity-pack@1.0.0')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // `notre serve` plus two full CLI profiles boot in this process, then one serve-side call per case checked.
    300_000,
  )

  it.live(
    'a @default token cannot reach the admin writes these commands make',
    () =>
      Effect.gen(function* () {
        const dirs = yield* packageScratch
        yield* writePack(dirs)
        // The installation's default exposure: plugins.install/update/enable/disable and packs.install/update are @admin,
        // because a plugin runs with this installation's authority.
        const parity = yield* remoteParity(dirs, { expose: ['@default'], env: tokenEnv })
        const refused = (args: ReadonlyArray<string>) => notre(dirs, [...args, '--remote-url', parity.url], tokenEnv)
        for (const args of [
          ['plugins', 'enable', 'greeter'],
          ['plugins', 'install', `${dirs.root}/greeter`, '--grant', 'trusted'],
          ['packs', 'install', packPath(dirs), '--yes'],
        ] as const) {
          const result = yield* refused(args)
          assert.isFalse(result.success, `notre ${args.join(' ')} on a @default token: ${result.output}`)
          assert.include(result.failure?.message ?? '', 'refused', 'the refusal names the operation and who refused it')
          assert.include(result.failure?.hint ?? '', 'server.expose', 'the hint says how to allow it')
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One `notre serve` and three refusals: over 2 s at load 30.
    120_000,
  )
})
