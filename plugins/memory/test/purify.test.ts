import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, FileSystem, Path } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { memoryList, memoryPin, memoryPurify } from '../src/contracts.ts'
import { memoryPlugin } from '../src/index.ts'
import { addNote, alice, database } from './harness.ts'

const renamedContent = 'export const rule = "keep the parser pure"\n'

/** A repository whose history deletes `src/gone.ts` and renames `src/old-name.ts` to `src/new-name.ts`; removed with the scope. */
const makeRepository = (options: { readonly manifest: boolean }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'memory-purify-' })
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
    yield* fs.writeFileString(path.join(root, 'src/old-name.ts'), renamedContent)
    yield* fs.writeFileString(path.join(root, 'src/kept.ts'), 'export const kept = 1\nexport function keepMe() { return kept }\n')
    if (options.manifest) yield* fs.writeFileString(path.join(root, 'package.json'), `${JSON.stringify({ scripts: { lint: 'x' } })}\n`)
    yield* git('init', '--quiet', '--initial-branch=main')
    yield* git('add', '.')
    yield* git('commit', '--quiet', '-m', 'start')
    yield* git('mv', 'src/old-name.ts', 'src/new-name.ts')
    yield* git('rm', '--quiet', 'src/gone.ts')
    yield* git('commit', '--quiet', '-m', 'move and delete')

    return root
  }).pipe(Effect.orDie)

const repository = makeRepository({ manifest: true })

