import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { fsWrite } from '@notrecode/tools-core/contracts'
import { type CodeSource, vcsSnapshot, vcsSnapshotRelease } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, FileSystem, Path, Queue } from 'effect'
import type { CodeIntelSettings } from '../src/contracts.ts'
import { codeDefinition, codeDiagnostics, codeHover, codeOutline, codeReferences } from '../src/contracts.ts'
import { type ScriptPaths, testWorkspace } from './harness.ts'

const commitId = 'c0ffee1234567890c0ffee1234567890c0ffee12'
const baseCommitId = 'ba5e00001234567890ba5e00001234567890ba5e'
const source: CodeSource = { _tag: 'Revision', revision: commitId }
const greeter = [
  'export class Greeter {',
  '  greet() {',
  '    return hello',
  '  }',
  '}',
  'const hello = 1',
  'export function main() { return hello }',
  '',
].join('\n')

interface SnapshotOptions {
  readonly trusted?: boolean
  readonly files?: Readonly<Record<string, string>>
  /** Receives each release's caller, in call order: the signal that code-intel let go of a stopped server's folder. */
  readonly releases?: Queue.Queue<string>
}

/**
 * The workspace plugin's `vcs.snapshot` as the navigation operations see it: each side exports into its own folder of
 * the test root (`snap-base`, `snap-head`) at its own commit, with the given files; release removes the folder when no
 * owner is left.
 */
const snapshotStandIn = (options: SnapshotOptions) => (paths: ScriptPaths) => {
  const owners = new Map<string, Set<string>>()
  const folderOf = (side: string) => `${paths.root}/snap-${side}`
  const commitOf = (side: string) => (side === 'base' ? baseCommitId : commitId)
  return [
    definePlugin({
      id: 'snapshot-stand-in',
      version: '0.0.0',
      operations: [vcsSnapshot, vcsSnapshotRelease],
      setup: Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path

        return [
          contribute(vcsSnapshot).impl({
            name: 'stand-in',
            run: input =>
              Effect.gen(function* () {
                const folder = folderOf(input.side)
                yield* Effect.forEach(
                  Object.entries(options.files ?? { 'src/greeter.ts': greeter }),
                  ([file, text]) =>
                    Effect.andThen(
                      fs.makeDirectory(path.dirname(path.join(folder, file)), { recursive: true }),
                      fs.writeFileString(path.join(folder, file), text),
                    ),
                  { discard: true },
                ).pipe(Effect.orDie)
                const held = owners.get(commitOf(input.side)) ?? new Set<string>()
                if (input.owner !== undefined) held.add(`${input.owner.thread ?? ''}/${input.owner.by}`)
                owners.set(commitOf(input.side), held)

                return {
                  root: paths.root,
                  vcs: 'git' as const,
                  commitId: commitOf(input.side),
                  side: input.side,
                  path: folder,
                  live: false,
                  partial: input.side === 'base',
                  partialReason: input.side === 'base' ? 'lockfile differs' : null,
                  trusted: options.trusted ?? true,
                  owner: `snapshot:${commitOf(input.side)}`,
                }
              }),
          }),
          contribute(vcsSnapshotRelease).impl({
            name: 'stand-in',
            run: input =>
              Effect.gen(function* () {
                if (options.releases !== undefined) yield* Queue.offer(options.releases, input.owner.by)
                const held = owners.get(input.commitId)
                if (held === undefined) return { removed: false, path: null }
                held.delete(`${input.owner.thread ?? ''}/${input.owner.by}`)
                if (held.size > 0) return { removed: false, path: null }
                owners.delete(input.commitId)
                const folder = folderOf(input.commitId === baseCommitId ? 'base' : 'head')
                yield* fs.remove(folder, { recursive: true }).pipe(Effect.orDie)

                return { removed: true, path: folder }
              }),
          }),
        ]
      }),
    }),
  ]
}

const fakeServers =
  (environment: (root: string) => Record<string, string>) =>
  (scripts: ScriptPaths): CodeIntelSettings => ({
    formatting: { enabled: false },
    diagnostics: { timeoutMs: 2_000, startTimeoutMs: 6_000, maxServers: 1 },
    navigation: { maxServers: 1, timeoutMs: 2_000 },
    servers: [{ language: 'typescript', extensions: ['.ts'], command: [scripts.execPath, scripts.lsp], environment: environment(scripts.root) }],
  })

const counted = (extra: Record<string, string> = {}) => fakeServers(root => ({ FAKE_LSP_COUNT_FILE: `${root}/servers.log`, ...extra }))

