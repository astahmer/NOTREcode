import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer)), timeout)

const patch = `- id: dshfiles-policies
  name: '@dshfiles/policies'
  config:
    rules:
      - name: no force push
        tool: bash
        match: git push.*--force
        reason: rewrites shared history
      - name: no github writes
        tool: mcp__github__*
      - name: odd tool
        tool: SomeDshOnlyTool
`

describe('notre dsh policies', () => {
  // Two one-shot boots of the CLI with dsh-compat and policies: longer than the 2 s default on a loaded machine.
  live(
    'previews the DSH profile’s deny rules as native policies, then saves them',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const profile = path.join(dirs.root, 'dsh-profile')
        yield* fs.makeDirectory(profile, { recursive: true })
        yield* fs.writeFileString(path.join(profile, 'cordis.patch.yml'), patch)
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({ plugins: { builtin: { 'dsh-compat': { enabled: true }, policies: { enabled: true } } } }),
        )
        const transcript: Array<string> = []
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* runCliIn({ home: dirs.home, project: dirs.project, args })

            const rendered = result.failure === undefined ? result.output : `${result.output}error: ${result.failure.message}\nhint: ${result.failure.hint}\n`
            transcript.push(`$ notre ${args.join(' ')}\n${rendered}`)
            return result
          })
        const preview = yield* notre(['dsh', 'policies', profile])
        assert.isTrue(preview.success, preview.output)
        assert.include(preview.stdout, 'no force push\tbash → shell.run\t/git push.*--force/')
        assert.include(preview.stdout, 'no github writes\tmcp__github__* → mcp.github.*')
        assert.include(preview.stdout, 'not converted: odd tool (SomeDshOnlyTool)')
        assert.include(preview.stderr, 'Nothing was saved')
        const saved = yield* notre(['dsh', 'policies', profile, '--apply', '--confirm'])
        assert.isTrue(saved.success, saved.output)
        assert.include(saved.stderr, 'Saved 2 native rule(s)')
        const listed = yield* notre(['policies', 'list'])
        assert.include(listed.stdout, 'no force push')
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'dsh-policies',
          command: 'pnpm exec vitest run apps/cli/test/dsh-policies.test.ts  # NOTRECODE_SCREENSHOTS=1 refreshes this file',
          text: transcript.join('\n'),
          replace: [
            [profile, '<dsh-profile>'],
            [dirs.home, '<home>'],
            [dirs.project, '<project>'],
          ],
        })
      }),
    60_000,
  )

  // `notre --help` lists the built-in snapshot when a project has no manifest of its own; that snapshot holds what a
  // default installation exposes, so it cannot know a group this project's config enables. Judging words against it
  // refused `notre dsh …` as "unknown command" (the closest snapshot root was `ps`). The snapshot lists; it never condemns.
  live('never refuses a command this project enables because the built-in snapshot lacks it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const dirs = yield* scratch
      yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: { 'dsh-compat': { enabled: true } } } }))
      const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
      // A word no table holds is still refused before any boot, naming the command that was meant.
      const typo = yield* notre(['thrads', '--help'])
      assert.isFalse(typo.success)
      assert.include(typo.failure?.hint ?? '', 'Did you mean notre threads?')
      // A word this project enables is not a typo, even while this project has no manifest yet.
      const enabled = yield* notre(['dsh', '--help'])
      assert.isTrue(enabled.success, `${enabled.failure?.message ?? ''} ${enabled.failure?.hint ?? ''}`)
    }),
  )
})
