import * as NodeServices from '@effect/platform-node/NodeServices'
import { type Invocation } from '@notrecode/kernel/invocation'
import { type ApprovalIssuerShape } from '@notrecode/kernel/approval'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { type ApprovalsOptions, approvalsPlugin, ShellJobs, type ToolsCoreOptions, toolsCorePlugin, Workspace } from '../src/index.ts'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { human } from '@notrecode/kernel-test/invocation'

export const agentIn = (thread: string, project?: string): Invocation => ({
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: project === undefined ? { thread } : { thread, project },
  correlationId: `run-${thread}`,
})

export const alice = human('alice', { correlationId: 'alice' })

/**
 * A kernel with tools-core over a fresh temporary workspace. `approvals` adds the approval plugin; without it every
 * call is admitted, which is what the tool behavior tests want.
 */
export const workspace = (
  options: {
    readonly tools?: ToolsCoreOptions
    readonly approvals?: ApprovalsOptions
    readonly files?: Readonly<Record<string, string>>
    readonly plugins?: ReadonlyArray<Plugin<never>>
    /** An existing workspace root, so two kernels can model two processes on one repository. */
    readonly root?: string
    /** Wraps the real file system the kernel runs on, so a test can answer a platform edge from memory. */
    readonly fileSystem?: (real: FileSystem.FileSystem) => FileSystem.FileSystem
    /** The issuer whose grants the kernel honours, so a test can approve a parked call the way a person's answer does. */
    readonly approvalIssuer?: ApprovalIssuerShape
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = options.root ?? (yield* fs.makeTempDirectoryScoped({ prefix: 'tools-core-' }))
    yield* Effect.forEach(
      Object.entries(options.files ?? {}),
      ([file, content]) =>
        Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), content)),
      { concurrency: 'unbounded', discard: true },
    )
    const tools = toolsCorePlugin(options.tools)
    const plugins = [personOnlyPlugin, ...(options.approvals === undefined ? [tools] : [tools, approvalsPlugin(options.approvals)]), ...(options.plugins ?? [])]
    // Built in the test scope, as an entry point would: background jobs outlive the call that started them.
    const services = yield* Layer.build(Layer.merge(Workspace.layer(root), ShellJobs.layer))
    const made = makeKernel(plugins, options.approvalIssuer === undefined ? undefined : { approvalIssuer: options.approvalIssuer })
    const kernel = yield* (
      options.fileSystem === undefined
        ? made
        : made.pipe(Effect.provideServiceEffect(FileSystem.FileSystem, Effect.map(FileSystem.FileSystem, options.fileSystem)))
    ).pipe(Effect.provide(services))

    return { kernel, root, fs, path }
  }).pipe(Effect.provide(NodeServices.layer))
