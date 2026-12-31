import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { transcriptAction, visitTranscripts } from '../src/transcript-leftovers.ts'
import { TranscriptFreeFloor, convertTranscript, holdTranscript, transcriptFiles, lockProfile } from '../src/transcript-files.ts'

/** The tests' temporary folder may be a small tmpfs: the free-space floor has a test of its own below. */
const anyDisk = Effect.provideService(TranscriptFreeFloor, 0)

it.live('managed transcripts survive gzip and restore under the launch lease, with corruption and concurrent starts blocked', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const profile = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profile, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const session = '11111111-2222-3333-4444-555555555555'
    const file = path.join(dir, session + '.jsonl')
    const data = '{"text":"a scratch line"}\n'.repeat(10000)
    yield* fs.writeFileString(file, data, { mode: 0o600 })
    const first = () =>
      Effect.map(transcriptFiles(profile), files => {
        const row = files[0]
        if (!row) return assert.fail('missing scratch transcript')
        return row
      })
    yield* convertTranscript(yield* first())
    assert.isFalse(yield* fs.exists(file))
    const resume = holdTranscript(home, profile, ['--resume', session])
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* lockProfile(profile)
        assert.isTrue(yield* Effect.isFailure(resume))
      }),
    )
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* resume
        assert.isTrue((yield* fs.readDirectory(profile)).some(name => name.startsWith('.notre-reader-')))
        assert.strictEqual(yield* fs.readFileString(file), data)
        assert.strictEqual((yield* fs.stat(file)).mode & 0o777, 0o600)
      }),
    )
    yield* convertTranscript(yield* first())
    const archive = (yield* first()).file
    yield* fs.writeFileString(archive, 'damaged')
    assert.isTrue(yield* Effect.isFailure(Effect.scoped(resume)))
    assert.isTrue(yield* fs.exists(archive))
    assert.isFalse(yield* fs.exists(file))
  }).pipe(Effect.scoped, anyDisk, Effect.provide(NodeServices.layer)),
)

it('requires separate opt-ins, honors pins and never deletes uncompressed history', () => {
  const plain = { session: 'a', archive: false }
  const archive = { ...plain, archive: true }
  const compress = { claudeCompressDays: 7 }
  const expire = { ...compress, claudeDeleteDays: 30 }
  assert.isUndefined(transcriptAction({}, plain, 40, 0))
  assert.isUndefined(transcriptAction(compress, archive, 40, 0))
  assert.isUndefined(transcriptAction(expire, plain, 8, 10))
  assert.strictEqual(transcriptAction(expire, plain, 40, 0), 'compress')
  assert.isUndefined(transcriptAction(expire, archive, 29, 0))
  assert.strictEqual(transcriptAction(expire, archive, 30, 0), 'delete')
  assert.isUndefined(transcriptAction({ ...expire, claudeDeleteDays: 7 }, archive, 40, 0))
  for (const item of [plain, archive]) assert.isUndefined(transcriptAction({ ...expire, claudeTranscriptPins: ['a'] }, item, 40, 0))
})

it.live('rechecks profile ownership, readers, pins and archive expiry on a fresh receipt', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const profileDir = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test')
    const dir = path.join(profileDir, 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const session = '11111111-2222-3333-4444-555555555555'
    const file = path.join(dir, session + '.jsonl')
    yield* fs.writeFileString(file, '{}\n'.repeat(2048))
    yield* fs.utimes(file, 1000, 1000)
    const account = { id: 'test', kind: 'claude', host: 'local', profileDir }
    const criteria = { kind: 'claude-transcript', project: null, olderThanDays: 7 }
    const compress = { claudeCompressDays: 7 }
    const expire = { ...compress, claudeDeleteDays: 30 }
    const scan = visitTranscripts(home, compress, [{ account }], criteria)
    const receipt = new Set((yield* scan).map(item => item.id))
    assert.strictEqual(receipt.size, 1)
    assert.isEmpty(yield* visitTranscripts(home, compress, [{ account: { ...account, host: 'remote' } }], criteria, receipt))
    assert.isEmpty(yield* visitTranscripts(home, { ...compress, claudeTranscriptPins: [session] }, [{ account }], criteria, receipt))
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* holdTranscript(home, profileDir, [])
        assert.isEmpty(yield* visitTranscripts(home, compress, [{ account }], criteria, receipt))
      }),
    )
    assert.isTrue(yield* fs.exists(file))
    assert.lengthOf(yield* visitTranscripts(home, compress, [{ account }], criteria, receipt), 1)
    assert.isEmpty(yield* scan)
    assert.isFalse(yield* fs.exists(file))
    const deletion = new Set((yield* visitTranscripts(home, expire, [{ account }], criteria)).map(item => item.id))
    assert.strictEqual(deletion.size, 1)
    assert.isEmpty(yield* visitTranscripts(home, compress, [{ account }], criteria, deletion))
    assert.lengthOf(yield* visitTranscripts(home, expire, [{ account }], criteria, deletion), 1)
    assert.isEmpty(yield* fs.readDirectory(dir))
  }).pipe(Effect.scoped, anyDisk, Effect.provide(NodeServices.layer)),
)

it.live('refuses to compress when the conversion would leave less than the free-space floor', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped()
    const dir = path.join(home, 'ai-accounts', 'profiles', 'claude', 'test', 'projects', '-scratch')
    yield* fs.makeDirectory(dir, { recursive: true })
    const file = path.join(dir, '11111111-2222-3333-4444-555555555555.jsonl')
    yield* fs.writeFileString(file, '{}\n')
    const [entry] = yield* transcriptFiles(path.join(home, 'ai-accounts', 'profiles', 'claude', 'test'))
    if (!entry) return assert.fail('missing scratch transcript')
    assert.isTrue(yield* Effect.isFailure(convertTranscript(entry).pipe(Effect.provideService(TranscriptFreeFloor, Number.MAX_SAFE_INTEGER))))
    assert.deepStrictEqual(yield* fs.readDirectory(dir), ['11111111-2222-3333-4444-555555555555.jsonl'])
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
)
