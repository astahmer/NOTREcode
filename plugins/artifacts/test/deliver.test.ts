import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem } from 'effect'
import { artifactsDeliver, artifactsGet, artifactsList, artifactsMedia, artifactsPut } from '../src/contracts.ts'
import { isSecretPath } from '../src/deliver.ts'
import { alice, artifactsKernel, pngBytes, scratch } from './harness.ts'

/** A classic GitHub token's shape, spelled in two parts so no scanner takes this file for a leak. */
const token = `ghp_${'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8'}`

describe('artifacts.deliver', () => {
  it.live('stores files from disk and text pinned to the thread, and lists each in its media', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(dir.join('README.md'), '# Export\n\nRun it.')
      yield* fs.writeFile(dir.join('shot.png'), pngBytes())
      const kernel = yield* artifactsKernel({ scratch: dir })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Export' })
      const { files } = yield* kernel.invoke(artifactsDeliver, {
        thread: thread.id,
        files: [
          { path: dir.join('README.md'), note: 'How to run the export' },
          { path: dir.join('shot.png'), name: 'after.png' },
          { text: 'a,b\n1,2\n', name: 'rows.csv' },
        ],
      })
      assert.deepStrictEqual(
        files.map(file => [file.name, file.mediaType, file.size, file.note, file.source]),
        [
          ['README.md', 'text/markdown', 17, 'How to run the export', dir.join('README.md')],
          ['after.png', 'image/png', 70, null, dir.join('shot.png')],
          ['rows.csv', 'text/csv', 8, null, null],
        ],
      )
      const listed = yield* kernel.invoke(artifactsList, { thread: thread.id })
      assert.isTrue(listed.artifacts.length === 3 && listed.artifacts.every(artifact => artifact.pinned))
      yield* kernel.invoke(messagesSend, {
        thread: thread.id,
        parts: [
          { _tag: 'ToolCall', callId: 'c1', tool: 'artifacts.deliver', input: {} },
          { _tag: 'ToolResult', callId: 'c1', output: { files }, isError: false },
        ],
      })
      const media = yield* kernel.invoke(artifactsMedia, { thread: thread.id })
      assert.deepStrictEqual(media.items.map(item => [item.name, item.source]).toSorted(), [
        ['README.md', 'stored'],
        ['after.png', 'stored'],
        ['rows.csv', 'stored'],
      ])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps the name of this delivery when the same bytes were stored before under another one', () =>
    Effect.gen(function* () {
      const kernel = yield* artifactsKernel({ scratch: yield* scratch })
      const first = yield* kernel.invoke(artifactsPut, { text: 'same bytes', name: 'draft.txt' })
      const { files } = yield* kernel.invoke(artifactsDeliver, { files: [{ text: 'same bytes', name: 'final.md' }] })
      assert.deepInclude(files[0], { id: first.id, name: 'final.md', mediaType: 'text/markdown' })
      assert.isTrue((yield* kernel.invoke(artifactsGet, { id: first.id })).artifact.pinned)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('refuses the whole call, stores nothing and names every file it could not take', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(dir.join('.env'), 'A=1')
      yield* fs.symlink(dir.join('.env'), dir.join('notes.txt'))
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxBytes: 1000 } })
      const error = yield* Effect.flip(
        kernel.invoke(artifactsDeliver, {
          files: [
            { text: 'fine', name: 'fine.txt' },
            { path: dir.join('missing.md') },
            { path: dir.join('notes.txt') },
            { text: `token ${token}`, name: 'setup.md' },
            { text: 'x'.repeat(1001), name: 'big.txt' },
            { text: 'no name' },
          ],
        }),
      )
      if (error._tag !== 'ArtifactRejected') return assert.fail(`expected a refusal, got ${error._tag}`)
      for (const said of [
        'nothing was delivered',
        'missing.md',
        'notes.txt: the path leads to a file that holds credentials',
        'setup.md: it contains',
        'github-token',
        'big.txt',
        'file 6: text was given without a name',
      ])
        assert.include(error.message, said)
      assert.notInclude(error.message, token, 'a refusal never repeats the credential')
      assert.notInclude(error.message, 'fine.txt')
      assert.deepStrictEqual((yield* kernel.invoke(artifactsList, {})).artifacts, [])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('refuses a call whose files together pass the limit of one', () =>
    Effect.gen(function* () {
      const kernel = yield* artifactsKernel({ scratch: yield* scratch, artifacts: { maxBytes: 1000 } })
      const error = yield* Effect.flip(
        kernel.invoke(artifactsDeliver, {
          files: [
            { text: 'x'.repeat(600), name: 'a.txt' },
            { text: 'y'.repeat(600), name: 'b.txt' },
          ],
        }),
      )
      assert.deepInclude(error, { _tag: 'ArtifactRejected', reason: 'too-large' })
      assert.deepStrictEqual((yield* kernel.invoke(artifactsList, {})).artifacts, [])
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('knows the names credentials live under, and leaves ordinary ones alone', () => {
    for (const secret of [
      '.env',
      'app/.env.local',
      'id_ed25519',
      '/home/me/.ssh/config',
      'C:\\Users\\me\\.aws\\credentials',
      'server.pem',
      'credentials.json',
      '.npmrc',
    ])
      assert.isTrue(isSecretPath(secret), secret)
    for (const plain of ['README.md', 'docs/environment.md', 'keyboard.ts', 'src/credentials-form.ts', 'env.ts']) assert.isFalse(isSecretPath(plain), plain)
  })
})
