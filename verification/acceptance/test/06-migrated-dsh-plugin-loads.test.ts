import { assert, describe, it } from '@effect/vitest'
import { PromptLibrary, PromptMutation } from '@notrecode/prompt-stash/contracts'
import { Effect, Path, Schema } from 'effect'
import { buildCli, installation, json, notreOk, platform } from './support/installation.ts'

/** The whole installation step: one file that hands the migrated plugin to the plugin host. */
const promptStashFile = `import { promptStashPlugin } from '@notrecode/prompt-stash'

export default promptStashPlugin()
`

describe('criterion 6: a migrated DSH plugin (prompt-stash) loads in the runtime', () => {
  it.live(
    'dropped into the installation plugin directory, its operations answer `notre op run` and an agent that lists them as tools',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const cli = yield* buildCli
        const where = yield* installation()
        yield* where.writePlugin('prompt-stash.plugin.ts', promptStashFile)
        yield* where.writeConfig({
          plugins: {
            builtin: {
              'agent-loop': { config: { agents: [{ id: 'librarian', description: 'Keeps the prompt library.', tools: ['prompts.list', 'prompts.save'] }] } },
            },
          },
        })

        // CLI: the DSH Host API `save`/`state` are now operations, called through the same encoded boundary as any other.
        const saved = yield* Schema.decodeUnknownEffect(PromptMutation)(
          yield* json((yield* notreOk(cli, where, ['op', 'run', 'prompts.save', '{"text":"Review the diff before merging.","expectedRevision":null}'])).stdout),
        )
        assert.strictEqual(saved.kind, 'applied')
        assert.strictEqual(saved.prompts.length, 1)
        assert.strictEqual(saved.prompts[0]?.title, 'Review the diff before merging.', 'an omitted title is the first line, as in DSH')
        const ops = (yield* notreOk(cli, where, ['op', 'run', 'operations.explain', '{"operation":"prompts.list"}'])).stdout
        assert.include(ops, '"winner": "prompt-stash/')

        // Agent: the same operations are tools (`prompts_save`, `prompts_list`) for an agent that allows them.
        const script = path.join(where.root, 'turns.json')
        yield* where.writeText(
          script,
          JSON.stringify([
            { toolCalls: [{ name: 'prompts_save', params: { text: 'Write the regression test first.', title: 'TDD', expectedRevision: null } }] },
            { toolCalls: [{ name: 'prompts_list', params: { search: 'tdd' } }] },
            { text: ['Saved it as TDD.'] },
          ]),
        )
        const turn = yield* notreOk(cli, where, ['chat', 'new', 'Stash a prompt about writing the test first', '--agent', 'librarian', '--yes'], {
          NOTRECODE_SCRIPTED_MODEL: script,
        })
        assert.include(turn.stdout, 'Saved it as TDD.')
        assert.include(turn.stderr, '[tool prompts.save]')
        assert.include(turn.stderr, '[tool prompts.list]')
        assert.notInclude(turn.stderr, '[failed]', turn.stderr)
        const threadId = (yield* notreOk(cli, where, ['threads', 'list'])).stdout.split('\t')[0] ?? ''
        const transcript = (yield* notreOk(cli, where, ['threads', 'show', threadId])).stdout
        // `threads show` prints `kind:id`, and the agent's id already carries its kind (`agent:librarian`), so it is not
        // prefixed twice (dogfooding F20; the unit test is plugins/threads/test/w2-threads.test.ts).
        assert.include(transcript, 'agent:librarian', 'the agent wrote as itself')

        const library = yield* Schema.decodeUnknownEffect(PromptLibrary)(yield* json((yield* notreOk(cli, where, ['op', 'run', 'prompts.list', '{}'])).stdout))
        assert.deepStrictEqual(
          library.prompts.map(prompt => prompt.title),
          ['TDD', 'Review the diff before merging.'],
          'the agent saved through the same operation; newest edit first',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Bundling plus six CLI processes, one of them an agent turn.
    60_000,
  )
})
