import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect } from 'effect'
import {
  fsApplyPatch,
  fsCheckImages,
  fsEdit,
  fsGlob,
  fsGrep,
  fsList,
  fsMentions,
  fsRead,
  fsReadImage,
  fsReadText,
  fsWatch,
  fsWrite,
  workspaceFileAt,
  workspaceRoot,
} from './contracts.ts'
import { fsContributions } from './fs-tools.ts'
import { defaultLimits, type ToolLimits } from './limits.ts'
import { makeReadLedger } from './read-ledger.ts'
import { makeResolver } from './workspace.ts'

export interface ToolsCoreFsOptions {
  readonly limits?: Partial<ToolLimits>
  /** The folder the tools may reach, as `Path` sees it: the installation root here, `/` over a browser folder handle. */
  readonly root: string
}

/**
 * The file tools only: `toolsCorePlugin` without `shellContributions`. A page can boot it (a browser `FileSystem` layer
 * and the pure `Path` layer are all it needs), and a host that must not run commands (the instant help page) registers
 * nothing that spawns a process: no `shell.*` operation exists in the generation at all. It takes its root as an option
 * instead of reading the `Workspace` service, so the caller never needs services this variant does not support.
 * Approval is a separate plugin (`approvalsPlugin`).
 */
export const toolsCoreFsPlugin = (options: ToolsCoreFsOptions) =>
  definePlugin({
    id: 'tools-core-fs',
    version: '1.0.0',
    operations: [
      workspaceRoot,
      workspaceFileAt,
      fsRead,
      fsReadImage,
      fsCheckImages,
      fsReadText,
      fsWrite,
      fsEdit,
      fsApplyPatch,
      fsGlob,
      fsGrep,
      fsMentions,
      fsList,
      fsWatch,
    ],
    setup: Effect.gen(function* () {
      const limits = { ...defaultLimits, ...options.limits }
      const resolve = yield* makeResolver
      const root = contribute(workspaceRoot).impl({ name: 'installation-root', strength: 'default', run: () => Effect.succeed({ root: options.root }) })
      const files = yield* fsContributions({ resolve, ledger: makeReadLedger(), limits })

      return [root, ...files]
    }),
  })
