import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-plugin/testing'
import { recordOutput } from '@notrecode/cli-plugin/testing/recording'
import { scratch } from '@notrecode/cli-plugin/testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Homes, projects, page and space ids and millis: placeholders, so the recording survives a rerun. */
const placeholders = (home: string, project: string, text: string) => [
  [home, '<home>'] as const,
  [project, '<project>'] as const,
  ...[...text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu)].map(match => [match[0], '<id>'] as const),
  ...[...text.matchAll(/\b1[0-9]{12}\b/gu)].map(match => [match[0], '<millis>'] as const),
]

/**
 * The recorded spaces session the catalog page and the feature proof cite (AGENTS.md golden rule 9). It walks the same
 * commands a person does once: enable the opt-in built-in, create a team space, add a page, append an agent edit to it,
 * read the merged body, and list the revisions the edits wrote.
 */
describe('spaces in the CLI', () => {
  live(
    'notre spaces builds a page tree, appends an edit and lists the revisions',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const session: Array<string> = []
        const step = (command: string, result: { readonly output: string }) => session.push(`$ ${command}`, result.output.trimEnd(), '')

        const enabled = yield* run(['plugins', 'enable', 'spaces'])
        assert.isTrue(enabled.success, enabled.output)
        assert.include(enabled.output, 'enabled spaces')
        step('notre plugins enable spaces', enabled)

        const created = yield* run(['spaces', 'create', '--title', 'Launch plan', '--scope', '{"kind":"team"}'])
        assert.isTrue(created.success, created.output)
        assert.include(created.output, 'launch-plan', 'the slug comes from the title and is what an agent addresses')
        step('notre spaces create --title "Launch plan" --scope \'{"kind":"team"}\'', created)

        const page = yield* run(['spaces', 'page', 'create', 'launch-plan', 'Plan', '--text', '# Plan\n\n- freeze at 18:00\n'])
        assert.isTrue(page.success, page.output)
        assert.include(page.output, 'launch-plan/plan')
        step("notre spaces page create launch-plan Plan --text $'# Plan\\n\\n- freeze at 18:00\\n'", page)

        const appended = yield* run(['spaces', 'page', 'append', 'launch-plan/plan', '--text', 'Agent: risks listed.\n'])
        assert.isTrue(appended.success, appended.output)
        assert.include(appended.output, 'Agent: risks listed.')
        step("notre spaces page append launch-plan/plan --text $'Agent: risks listed.\\n'", appended)

        const read = yield* run(['spaces', 'page', 'read', 'launch-plan/plan'])
        assert.isTrue(read.success, read.output)
        assert.include(read.output, 'launch-plan/plan')
        assert.include(read.output, 'freeze at 18:00')
        assert.include(read.output, 'Agent: risks listed.', 'the agent edit is in the body the CLI reads')
        step('notre spaces page read launch-plan/plan', read)

        const history = yield* run(['spaces', 'page', 'history', 'launch-plan/plan'])
        assert.isTrue(history.success, history.output)
        assert.include(history.stdout, 'REV')
        assert.include(history.stdout, 'agent', 'both edits are agent revisions')
        step('notre spaces page history launch-plan/plan', history)

        // A page nobody wrote keeps the page's own not-found and a next step (obvious-or-guided), never a bare error.
        const missing = yield* run(['spaces', 'page', 'read', 'launch-plan/missing'])
        assert.isFalse(missing.success)
        assert.include(missing.failure?.message ?? '', 'PageNotFound')
        assert.include(missing.failure?.hint ?? '', 'list the tree')

        const text = session.join('\n')
        const path = yield* Path.Path
        yield* recordOutput({
          directory: path.resolve(import.meta.dirname, '..', 'artifacts'),
          name: 'spaces-session',
          command:
            'notre spaces … (one session: enable the built-in, create a team space, create a page, append an agent edit, read the merged body, list its revisions)',
          text,
          replace: placeholders(dirs.home, dirs.project, text),
        })
      }),
    // Six in-process CLI boots of the full profile, each opening the scratch home's SQLite file: measured ~1.2 s per run.
    60_000,
  )
})
