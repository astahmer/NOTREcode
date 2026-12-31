import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { processesPlugin } from '@notrecode/processes'
import type { CommandLimit } from '@notrecode/processes/limits'
import { codeDiagnostics, type CodeIntelSettings } from '../src/contracts.ts'
import { codeIntelPlugin } from '../src/plugin.ts'
import { fakeLspSource } from './harness.ts'

interface ServerInput {
  readonly diagnose: (
    root: string,
  ) => Effect.Effect<{ readonly checked: ReadonlyArray<string>; readonly unchecked: ReadonlyArray<{ readonly reason: string }> }, unknown>
  readonly roots: ReadonlyArray<string>
}

const asHuman = (project: string): Invocation => ({
  participant: { id: 'alice', kind: 'human' },
  scope: { project },
  correlationId: 'server-limits',
})

const withServers = (
  options: { readonly limits: ReadonlyArray<CommandLimit>; readonly diagnostics: NonNullable<CodeIntelSettings['diagnostics']> },
  use: (input: ServerInput) => Effect.Effect<void, unknown>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const base = yield* fs.makeTempDirectoryScoped({ prefix: 'code-intel-limits-' })
      const home = path.join(base, 'home')
      const bin = path.join(base, 'bin')
      const roots = [path.join(base, 'a'), path.join(base, 'b')]
      yield* fs.makeDirectory(home, { recursive: true })
      yield* fs.makeDirectory(bin, { recursive: true })
      yield* fs.writeFileString(path.join(bin, 'fake-lsp.mjs'), fakeLspSource)
      yield* fs.writeFileString(
        path.join(bin, 'lsp-server.mjs'),
        [
          "for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit(0))",
          "process.stdin.on('end', () => process.exit(0))",
          "await import('./fake-lsp.mjs')",
        ].join('\n'),
      )
      yield* Effect.forEach(
        roots,
        root =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(root, { recursive: true })
            yield* fs.writeFileString(path.join(root, 'a.ts'), 'export const a = 1\n')
          }),
        { discard: true },
      )
      const settings: CodeIntelSettings = {
        diagnostics: options.diagnostics,
        servers: [{ language: 'typescript', command: [globalThis.process.execPath, path.join(bin, 'lsp-server.mjs')], extensions: ['.ts'] }],
      }
      const services = yield* Layer.build(Layer.merge(Workspace.layer(roots[0] ?? base), ShellJobs.layer))
      const kernel = yield* makeKernel([processesPlugin({ home, limits: options.limits }), toolsCorePlugin(), codeIntelPlugin(settings)]).pipe(
        Effect.provide(services),
      )
      const diagnose = (root: string) => kernel.invoke(codeDiagnostics, { paths: ['a.ts'] }).pipe(withInvocation(asHuman(root)))

      yield* use({ diagnose, roots })
    }),
  ).pipe(Effect.provide(NodeServices.layer), Effect.orDie)

describe('code-intel spawn limits', () => {
  it.live('refuses a second language server over the limit and reports why the file stayed unchecked', () =>
    withServers({ limits: [{ command: 'lsp-server', max: 1 }], diagnostics: { maxServers: 2 } }, ({ diagnose, roots }) =>
      Effect.gen(function* () {
        const [firstRoot = '', secondRoot = ''] = roots
        const first = yield* diagnose(firstRoot)
        assert.deepStrictEqual(first.checked, ['a.ts'])

        const second = yield* diagnose(secondRoot)
        assert.deepStrictEqual(second.checked, [])
        assert.include(second.unchecked[0]?.reason ?? '', 'lsp-server is limited to 1 at a time')
        assert.include(second.unchecked[0]?.reason ?? '', 'notre machine end-surplus')
      }),
    ),
  )

  it.live('frees the slot when the pool stops the least recently used server, so the next workspace starts', () =>
    withServers({ limits: [{ command: 'lsp-server', max: 1 }], diagnostics: { maxServers: 1 } }, ({ diagnose, roots }) =>
      Effect.gen(function* () {
        const [firstRoot = '', secondRoot = ''] = roots
        const first = yield* diagnose(firstRoot)
        assert.deepStrictEqual(first.checked, ['a.ts'])
        const second = yield* diagnose(secondRoot)
        assert.deepStrictEqual(second.checked, ['a.ts'])
      }),
    ),
  )
})
