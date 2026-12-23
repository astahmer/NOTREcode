import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type CliResult, runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'

describe('notre packs and skills', () => {
  it.live(
    'preview, install, list, export, update and remove a Claude Code plugin folder as a pack; skills list and show',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cli-packs-' })
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        yield* fs.makeDirectory(project, { recursive: true })
        const repository = path.resolve(import.meta.dirname, '..', '..', '..')
        const folder = path.join(repository, 'plugins', 'plugin-manager', 'test', 'fixtures', 'claude-marketplace', 'plugins', 'review-kit')
        const replace = [
          [root, '<tmp>'],
          [repository, '<repo>'],
        ] as const
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project, args })
        const record = (name: string, args: ReadonlyArray<string>, result: CliResult) =>
          recordOutput({
            directory: 'apps/cli/artifacts',
            name,
            command: `notre ${args.map(arg => replace.reduce((text, [from, to]) => text.replaceAll(from, to), arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}`,
            text: `${result.output}${result.failure === undefined ? '' : `error: ${result.failure.message}\nhint: ${result.failure.hint}\n[exit ${result.exitCode}]\n`}`,
            replace,
          })

        const previewArgs = ['packs', 'preview', folder]
        const preview = yield* notre(...previewArgs)
        assert.isTrue(preview.success, preview.output)
        assert.include(preview.stdout, 'preview: install Claude Code plugin review-kit@1.2.0')
        assert.include(preview.stdout, '+ agent   agent reviewer, 5 tools  [plugins.configure]')
        assert.include(preview.stdout, 'not mapped (9):')
        assert.include(preview.stdout, 'external-hooks')
        assert.notInclude(preview.stdout, '? hooks/hooks.json PreToolUse (Bash)')
        // A preview claims no result and names the one command that applies it: `installed pack …` is what a write says.
        assert.notInclude(preview.stdout, 'installed pack', 'a preview is not a result')
        assert.notInclude(preview.stdout, 'undo: ', 'and there is nothing to undo yet')
        assert.include(preview.stderr, 'nothing applied yet')
        assert.include(preview.stderr, `notre packs install ${folder}`, 'the one command that applies what it listed')
        yield* record('packs-preview', previewArgs, preview)

        const unconfirmed = yield* notre('packs', 'install', folder)
        assert.include(unconfirmed.failure?.hint ?? '', '--yes', 'a pipe cannot be asked')
        const installArgs = ['packs', 'install', folder, '--yes']
        const installed = yield* notre(...installArgs)
        assert.isTrue(installed.success, installed.output)
        assert.include(installed.stdout, 'installed pack review-kit: 11 added, 2 changed')
        assert.include(installed.stdout, 'undo: notre packs remove review-kit')
        assert.notInclude(installed.stdout, 'preview:', 'a write reports what it did, not what it would do')
        yield* record('packs-install-claude', installArgs, installed)

        const listArgs = ['packs', 'list']
        const listed = yield* notre(...listArgs)
        assert.include(listed.stdout, 'review-kit@1.2.0  (installed)')
        assert.include(listed.stdout, 'agents: reviewer, scribe')
        yield* record('packs-list-installed', listArgs, listed)

        const skillsArgs = ['skills', 'list']
        const skills = yield* notre(...skillsArgs)
        assert.include(skills.stdout, 'release-notes  (installed, pack review-kit)  Write a changelog entry in Keep a Changelog format.')
        yield* record('skills-list', skillsArgs, skills)
        const show = yield* notre('skills', 'show', 'release-notes')
        assert.include(show.stdout, 'Use templates/entry.md')

        const exportArgs = ['packs', 'export', 'team', '--include', 'agents,skills', '--version', '1.0.0']
        const exported = yield* notre(...exportArgs)
        const document = JSON.parse(exported.stdout)
        assert.deepStrictEqual(
          document.agents.map((agent: { readonly id: string }) => agent.id),
          ['reviewer', 'scribe'],
        )
        assert.deepStrictEqual(document.plugins, [])
        yield* record('packs-export', exportArgs, exported)

        const updateArgs = ['packs', 'update', 'review-kit', '--yes']
        const updated = yield* notre(...updateArgs)
        assert.isTrue(updated.success, updated.output)
        assert.include(updated.stdout, 'updated pack review-kit: nothing to change', 'the same version re-applies nothing')
        yield* record('packs-update', updateArgs, updated)

        const removeArgs = ['packs', 'remove', 'review-kit', '--yes']
        const removed = yield* notre(...removeArgs)
        assert.isTrue(removed.success, removed.output)
        assert.include(removed.stdout, 'removed  agent reviewer')
        assert.include(removed.stdout, 'removed  skill release-notes')
        yield* record('packs-remove', removeArgs, removed)
        assert.notInclude((yield* notre('skills', 'list')).stdout, 'release-notes')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Eleven full CLI boots (every capability), each with SQLite stores and a plugin generation per change.
    30_000,
  )
})
