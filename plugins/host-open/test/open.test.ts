import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, CallerOwner, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { hostEditors, hostOpen } from '../src/contracts.ts'
import { makeHostOpenPlugin } from '@notrecode/host-open'

/**
 * `machine.open`: starts a real editor command on the thread's workspace folder. Every case uses a stub program on a scratch
 * `PATH` that records the argv it received and exits, so the argument shape of each launch style is proven without opening
 * a window. The refusals (a caller that is not this machine's user, a path outside the workspace, an editor this machine
 * does not have) are checked before any process starts.
 */

const State = Schema.Struct({ editor: Schema.optionalKey(Schema.String) })

/** A scratch workspace with one file, a HOME the preference is stored under, and argv-recording stubs on their own PATH. */
const scratch = (editors: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'host-open-root-' })
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-open-bin-' })
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-open-home-' })
    yield* fs.makeDirectory(path.join(root, 'src'), { recursive: true })
    yield* fs.writeFileString(path.join(root, 'src/a.ts'), 'export const a = 1\n')
    const argv = path.join(root, 'argv.txt')
    yield* Effect.forEach(editors, name =>
      Effect.gen(function* () {
        const file = path.join(bin, name)
        yield* fs.writeFileString(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argv}"\nexit 0\n`)
        yield* fs.chmod(file, 0o755)
      }),
    )

    return { root, bin, home, argv }
  })

const argvOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

    return text.split('\n').filter(line => line !== '')
  })

/** A kernel with the plugin and tools-core's `workspace.root` (the project folder, when the thread has no JJ workspace). */
const kernelWith = (directories: { readonly root: string; readonly bin: string; readonly home: string }) =>
  makeKernel([makeHostOpenPlugin({ home: directories.home, applicationsDirs: [], cacheMillis: 0, launchTimeoutMillis: 3_000 }), toolsCorePlugin()], {}).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Workspace.layer(directories.root),
        ShellJobs.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { PATH: directories.bin, HOME: directories.home } })),
      ),
    ),
  )

/** This machine's user, with the thread's project in the scope: no threads plugin runs here to record it. */
const open = (kernel: KernelShape, project: string, input: typeof hostOpen.input.Type) =>
  kernel.invoke(hostOpen, input).pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: { project }, correlationId: 'test' }))

