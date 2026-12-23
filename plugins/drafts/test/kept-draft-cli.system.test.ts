import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'
import { Effect } from 'effect'

/**
 * A person's kept draft from the terminal: `notre drafts kept` reads what their composer holds, `notre drafts keep` writes
 * it, and a write made from an older read changes nothing. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/drafts/artifacts/kept-draft.txt`.
 */
describe('notre drafts kept', () => {
  // Planted fault: a keep that ignores its base answers "kept: yes" to the second device and its words replace the first's.
  it.live(
    'reads what another device kept, and a write over an older read changes nothing (recorded session)',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const enabled = yield* run(['plugins', 'enable', 'drafts'])
        assert.isTrue(enabled.success, enabled.output)

        const first = ['drafts', 'keep', 'thread-abc', '--text', 'Freeze at 18:00', '--base', '0', '--write', 'laptop-1']
        const stale = ['drafts', 'keep', 'thread-abc', '--text', 'Freeze tomorrow', '--base', '0', '--write', 'phone-1']
        const read = ['drafts', 'kept', 'thread-abc']
        const session: Array<{ readonly args: ReadonlyArray<string>; readonly output: string }> = []
        for (const args of [first, read, stale, read]) {
          const result = yield* run(args)
          assert.isTrue(result.success, result.output)
          session.push({ args, output: result.output.trimEnd() })
        }
        const [kept, before, refused, after] = session.map(step => step.output)

        assert.include(kept, 'kept: yes')
        assert.include(before, 'Freeze at 18:00')
        assert.include(refused, 'it changed since')
        assert.include(refused, 'Freeze at 18:00', 'the refusal answers the draft as it is, to join with')
        assert.strictEqual(after, before, 'the refused write left nothing')

        const quoted = (args: ReadonlyArray<string>) => args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')
        const [opening, ...rest] = session
        yield* recordOutput({
          directory: 'plugins/drafts/artifacts',
          name: 'kept-draft',
          command: `notre ${quoted(opening?.args ?? [])}`,
          text: `${[opening?.output ?? '', ...rest.map(step => `$ notre ${quoted(step.args)}\n${step.output}`)].join('\n\n')}\n`,
          replace: [[dirs.root, '<tmp>']],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Five starts of the real CLI on a scratch home.
    60_000,
  )
})
