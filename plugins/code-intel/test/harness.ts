import * as NodeServices from '@effect/platform-node/NodeServices'
import { type ApprovalIssuerShape, makeApprovalIssuer } from '@notrecode/kernel/approval'
import { type Invocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type ApprovalsOptions, approvalsPlugin, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { type CodeIntelSettings } from '../src/contracts.ts'
import { codeIntelPlugin } from '../src/plugin.ts'

/** A one-line script that runs a fixture from `test/fixtures` (Node resolves its imports there, wherever the shim is written). */
const fixtureShim = (name: string) => `import ${JSON.stringify(new URL(`./fixtures/${name}`, import.meta.url).href)}\n`

/** A formatter that trims trailing whitespace and ends the file with one newline; failure and sleep come from env. */
export const formatterSource = fixtureShim('tiny-formatter.mjs')

/** A language server that speaks just enough LSP; see `fixtures/fake-lsp.mjs` for its env switches. */
export const fakeLspSource = fixtureShim('fake-lsp.mjs')

/** An agent on whose behalf a tool call runs: approvals ask it, and an approved call re-runs under its grant. */
export const agentIn = (thread: string, project?: string): Invocation => ({
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: project === undefined ? { thread } : { thread, project },
  correlationId: `run-${thread}`,
})

interface TestWorkspace {
  readonly kernel: KernelShape
  /** The issuer the kernel trusts; a test mints a grant for exactly one call with `issuer.issue({...})`. */
  readonly issuer: ApprovalIssuerShape
  readonly root: string
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly formatter: string
  readonly lsp: string
  readonly execPath: string
}

export interface ScriptPaths {
  readonly root: string
  readonly formatter: string
  readonly lsp: string
  readonly execPath: string
}

type CodeIntelOption = CodeIntelSettings | ((paths: ScriptPaths) => CodeIntelSettings)

export interface TestWorkspaceOptions {
  readonly files?: Readonly<Record<string, string>>
  readonly codeIntel?: CodeIntelOption
  /** A code-intel-only kernel: no tools-core, so a stray edit fails instead of hiding a wiring bug. */
  readonly tools?: boolean
  /** Adds the approval policy; `{}` means ask for every workspace change. */
  readonly approvals?: ApprovalsOptions
  /** Overrides the trusted approval issuers; `['code-intel']` by default. */
  readonly issuers?: ReadonlyArray<string>
  /** More plugins in the same kernel, such as a stand-in for the workspace plugin's `vcs.snapshot`. */
  readonly plugins?: (paths: ScriptPaths) => ReadonlyArray<Plugin<FileSystem.FileSystem | Path.Path>>
}

/**
 * A kernel with tools-core and code-intel over a fresh temporary workspace, plus the tiny formatter and fake LSP
 * scripts inside it. The kernel lives in the test scope, so closing the test closes language servers.
 */
export const testWorkspace = (options: TestWorkspaceOptions = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'code-intel-' })
    const formatter = path.join(root, 'tiny-formatter.mjs')
    const lsp = path.join(root, 'fake-lsp.mjs')
    yield* fs.writeFileString(formatter, formatterSource)
    yield* fs.writeFileString(lsp, fakeLspSource)
    const execPath = globalThis.process.execPath
    const settings = typeof options.codeIntel === 'function' ? options.codeIntel({ root, formatter, lsp, execPath }) : (options.codeIntel ?? {})
    yield* Effect.forEach(
      Object.entries(options.files ?? {}),
      ([file, content]) =>
        Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), content)),
      { concurrency: 'unbounded', discard: true },
    )
    const plugins = [
      ...(options.tools === false ? [] : [toolsCorePlugin()]),
      ...(options.approvals === undefined ? [] : [approvalsPlugin(options.approvals)]),
      codeIntelPlugin(settings),
      ...(options.plugins?.({ root, formatter, lsp, execPath }) ?? []),
    ]
    const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
    const issuer = makeApprovalIssuer()
    const kernel = yield* makeKernel(plugins, { approvalIssuer: issuer, approvalIssuers: options.issuers ?? ['code-intel'] }).pipe(Effect.provide(services))

    return { kernel, issuer, root, fs, path, formatter, lsp, execPath } satisfies TestWorkspace
  }).pipe(Effect.provide(NodeServices.layer))