const events = (workspace: { readonly fs: FileSystem.FileSystem; readonly root: string }) =>
  workspace.fs.readFileString(`${workspace.root}/servers.log`).pipe(
    Effect.map(text => text.split('\n').filter(line => line !== '')),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

describe('navigation at a commit through the fake language server', () => {
  it.live(
    'answers definition, references, hover and outline in the head snapshot, each naming its commit',
    () =>
      Effect.gen(function* () {
        const workspace = yield* testWorkspace({ tools: false, codeIntel: counted(), plugins: snapshotStandIn({}) })
        const at = { source, side: 'head' as const, path: 'src/greeter.ts' }

        const definition = yield* workspace.kernel.invoke(codeDefinition, { ...at, line: 7, col: 33 })
        assert.strictEqual(definition.commitId, commitId)
        assert.isFalse(definition.partial)
        assert.isNull(definition.note)
        assert.deepStrictEqual(definition.servers, ['typescript'])
        assert.deepStrictEqual(definition.locations, [{ path: 'src/greeter.ts', external: false, line: 3, col: 12, endLine: 3, endCol: 17 }])

        const references = yield* workspace.kernel.invoke(codeReferences, { ...at, line: 6, col: 7 })
        assert.strictEqual(references.total, 4)
        assert.isFalse(references.truncated)
        assert.deepStrictEqual(
          references.files.map(file => [file.path, file.external, file.references.map(reference => `${reference.line}:${reference.col} ${reference.preview}`)]),
          [
            ['src/greeter.ts', false, ['3:12 return hello', '6:7 const hello = 1', '7:33 export function main() { return hello }']],
            ['/somewhere/else.d.ts', true, ['3:5 ']],
          ],
        )

        const hover = yield* workspace.kernel.invoke(codeHover, { ...at, line: 6, col: 8 })
        assert.strictEqual(hover.markdown, '```ts\nconst hello\n```')
        assert.deepStrictEqual(hover.range, { line: 6, col: 7, endLine: 6, endCol: 12 })

        const outline = yield* workspace.kernel.invoke(codeOutline, at)
        assert.deepStrictEqual(
          outline.symbols.map(symbol => [symbol.name, symbol.kind, symbol.line, symbol.children.map(child => `${child.kind} ${child.name}`)]),
          [
            ['Greeter', 'class', 1, ['method greet']],
            ['main', 'function', 7, []],
          ],
        )
        assert.deepStrictEqual(yield* events(workspace), ['start'])
      }),
    20_000,
  )

  it.live(
    'reports the base side as partial when its dependencies differ',
    () =>
      Effect.gen(function* () {
        const workspace = yield* testWorkspace({ tools: false, codeIntel: counted(), plugins: snapshotStandIn({}) })
        const outline = yield* workspace.kernel.invoke(codeOutline, { source, side: 'base', path: 'src/greeter.ts' })
        assert.isTrue(outline.partial)
        assert.strictEqual(outline.side, 'base')
        assert.strictEqual(outline.commitId, baseCommitId)
        assert.strictEqual(outline.symbols.length, 2)
      }),
    20_000,
  )

  it.live(
    'starts no server for an untrusted snapshot and names the trust command',
    () =>
      Effect.gen(function* () {
        const workspace = yield* testWorkspace({ tools: false, codeIntel: counted(), plugins: snapshotStandIn({ trusted: false }) })
        const answer = yield* workspace.kernel.invoke(codeDefinition, { source, side: 'head', path: 'src/greeter.ts', line: 7, col: 33 })
        assert.strictEqual(answer.commitId, commitId)
        assert.deepStrictEqual(answer.locations, [])
        assert.deepStrictEqual(answer.servers, [])
        assert.include(answer.note ?? '', 'nobody trusted')
        assert.include(answer.hint ?? '', 'notre vcs source trust')
        assert.deepStrictEqual(yield* events(workspace), [])
      }),
    20_000,
  )

  it.live(
    'answers with a note, not a timeout, when the server has no hover',
    () =>
      Effect.gen(function* () {
        const workspace = yield* testWorkspace({ tools: false, codeIntel: counted({ FAKE_LSP_NO_HOVER: '1' }), plugins: snapshotStandIn({}) })
        const answer = yield* workspace.kernel.invoke(codeHover, { source, side: 'head', path: 'src/greeter.ts', line: 6, col: 8, timeoutMs: 60_000 })
        assert.isNull(answer.markdown)
        assert.deepStrictEqual(answer.servers, ['typescript'])
        assert.include(answer.note ?? '', 'textDocument/hover')
        assert.isNotNull(answer.hint)
      }),
    20_000,
  )

  it.live(
    'never stops the live workspace server to make room for a snapshot server',
    () =>
      Effect.gen(function* () {
        const workspace = yield* testWorkspace({ codeIntel: counted(), plugins: snapshotStandIn({}) })
        yield* workspace.kernel.invoke(fsWrite, { path: 'live.ts', content: 'const live = 1\n' })
        yield* workspace.kernel.invoke(codeOutline, { source, side: 'head', path: 'src/greeter.ts' })
        // The snapshot pool holds one server: the base side stops the head's, never the live one.
        yield* workspace.kernel.invoke(codeOutline, { source, side: 'base', path: 'src/greeter.ts' })
        const live = yield* workspace.kernel.invoke(codeDiagnostics, { paths: ['live.ts'] })
        assert.deepStrictEqual(live.unchecked, [])
        const log = yield* events(workspace)
        assert.deepStrictEqual(
          log.filter(line => line === 'start'),
          ['start', 'start', 'start'],
        )
        assert.deepStrictEqual(
          log.filter(line => line === 'stop'),
          ['stop'],
        )
      }),
    30_000,
  )

  it.live(
    'stops the servers of a snapshot whose export was released',
    () =>
      Effect.gen(function* () {
        const releases = yield* Queue.unbounded<string>()
        const workspace = yield* testWorkspace({ tools: false, codeIntel: counted(), plugins: snapshotStandIn({ releases }) })
        yield* workspace.kernel.invoke(codeOutline, { source, side: 'head', path: 'src/greeter.ts' })
        const released = yield* workspace.kernel.invoke(vcsSnapshotRelease, { commitId, owner: { thread: null, by: 'code-intel' } })
        assert.isTrue(released.removed)
        assert.strictEqual(yield* Queue.take(releases), 'code-intel')
        // The forget runs after the release answers (observers are detached). Once the last server in the folder has
        // stopped, code-intel releases its own owner on it: that second release is the signal the server is gone.
        assert.strictEqual(yield* Queue.take(releases), 'code-intel')
        assert.deepStrictEqual(yield* events(workspace), ['start', 'stop'])
      }),
    20_000,
  )
})
