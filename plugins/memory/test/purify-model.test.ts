import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Path, Ref, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { memoryList, memoryPin, memoryPurify } from '../src/contracts.ts'
import { memoryPlugin } from '../src/index.ts'
import { addNote, alice, database } from './harness.ts'

/**
 * A rules judge standing in for `decide.ask`, as `rerank.test.ts` loads one: a real implementation of the seam, not a
 * mock of our own code. It records every question so a test can prove what the judge read and that it was never asked.
 */
const RulesAsk = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge for memory purify: fails when the evidence says the note is stale.',
  input: Schema.Struct({
    question: Schema.String,
    criteria: Schema.String,
    evidence: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    verdict: Schema.String,
    reason: Schema.String,
    decidedBy: Schema.String,
    model: Schema.NullOr(Schema.String),
    costMicros: Schema.Int,
  }),
})

interface AskRecord {
  readonly evidence: string
  readonly model: string | null
}

const judgePlugin = (options: { readonly calls: Ref.Ref<ReadonlyArray<AskRecord>>; readonly verdict: (evidence: string) => 'pass' | 'fail' | 'abstain' }) =>
  definePlugin({
    id: 'memory-test-purify-judge',
    version: '0.0.0',
    operations: [RulesAsk],
    setup: Effect.succeed([
      contribute(RulesAsk).impl({
        name: 'rules',
        strength: 'default',
        run: input => {
          const evidence = input.evidence ?? ''
          return Ref.update(options.calls, calls => [...calls, { evidence, model: input.model ?? null }]).pipe(
            Effect.as({
              verdict: options.verdict(evidence),
              reason: options.verdict(evidence) === 'fail' ? 'Deploys no longer use that target.' : 'The note still holds.',
              decidedBy: 'memory-test/rules-judge',
              model: input.model ?? null,
              costMicros: 0,
            }),
          )
        },
      }),
    ]),
  })

const asked = (calls: Ref.Ref<ReadonlyArray<AskRecord>>) => Ref.get(calls)

/** A repository like the one `purify.test.ts` builds: `src/gone.ts` is deleted, `src/kept.ts` stays. */
const makeRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'memory-purify-model-' })
  const git = (...args: ReadonlyArray<string>) =>
    Effect.flatMap(
      spawner.exitCode(
        ChildProcess.make('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
          cwd: root,
          extendEnv: true,
          stdin: 'ignore',
        }),
      ),
      exitCode => (Number(exitCode) === 0 ? Effect.void : Effect.die(new Error(`git ${args.join(' ')} exited ${exitCode}`))),
    )
  yield* fs.makeDirectory(path.join(root, 'src'))
  yield* fs.writeFileString(path.join(root, 'src/gone.ts'), 'export const gone = 1\n')
  yield* fs.writeFileString(path.join(root, 'src/kept.ts'), 'export const kept = 1\n')
  yield* git('init', '--quiet', '--initial-branch=main')
  yield* git('add', '.')
  yield* git('commit', '--quiet', '-m', 'start')
  yield* git('rm', '--quiet', 'src/gone.ts')
  yield* git('commit', '--quiet', '-m', 'delete src/gone.ts')

  return root
}).pipe(Effect.orDie)

const storedTexts = (kernel: KernelShape) => Effect.map(kernel.invoke(memoryList, {}), notes => new Map(notes.map(note => [note.id, note.text] as const)))

