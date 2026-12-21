import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { makeLspClient, type LspClient } from '../src/lsp/client.ts'
import { fakeLspSource } from './harness.ts'
import { WorkspacePaths } from '../src/workspace.ts'

interface FakeServerRun {
  readonly environment: Record<string, string>
  readonly startTimeoutMs?: number | undefined
  readonly use: (input: { readonly client: LspClient; readonly root: string }) => Effect.Effect<void, unknown>
}

const withFakeServer = (run: FakeServerRun) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'code-intel-lsp-' })
      const script = path.join(root, 'fake-lsp.mjs')
      yield* fs.writeFileString(script, fakeLspSource)
      const client = yield* makeLspClient({
        language: 'typescript',
        root,
        rootUri: yield* WorkspacePaths.uriOf({ path, absolute: root }),
        command: [globalThis.process.execPath, script],
        environment: run.environment,
        initializationOptions: null,
        startTimeoutMs: run.startTimeoutMs ?? 4_000,
      })
      yield* run.use({ client, root })
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.orDie)

describe('LSP client over stdio', () => {
  it.live('initializes and matches a response to its request id', () =>
    withFakeServer({
      environment: {},
      use: ({ client }) =>
        Effect.gen(function* () {
          const echoed = yield* client.request({ method: 'test/echo', params: { a: 1 }, timeoutMs: 2_000 })
          assert.deepStrictEqual(echoed, { params: { a: 1 } })
        }),
    }),
  )

  it.live('resolves out-of-order responses to the right request ids', () =>
    withFakeServer({
      environment: {},
      use: ({ client }) =>
        Effect.gen(function* () {
          const [slow, fast] = yield* Effect.all(
            [
              client.request({ method: 'test/delayed', params: { delay: 120, value: 'slow' }, timeoutMs: 2_000 }),
              client.request({ method: 'test/delayed', params: { delay: 10, value: 'fast' }, timeoutMs: 2_000 }),
            ],
            { concurrency: 'unbounded' },
          )
          assert.deepStrictEqual(slow, { delay: 120, value: 'slow' })
          assert.deepStrictEqual(fast, { delay: 10, value: 'fast' })
        }),
    }),
  )

  it.live('times out a request no server method answers, naming the method', () =>
    withFakeServer({
      environment: {},
      use: ({ client }) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(client.request({ method: 'test/absent', params: {}, timeoutMs: 100 }))
          assert.strictEqual(error._tag, 'CodeIntelFailure')
          assert.match(error.message, /did not answer test\/absent within 100 ms/u)
          assert.isNotNull(error.hint)
        }),
    }),
  )

  it.live('reports the diagnostics published for a document, then reuses them for unchanged text', () =>
    withFakeServer({
      environment: {},
      use: ({ client, root }) =>
        Effect.gen(function* () {
          const uri = `file://${root}/a.ts`
          const first = yield* client.diagnostics({ uri, languageId: 'typescript', text: 'const a = BOOM\nwarn here\n', timeoutMs: 2_000 })
          assert.isTrue(first.answered)
          assert.deepStrictEqual(first.diagnostics, [
            { line: 1, col: 1, endLine: 1, endCol: 5, severity: 'error', message: 'boom here', source: 'fake' },
            { line: 2, col: 3, endLine: 2, endCol: 7, severity: 'warning', message: 'warning here', source: undefined },
          ])
          const cached = yield* client.diagnostics({ uri, languageId: 'typescript', text: 'const a = BOOM\nwarn here\n', timeoutMs: 2_000 })
          assert.isTrue(cached.answered)
          assert.strictEqual(cached.diagnostics.length, 2)
          const changed = yield* client.diagnostics({ uri, languageId: 'typescript', text: 'const a = 1\n', timeoutMs: 2_000 })
          assert.isTrue(changed.answered)
          assert.deepStrictEqual(changed.diagnostics, [])
        }),
    }),
  )

  it.live('uses pull diagnostics when the server advertises diagnosticProvider', () =>
    withFakeServer({
      environment: { FAKE_LSP_PULL: '1' },
      use: ({ client, root }) =>
        Effect.gen(function* () {
          const uri = `file://${root}/pull.ts`
          const first = yield* client.diagnostics({ uri, languageId: 'typescript', text: 'const a = BOOM\n', timeoutMs: 2_000 })
          assert.isTrue(first.answered)
          assert.deepStrictEqual(first.diagnostics, [{ line: 1, col: 1, endLine: 1, endCol: 5, severity: 'error', message: 'boom here', source: 'fake' }])
          const changed = yield* client.diagnostics({ uri, languageId: 'typescript', text: 'const a = 1\n', timeoutMs: 2_000 })
          assert.isTrue(changed.answered)
          assert.deepStrictEqual(changed.diagnostics, [])
        }),
    }),
  )

  it.live('reports rename and code-action support from the initialize answer', () =>
    withFakeServer({
      environment: {},
      use: ({ client }) =>
        Effect.sync(() => {
          assert.deepStrictEqual(client.features, {
            rename: true,
            prepareRename: false,
            codeActions: true,
            resolveCodeActions: true,
            definition: true,
            references: true,
            hover: true,
            documentSymbol: true,
          })
        }),
    }),
  )

  it.live('syncs a document, reusing its version for the same text and bumping it on a change, without touching diagnostics', () =>
    withFakeServer({
      environment: {},
      use: ({ client, root }) =>
        Effect.gen(function* () {
          const uri = `file://${root}/a.ts`
          const languageId = 'typescript'
          assert.strictEqual(yield* client.sync({ uri, languageId, text: 'const a = 1\n' }), 1)
          assert.strictEqual(yield* client.sync({ uri, languageId, text: 'const a = 1\n' }), 1)
          assert.strictEqual(yield* client.sync({ uri, languageId, text: 'const a = 2\n' }), 2)
          assert.strictEqual(client.versionOf(uri), 2)
          assert.isUndefined(client.versionOf(`file://${root}/b.ts`))
        }),
    }),
  )

  it.live('returns the rename edits keyed by the synced uri', () =>
    withFakeServer({
      environment: {},
      use: ({ client, root }) =>
        Effect.gen(function* () {
          const uri = `file://${root}/a.ts`
          yield* client.sync({ uri, languageId: 'typescript', text: 'const a = greet\n' })
          const result = yield* client.request({
            method: 'textDocument/rename',
            params: { textDocument: { uri }, position: { line: 0, character: 12 }, newName: 'hello' },
            timeoutMs: 2_000,
          })
          assert.deepStrictEqual(result, {
            changes: { [uri]: [{ range: { start: { line: 0, character: 10 }, end: { line: 0, character: 15 } }, newText: 'hello' }] },
          })
        }),
    }),
  )

  it.live('keeps the raw diagnostics JSON a quickfix needs, with its data and source', () =>
    withFakeServer({
      environment: {},
      use: ({ client, root }) =>
        Effect.gen(function* () {
          const uri = `file://${root}/raw.ts`
          yield* client.diagnostics({ uri, languageId: 'typescript', text: 'const a = BOOM\n', timeoutMs: 2_000 })
          const raw = client.rawDiagnostics(uri)
          assert.strictEqual(raw.length, 1)
          assert.deepStrictEqual(raw[0], {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
            severity: 1,
            message: 'boom here',
            source: 'fake',
          })
          assert.deepStrictEqual(client.rawDiagnostics(`file://${root}/other.ts`), [])
        }),
    }),
  )

  it.live('fails the start when the server never answers initialize, within startTimeoutMs', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'code-intel-lsp-init-' })
      const script = path.join(root, 'fake-lsp.mjs')
      yield* fs.writeFileString(script, fakeLspSource)
      const error = yield* Effect.flip(
        Effect.scoped(
          makeLspClient({
            language: 'typescript',
            root,
            rootUri: yield* WorkspacePaths.uriOf({ path, absolute: root }),
            command: [globalThis.process.execPath, script],
            environment: { FAKE_LSP_NO_INIT: '1' },
            initializationOptions: null,
            startTimeoutMs: 150,
          }),
        ),
      )
      assert.strictEqual(error._tag, 'CodeIntelFailure')
      assert.match(error.message, /failed to initialize/u)
      assert.match(error.message, /did not answer initialize within 150 ms/u)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live(
    'stops the server process when its scope closes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'code-intel-lsp-pid-' })
        const pidFile = path.join(scratch, 'pid')
        yield* Effect.scoped(
          Effect.gen(function* () {
            const root = yield* fs.makeTempDirectoryScoped({ prefix: 'code-intel-lsp-run-' })
            const script = path.join(root, 'fake-lsp.mjs')
            yield* fs.writeFileString(script, fakeLspSource)
            const client = yield* makeLspClient({
              language: 'typescript',
              root,
              rootUri: yield* WorkspacePaths.uriOf({ path, absolute: root }),
              command: [globalThis.process.execPath, script],
              environment: { FAKE_LSP_PID_FILE: pidFile },
              initializationOptions: null,
              startTimeoutMs: 4_000,
            })
            const echoed = yield* client.request({ method: 'test/echo', params: { ready: true }, timeoutMs: 2_000 })
            assert.deepStrictEqual(echoed, { params: { ready: true } })
          }),
        )
        const pid = Number(yield* fs.readFileString(pidFile))
        assert.isAbove(pid, 0)
        // The plugin-scope finalizer killed the child and waited for its exit before the scope returned.
        const alive = yield* Effect.sync(() => {
          try {
            globalThis.process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        })
        assert.isFalse(alive)
      }).pipe(Effect.provide(NodeServices.layer)),
    8_000,
  )
})
