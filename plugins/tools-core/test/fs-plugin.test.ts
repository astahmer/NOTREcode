import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { assertBrowserSafe } from '@notrecode/kernel-test/browser-safe'
import { repositoryRootOf } from '@notrecode/kernel-test/repository-root'
import { fsRead } from '../src/contracts.ts'
import { toolsCoreFsPlugin } from '../src/fs-plugin.ts'
import { agentIn } from './harness.ts'

/**
 * `toolsCoreFsPlugin` is the file-only half of tools-core: the instant help page boots it in a browser tab over a
 * `FileSystemDirectoryHandle`, where there is no process to spawn. Two claims need proof: the kernel it builds serves
 * the file tools and only those (`shell.*` is not registered at all, not registered-and-failing), and the module graph
 * behind `@notrecode/tools-core/fs` reaches nothing Node-only — Vite only warns "externalized for browser compatibility"
 * and the page breaks at run time. The walk reuses the guard `packages/transport/test/browser-safe-server.test.ts` puts
 * on the transport's `/server` entry.
 */
const threadA = agentIn('thread-a')

describe('toolsCoreFsPlugin', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('serves fs.write then fs.read over a workspace root, with no shell tool registered', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-fs-' })
        const kernel = yield* makeKernel([toolsCoreFsPlugin({ root })])

        yield* kernel.invokeEncoded('fs.write', { path: 'notes/a.md', content: '# hi\n' }).pipe(withInvocation(threadA))
        const read = yield* kernel.invoke(fsRead, { path: 'notes/a.md' }).pipe(withInvocation(threadA))
        assert.strictEqual(read.content, '1: # hi')

        // Not "registered but refusing": the operation does not exist in this generation, as on the page.
        const shell = yield* Effect.flip(kernel.invokeEncoded('shell.run', { command: 'true' }))
        assert.strictEqual(shell._tag, 'ResolutionError')
        assert.isTrue(shell._tag === 'ResolutionError' && shell.kind === 'UnknownOperation')
        assert.deepStrictEqual(
          (yield* kernel.operations).map(operation => operation.id).filter(id => id.startsWith('shell.')),
          [],
        )
      }),
    )
  })

  it.layer(NodeServices.layer)(it => {
    it.effect(
      'the `/fs` entry imports nothing Node-only, so a page can boot it',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const repository = yield* repositoryRootOf(import.meta.url)
          const graph = yield* assertBrowserSafe({
            entry: path.join(repository, 'plugins', 'tools-core', 'src', 'fs-plugin.ts'),
            allowed: browserSafe,
            nodeOnly,
          })

          assert.isAtLeast(graph.modules.length, 4, 'the walk found no modules: check the entry path')
          // The shell half is what the guard is really about: `fs-plugin.ts` must not reach `shell.ts`'s Node imports.
          assert.notInclude(
            graph.modules.map(module => path.relative(repository, module)),
            path.join('plugins', 'tools-core', 'src', 'shell.ts'),
          )
        }),
      // Reads and parses the entry's graph, the kernel's included.
      10_000,
    )

    it.effect('`/fs` points at the file-only plugin, and the root entry keeps the shell plugin', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const repository = path.dirname(path.dirname(path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))))))
        const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackageManifest))(
          yield* fs.readFileString(path.join(repository, 'plugins', 'tools-core', 'package.json')),
        )
        assert.deepStrictEqual(manifest.exports, {
          '.': './src/index.ts',
          // The `tools` built-in entry, as data beside its operations (`builtin.ts`): the harness catalog's row lives
          // with the plugin, so a composition ships it from here.
          './builtin': './src/builtin.ts',
          './contracts': './src/contracts.ts',
          './fs': './src/fs-plugin.ts',
          // The hidden child `fs.grep` runs a repeating pattern in: the CLI's generated entry table imports it.
          './grep-main': './src/grep-main.ts',
          './notification': './src/notification.ts',
          './ui/approval-mode': './src/ui/approval-mode.ts',
          './ui/files': './src/ui/files.ts',
          './ui/tool-body': './src/ui/tool-body.ts',
          './ui/folder-ask': './src/ui/folder-ask.ts',
          // `/?file=<path>`: one file as a browser tab of its own.
          './page/file': './src/ui/file-route.ts',
          './patch': './src/patch.ts',
          './reveal': './src/reveal.ts',
          './sandbox-settings': './src/sandbox-settings.ts',
          './secret-files': './src/secret-files.ts',
          './spawn-guard': './src/spawn-guard.ts',
          './workspace': './src/workspace.ts',
          './written-command': './src/written-command.ts',
        })

        const root = yield* Effect.promise(() => import('../src/index.ts'))
        assert.isFunction(root.toolsCorePlugin)
        assert.isFunction(root.approvalsPlugin)
        assert.isDefined(root.ShellJobs)

        const files = yield* Effect.promise(() => import('../src/fs-plugin.ts'))
        assert.isFunction(files.toolsCoreFsPlugin)
        // The file-only entry carries no shell surface: importing it in a page must not load the process services.
        assert.notInclude(Object.keys(files), 'ShellJobs')
        assert.notInclude(Object.keys(files), 'toolsCorePlugin')
      }),
    )
  })
})

/** Bare specifiers the browser build may resolve. Add one only with the reason it is browser-safe. */
const browserSafe = new Set([
  'effect',
  // Contract fingerprints hash with `Digest.layerWebCrypto`: the global WebCrypto every supported runtime has.
  'effect/crypto',
  // `fs.readImage` answers base64 with `Base64.encode`: plain JavaScript over a `Uint8Array`, no platform API.
  'effect/encoding',
  '@notrecode/kernel',
])

/** Node-only packages a plausible edit would pull in: the platform layer, the socket library, the server-side ones. */
const nodeOnly = new Set(['@effect/platform-node', 'ws', '@notrecode/host', '@notrecode/inbox', '@notrecode/runtime', '@notrecode/plugin-host'])

const PackageManifest = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  exports: Schema.optionalKey(Schema.Union([Schema.String, Schema.Record(Schema.String, Schema.Json)])),
})