describe('memory.purify', () => {
  it.live('proposes archiving a note naming a deleted path and rewriting one naming a renamed path, and skips a pinned note', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const gone = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run the checks in `src/gone.ts` first.' }, as)
      const renamed = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'The parser rule lives in src/old-name.ts:1.' }, as)
      const pinned = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Never edit src/gone.ts by hand.' }, as)
      const kept = yield* addNote(kernel, { scope: 'personal', kind: 'user', text: 'I maintain src/kept.ts.' }, as)
      const project = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'src/gone.ts held the old checks.' }, as)
      const elsewhere = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'See docs/guide.md in the other repo.' }, as)
      yield* kernel.invoke(memoryPin, { id: pinned.id, pinned: true }).pipe(withInvocation(as))

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      assert.strictEqual(proposal.source, 'purify')
      const byNote = new Map(proposal.items.flatMap(item => item.before.map(before => [before.id, item] as const)))
      assert.strictEqual(byNote.get(gone.id)?.action, 'archive', 'a note naming a deleted path is proposed for archive')
      assert.include(byNote.get(gone.id)?.reason ?? '', 'src/gone.ts')
      assert.strictEqual(byNote.get(renamed.id)?.action, 'rewrite', 'a note naming a renamed path is proposed for rewrite')
      assert.strictEqual(byNote.get(renamed.id)?.text, 'The parser rule lives in src/new-name.ts:1.')
      assert.isFalse(byNote.has(pinned.id), 'a pinned note is skipped')
      assert.isFalse(byNote.has(kept.id), 'a path still on the default branch is fine')
      assert.isFalse(byNote.has(project.id), 'project notes are outside the default kinds')
      assert.isFalse(byNote.has(elsewhere.id), 'a path whose top folder is not in this repository is not judged')
      assert.strictEqual((yield* kernel.invoke(memoryList, {})).length, 6, 'purify only proposes')

      const again = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.isNull(again.proposal, 'a note already in an open proposal is not proposed twice')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a pinned note says so and unpinning brings it back into purify', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Never edit src/gone.ts by hand.' }, as)
      const pinned = yield* kernel.invoke(memoryPin, { id: note.id, pinned: true })
      assert.isTrue(pinned.pinned)
      assert.isNull((yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))).proposal)

      const unpinned = yield* kernel.invoke(memoryPin, { id: note.id, pinned: false })
      assert.isUndefined(unpinned.pinned)
      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(
        proposal?.items.map(item => item.action),
        ['archive'],
      )
      const missing = yield* Effect.flip(kernel.invoke(memoryPin, { id: 'nope', pinned: true }))
      assert.strictEqual(missing._tag, 'MemoryNoteNotFound')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('proposes archiving a note naming a symbol no longer in the repository, and leaves one the repository still defines alone', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const gone = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Call `goneSymbol` to build the reply.' }, as)
      const kept = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Call `keepMe` to build the reply.' }, as)
      const pinned = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Call `goneSymbol` when debugging.' }, as)
      const both = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Check `src/gone.ts` before calling `goneSymbol`.' }, as)
      yield* kernel.invoke(memoryPin, { id: pinned.id, pinned: true }).pipe(withInvocation(as))

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      const byNote = new Map(proposal.items.flatMap(item => item.before.map(before => [before.id, item] as const)))
      assert.strictEqual(byNote.get(gone.id)?.action, 'archive', 'a note naming a vanished symbol is proposed for archive')
      assert.include(byNote.get(gone.id)?.reason ?? '', 'goneSymbol')
      assert.isFalse(byNote.has(kept.id), 'a symbol the repository still defines is fine')
      assert.isFalse(byNote.has(pinned.id), 'a pinned note is skipped')
      assert.strictEqual(byNote.get(both.id)?.action, 'archive')
      assert.include(byNote.get(both.id)?.reason ?? '', 'src/gone.ts', 'a path proposal keeps its place over a symbol')
      assert.notInclude(byNote.get(both.id)?.reason ?? '', 'goneSymbol')
      assert.strictEqual(proposal.items.filter(item => item.before.some(before => before.id === both.id)).length, 1, 'one note gets at most one item')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('proposes archiving a note naming a script package.json no longer has, and leaves a present script alone', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const gone = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run `node --run gone-script` before saving.' }, as)
      const kept = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run `node --run lint` before saving.' }, as)
      const pnpm = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run `pnpm run gone-script` before saving.' }, as)
      const pnpmShort = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run `pnpm gone-script` before saving.' }, as)
      const builtins = yield* addNote(
        kernel,
        { scope: 'personal', kind: 'feedback', text: 'Run `pnpm install`, then `pnpm exec vitest` and `pnpm --filter web build`.' },
        as,
      )

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      const byNote = new Map(proposal.items.flatMap(item => item.before.map(before => [before.id, item] as const)))
      assert.strictEqual(byNote.get(gone.id)?.action, 'archive', 'a note naming a missing script is proposed for archive')
      assert.include(byNote.get(gone.id)?.reason ?? '', 'gone-script')
      assert.include(byNote.get(gone.id)?.reason ?? '', 'package.json')
      assert.isFalse(byNote.has(kept.id), 'a script package.json still has is fine')
      assert.strictEqual(byNote.get(pnpm.id)?.action, 'archive')
      assert.isFalse(byNote.has(pnpmShort.id), 'a bare pnpm word may be a pnpm command, not a script')
      assert.isFalse(byNote.has(builtins.id), 'pnpm commands and flags are not scripts')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('calls no script missing when the repository has no root package.json', () =>
    Effect.gen(function* () {
      const root = yield* makeRepository({ manifest: false })
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run `node --run lint` before saving.' }, as)

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.isNull(proposal, 'an unreadable manifest is no evidence a script is gone')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a rewrite item carries the sha256 of the renamed file at the checked commit', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const renamed = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'The parser rule lives in src/old-name.ts:1.' }, as)
      const digest = yield* Digest.Digest
      const expected = yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(renamedContent))

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      const item = proposal.items.find(candidate => candidate.before.some(before => before.id === renamed.id))
      assert.strictEqual(item?.action, 'rewrite')
      assert.deepStrictEqual(item?.evidence, [{ path: 'src/new-name.ts', sha256: expected }], 'the renamed path is hashed at the commit')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(Digest.layerWebCrypto), Effect.provide(NodeServices.layer)),
  )

  it.live('proposes merging two notes of one scope and kind that share most of their words, naming both', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const left = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Always run the parser checks before merging a patch.' }, as)
      const right = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Always run the parser checks before merging a change.' }, as)

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      assert.strictEqual(proposal.items.length, 1)
      const item = proposal.items[0]
      assert.strictEqual(item?.action, 'merge')
      assert.sameMembers(item?.before.map(before => before.id) ?? [], [left.id, right.id], 'the merge item names both notes')
      assert.strictEqual(item?.before.length, 2)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('age alone never proposes a note: an old clean note gives no proposal', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'The parser keeps src/kept.ts pure.' }, as)

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.isNull(proposal, 'nothing stale and no duplicate means no item, however old the note is')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.effect('orders proposed items oldest note first', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const older = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run src/gone.ts before saving.' }, as)
      yield* TestClock.adjust('1 hour')
      const newer = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Always run src/gone.ts first.' }, as)

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(
        proposal?.items.map(item => item.before[0]?.id),
        [older.id, newer.id],
        'the older note comes first',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live("a note filed from a thread workspace is the repository's own, even when run from another workspace", () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const workspace = (thread: string) => `${root}-threads/thread-${thread}`
      const fromThread = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run src/gone.ts first.' }, alice(workspace('a1')))
      const otherRepository = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run src/gone.ts too.' }, alice(`${root}-other`))

      const { proposal } = yield* kernel.invoke(memoryPurify, {}).pipe(withInvocation(alice(workspace('b2'))))
      const proposed = proposal?.items.flatMap(item => item.before.map(before => before.id)) ?? []
      assert.deepStrictEqual(proposed, [fromThread.id], 'the thread workspace maps to its repository; another repository stays out')
      assert.notInclude(proposed, otherRepository.id)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