describe('machine.open', () => {
  it.effect('passes the workspace-relative file and line to each launch style', () =>
    Effect.gen(function* () {
      const directories = yield* scratch(['code', 'zed', 'idea'])
      const kernel = yield* kernelWith(directories)
      const file = `${directories.root}/src/a.ts`

      // VS Code: `-g path:line`.
      yield* open(kernel, directories.root, { thread: 't1', editor: 'vscode', path: 'src/a.ts', line: 42 })
      assert.deepStrictEqual(yield* argvOf(directories.argv), ['-g', `${file}:42`])

      // Zed: `path:line`.
      yield* open(kernel, directories.root, { thread: 't1', editor: 'zed', path: 'src/a.ts', line: 42 })
      assert.deepStrictEqual(yield* argvOf(directories.argv), [`${file}:42`])

      // JetBrains: `--line N path`.
      yield* open(kernel, directories.root, { thread: 't1', editor: 'idea', path: 'src/a.ts', line: 42 })
      assert.deepStrictEqual(yield* argvOf(directories.argv), ['--line', '42', file])

      // No file: the folder alone, and the output says where it opened.
      const opened = yield* open(kernel, directories.root, { thread: 't1', editor: 'vscode' })
      assert.strictEqual(opened.target, directories.root)
      assert.strictEqual(opened.editor, 'vscode')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [directories.root])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('remembers the last editor opened as the preferred one', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const directories = yield* scratch(['code', 'zed'])
      const kernel = yield* kernelWith(directories)
      yield* open(kernel, directories.root, { thread: 't1', editor: 'vscode' })
      yield* open(kernel, directories.root, { thread: 't1', editor: 'zed' })
      const stored = yield* fs.readFileString(path.join(directories.home, 'host-open', 'state.json'))
      assert.strictEqual(Schema.decodeUnknownSync(Schema.fromJsonString(State))(stored).editor, 'zed')
      const listed = yield* kernel.invoke(hostEditors, {})
      assert.deepStrictEqual(
        listed.editors.map(editor => editor.id).filter(id => id !== 'file-manager'),
        ['vscode', 'zed'],
      )
      assert.strictEqual(listed.preferred, 'zed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // A file an answer links to opens with no editor named (additions A2): the preferred one, else the first found.
  it.effect('opens in the preferred editor when none is named, else the first editor this machine has', () =>
    Effect.gen(function* () {
      const directories = yield* scratch(['code', 'zed'])
      const kernel = yield* kernelWith(directories)
      const file = `${directories.root}/src/a.ts`
      const first = yield* open(kernel, directories.root, { thread: 't1', path: 'src/a.ts', line: 3 })
      assert.strictEqual(first.editor, 'vscode')
      assert.deepStrictEqual(yield* argvOf(directories.argv), ['-g', `${file}:3`])
      yield* open(kernel, directories.root, { thread: 't1', editor: 'zed' })
      const preferred = yield* open(kernel, directories.root, { thread: 't1', path: 'src/a.ts', line: 3 })
      assert.strictEqual(preferred.editor, 'zed')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [`${file}:3`])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('names the command that shows what this machine has when none is named and no editor was found', () =>
    Effect.gen(function* () {
      const directories = yield* scratch([])
      const kernel = yield* kernelWith(directories)
      const missing = yield* open(kernel, directories.root, { thread: 't1', path: 'src/a.ts' }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'EditorNotFound')
      if (missing._tag === 'EditorNotFound') assert.include(missing.hint, 'notre machine editors')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("opens for the owner's own browser session, whatever its participant id", () =>
    Effect.gen(function* () {
      const directories = yield* scratch(['code'])
      const kernel = yield* kernelWith(directories)
      // The web page speaks for the owner as its own participant (`web-dev` in dev): the server marks it the owner.
      yield* withInvocation({ participant: { id: 'web-dev', kind: 'human' }, scope: { project: directories.root }, correlationId: 'test' })(
        kernel.invoke(hostOpen, { thread: 't1', editor: 'vscode' }),
      ).pipe(Effect.provideService(CallerOwner, true))
      assert.isNotEmpty(yield* argvOf(directories.argv))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("refuses a caller who is not the installation's own user, before any process starts", () =>
    Effect.gen(function* () {
      const directories = yield* scratch(['code'])
      const kernel = yield* kernelWith(directories)
      // A paired device: the server granted it `machine.open`, but it is not the owner, and its screen is not this one.
      const refused = yield* withInvocation({
        participant: { id: 'phone', kind: 'human' },
        scope: {},
        correlationId: 'test',
      })(kernel.invoke(hostOpen, { thread: 't1', editor: 'vscode' })).pipe(Effect.provideService(CallerGrant, new Set(['machine.open'])), Effect.flip)
      assert.strictEqual(refused._tag, 'OpenRefused')
      if (refused._tag === 'OpenRefused') {
        assert.strictEqual(refused.reason, 'remote-caller')
        assert.include(refused.hint, 'machine notrecode runs on')
      }
      assert.deepStrictEqual(yield* argvOf(directories.argv), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a path outside the workspace, and an editor this machine does not have', () =>
    Effect.gen(function* () {
      const directories = yield* scratch(['code'])
      const kernel = yield* kernelWith(directories)
      const outside = yield* open(kernel, directories.root, { thread: 't1', editor: 'vscode', path: '../x' }).pipe(Effect.flip)
      assert.strictEqual(outside._tag, 'PathOutsideWorkspace')
      const missing = yield* open(kernel, directories.root, { thread: 't1', editor: 'idea' }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'EditorNotFound')
      if (missing._tag === 'EditorNotFound') {
        assert.deepStrictEqual(missing.detected, ['vscode'])
        assert.include(missing.hint, 'VS Code')
      }
      assert.deepStrictEqual(yield* argvOf(directories.argv), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('names the command that shows what this machine has when no editor was found', () =>
    Effect.gen(function* () {
      const directories = yield* scratch([])
      const kernel = yield* kernelWith(directories)
      const missing = yield* open(kernel, directories.root, { thread: 't1', editor: 'vscode' }).pipe(Effect.flip)
      assert.strictEqual(missing._tag, 'EditorNotFound')
      if (missing._tag === 'EditorNotFound') {
        assert.deepStrictEqual(missing.detected, [])
        assert.include(missing.hint, 'notre machine editors')
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