describe('memory.purify model pass', () => {
  it.live('preview counts the residue notes and redacted bytes, and no secret reaches the judge', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository
      const calls = yield* Ref.make<ReadonlyArray<AskRecord>>([])
      const kernel = yield* makeKernel([
        memoryPlugin({
          search: 'like',
          purifyModel: 'decide',
          purifyMaxBytes: 10_000,
          purifyModelName: 'test/route',
          redactLiterals: ['top-secret-hunter2'],
        }),
        judgePlugin({ calls, verdict: () => 'pass' }),
      ])
      const as = alice(root)
      const secret = yield* addNote(
        kernel,
        { scope: 'personal', kind: 'feedback', text: 'Never paste top-secret-hunter2 or ghp_abcdefghijklmnopqrstuvwxyz0123456789 into a review.' },
        as,
      )
      const plain = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Keep the parser pure and the reply short.' }, as)
      const pinned = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Always check the imports by hand.' }, as)
      yield* kernel.invoke(memoryPin, { id: pinned.id, pinned: true }).pipe(withInvocation(as))
      const gone = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run src/gone.ts before saving.' }, as)

      const { modelPass, proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.strictEqual(modelPass.state, 'ran')
      assert.strictEqual(modelPass.notes, 2, 'only the residue notes count: pinned and deterministically proposed notes are out')
      const texts = yield* storedTexts(kernel)
      const expectedBytes = [secret.id, plain.id].reduce((sum, id) => sum + new TextEncoder().encode(texts.get(id) ?? '').length, 0)
      assert.strictEqual(modelPass.bytes, expectedBytes, 'the preview counts the redacted bytes that leave')
      assert.strictEqual(modelPass.route, 'test/route')

      const questions = yield* asked(calls)
      assert.strictEqual(questions.length, 2, 'one question per residue note')
      assert.deepStrictEqual(
        questions.map(question => question.evidence).sort(),
        [plain.id, secret.id].map(id => texts.get(id) ?? '').sort(),
        'the evidence is each redacted note text',
      )
      for (const question of questions) {
        assert.notInclude(question.evidence, 'top-secret-hunter2')
        assert.notInclude(question.evidence, 'ghp_')
        assert.strictEqual(question.model, 'test/route', 'the configured route reaches decide.ask')
      }
      const secretEvidence = questions.find(question => question.evidence !== texts.get(plain.id))?.evidence ?? ''
      assert.include(secretEvidence, '[REDACTED:')
      const proposed = proposal?.items.flatMap(item => item.before.map(before => before.id)) ?? []
      assert.include(proposed, gone.id, 'the deterministic item still stores alongside the preview')
      assert.notInclude(proposed, pinned.id, 'a pinned note is never sent to the judge')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('over the cap the whole pass refuses, the judge is never called, and deterministic items still store', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository
      const calls = yield* Ref.make<ReadonlyArray<AskRecord>>([])
      const kernel = yield* makeKernel([
        memoryPlugin({ search: 'like', purifyModel: 'decide', purifyMaxBytes: 8 }),
        judgePlugin({ calls, verdict: () => 'fail' }),
      ])
      const as = alice(root)
      const residue = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Keep the parser pure and the reply short.' }, as)
      const gone = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run src/gone.ts before saving.' }, as)

      const { modelPass, proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.strictEqual(modelPass.state, 'refused-over-cap')
      assert.strictEqual(modelPass.notes, 1)
      assert.isAbove(modelPass.bytes, 8)
      assert.strictEqual((yield* asked(calls)).length, 0, 'no partial batch is sent')
      if (proposal === null) return assert.fail('the deterministic proposal still stores')
      const proposed = proposal.items.flatMap(item => item.before.map(before => before.id))
      assert.include(proposed, gone.id, 'the deterministic item still stores')
      assert.notInclude(proposed, residue.id, 'nothing from the refused model pass is proposed')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('without a byte cap the pass refuses and calls no judge', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository
      const calls = yield* Ref.make<ReadonlyArray<AskRecord>>([])
      const kernel = yield* makeKernel([memoryPlugin({ search: 'like', purifyModel: 'decide' }), judgePlugin({ calls, verdict: () => 'fail' })])
      const as = alice(root)
      yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Keep the parser pure and the reply short.' }, as)

      const { modelPass, proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.strictEqual(modelPass.state, 'refused-no-cap')
      assert.strictEqual((yield* asked(calls)).length, 0)
      assert.isNull(proposal)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('with the model off by default the judge is never called', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository
      const calls = yield* Ref.make<ReadonlyArray<AskRecord>>([])
      const kernel = yield* makeKernel([memoryPlugin({ search: 'like' }), judgePlugin({ calls, verdict: () => 'fail' })])
      const as = alice(root)
      yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Keep the parser pure and the reply short.' }, as)

      const { modelPass, proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.strictEqual(modelPass.state, 'off')
      assert.strictEqual(modelPass.notes, 1, 'the preview still counts what a model pass would send')
      assert.strictEqual(modelPass.route, 'decide default')
      assert.strictEqual((yield* asked(calls)).length, 0, 'off asks no judge')
      assert.isNull(proposal)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a judge fail becomes an archive item with the model’s reason, and a pass adds nothing', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository
      const calls = yield* Ref.make<ReadonlyArray<AskRecord>>([])
      const kernel = yield* makeKernel([
        memoryPlugin({ search: 'like', purifyModel: 'decide', purifyMaxBytes: 10_000 }),
        judgePlugin({ calls, verdict: evidence => (evidence.includes('Render') ? 'fail' : 'pass') }),
      ])
      const as = alice(root)
      const wrong = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Deploys always go through Render.' }, as)
      const right = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Always run the parser checks before merging.' }, as)

      const { modelPass, proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.strictEqual(modelPass.state, 'ran')
      assert.strictEqual((yield* asked(calls)).length, 2, 'one question per residue note')
      if (proposal === null) return assert.fail('the failed note is proposed for archive')
      assert.strictEqual(proposal.items.length, 1)
      const item = proposal.items[0]
      assert.strictEqual(item?.action, 'archive')
      assert.deepStrictEqual(
        item?.before.map(before => before.id),
        [wrong.id],
      )
      assert.include(item?.reason ?? '', 'Model judge: ', 'the reason names the model pass it came from')
      assert.include(item?.reason ?? '', 'Deploys no longer use that target.')
      assert.notInclude(
        proposal.items.flatMap(entry => entry.before.map(before => before.id)),
        right.id,
        'a pass adds nothing',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('dryRun returns the preview, stores no proposal, and calls no judge', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository
      const calls = yield* Ref.make<ReadonlyArray<AskRecord>>([])
      const kernel = yield* makeKernel([
        memoryPlugin({ search: 'like', purifyModel: 'decide', purifyMaxBytes: 10_000 }),
        judgePlugin({ calls, verdict: () => 'fail' }),
      ])
      const as = alice(root)
      yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run src/gone.ts before saving.' }, as)
      yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Keep the parser pure and the reply short.' }, as)

      const { modelPass, proposal } = yield* kernel.invoke(memoryPurify, { dryRun: true }).pipe(withInvocation(as))
      assert.strictEqual(modelPass.state, 'preview', 'a dry run that would run says so, unlike a pass turned off')
      assert.strictEqual(modelPass.notes, 1, 'the dry run previews the residue the judge would read')
      assert.isAbove(modelPass.bytes, 0)
      assert.strictEqual((yield* asked(calls)).length, 0, 'dryRun calls no judge')
      assert.isNull(proposal, 'dryRun stores no proposal')
      const again = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.isNotNull(again.proposal, 'the notes were not consumed by the dry run')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
