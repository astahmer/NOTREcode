import { turnRunKind } from '@notrecode/agent-loop/contracts'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { checkpointsPanel } from './ui-metadata.ts'
import { runsStart } from '@notrecode/runs/contracts'
import { migrate } from '@notrecode/storage'
import { Context, Effect, FileSystem, Layer, Option, Path, Schema } from 'effect'
import { Digest } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import { type BlobLimits, defaultLimits, defaultIgnores } from './blobs.ts'
import { type Recorder, makeRecorder } from './capture.ts'
import { checkpointsCreate, checkpointsDiff, checkpointsList, checkpointsRewind, checkpointOperations } from './contracts.ts'
import { makeGit } from './git.ts'
import { makeJj } from './jj.ts'
import { type Rewinder, makeRewinder } from './rewind.ts'
import { defaultMaxPerThread, makeStore, migrations } from './store.ts'

export interface CheckpointsOptions {
  /**
   * Take a checkpoint at the start of every `agent.turn` run (its `runs.start`), through an `around` contribution.
   * Default true, which needs @notrecode/runs loaded; false loads the plugin for manual checkpoints only.
   */
  readonly eachTurn?: boolean
  /** Operation id a conversation rewind calls to fork the thread. Default `threads.fork`. */
  readonly forkOperationId?: string
  /** Bounds of the fallback snapshot (a project without a JJ workspace). */
  readonly blobs?: {
    readonly maxFiles?: number
    readonly maxFileBytes?: number
    readonly maxTotalBytes?: number
    readonly ignore?: ReadonlyArray<string>
  }
  /** Checkpoints kept per thread (default 100): a new one past the cap drops the oldest and the blobs only it used. */
  readonly retention?: { readonly maxPerThread?: number | undefined }
  /** The `jj` executable and environment; defaults to `jj` on `PATH` with the host environment. */
  readonly jj?: {
    readonly command?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs?: number
  }
  /** The `git` executable and environment, for a workspace that spans repositories or is a plain git worktree. */
  readonly git?: {
    readonly command?: string
    readonly environment?: Readonly<Record<string, string | undefined>>
    readonly timeoutMs?: number
  }
}

const TurnStart = Schema.Struct({ threadId: Schema.String })
const decodeTurnStart = Schema.decodeUnknownOption(TurnStart)

const limitsOf = (options: CheckpointsOptions['blobs']): BlobLimits => ({
  maxFiles: options?.maxFiles ?? defaultLimits.maxFiles,
  maxFileBytes: options?.maxFileBytes ?? defaultLimits.maxFileBytes,
  maxTotalBytes: options?.maxTotalBytes ?? defaultLimits.maxTotalBytes,
  ignore: options?.ignore ?? defaultIgnores,
})

/** Builds the recorder and the rewinder once per generation, on the services the entry point provides. */
const buildServices = Effect.fn('services build')(function* (options: CheckpointsOptions) {
  const sql = yield* SqlClient.SqlClient
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // The entry point provides no digest service; checkpoints builds its own (WebCrypto SHA-256) and keeps it for the
  // generation's lifetime, so the content addresses are stable across processes.
  const digest = Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
  yield* migrate({ plugin: 'checkpoints', migrations })
  const jj = yield* makeJj({
    command: options.jj?.command ?? 'jj',
    environment: options.jj?.environment ?? {},
    timeoutMs: options.jj?.timeoutMs ?? 60_000,
  })
  const git = yield* makeGit({
    command: options.git?.command ?? 'git',
    environment: options.git?.environment ?? {},
    timeoutMs: options.git?.timeoutMs ?? 60_000,
  })

  const store = makeStore(sql, { maxPerThread: options.retention?.maxPerThread ?? defaultMaxPerThread })
  const blobs = { fs, path, digest, limits: limitsOf(options.blobs) }
  return {
    store,
    recorder: makeRecorder({ store, jj, git, blobs }),
    rewinder: makeRewinder({ store, jj, git, blobs, forkOperationId: options.forkOperationId ?? 'threads.fork' }),
  }
})

/**
 * DSH's "Rewind to an earlier turn…" (owner round 5): the Checkpoints panel on the focused thread, from the ⋯ menu. A
 * terminal runs the panel's own rewind (`/rewind <checkpointId>`: files and conversation, typing the id confirms) and
 * moves to the forked conversation.
 */
const rewindCommand = {
  _tag: 'ComposerCommand',
  plugin: 'checkpoints',
  id: 'checkpoints.rewind-to',
  slash: 'rewind',
  title: 'Rewind to an earlier turn…',
  description: "Return the thread or its files to a turn's checkpoint",
  icon: 'history',
  section: 'thread',
  run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'checkpoints' } },
  terminal: { _tag: 'Operation', operation: 'checkpoints.rewind', input: { files: true, conversation: true, confirm: true } },
  opens: 'conversation.threadId',
  needsThread: true,
  more: true,
} as const

const operationsOf = (services: { readonly recorder: Recorder; readonly rewinder: Rewinder; readonly store: ReturnType<typeof makeStore> }) => [
  contribute(checkpointsCreate).impl({
    name: 'capture',
    run: input => services.recorder.record({ threadId: input.threadId, label: input.label }),
  }),
  contribute(checkpointsList).impl({
    name: 'list',
    run: input => services.store.list(input.threadId, input.limit ?? 50),
  }),
  contribute(checkpointsDiff).impl({
    name: 'diff',
    run: input => services.rewinder.diff(input),
  }),
  contribute(checkpointsRewind).impl({
    name: 'rewind',
    run: input =>
      services.rewinder.rewind({
        checkpointId: input.checkpointId,
        files: input.files ?? false,
        conversation: input.conversation ?? false,
      }),
  }),
]

/**
 * The `around` contribution that makes a checkpoint at the start of every agent turn. A capture failure is logged and
 * never fails the turn: a safety net that breaks the thing it protects is worse than none.
 */
const turnContribution = (recorder: Recorder) =>
  contribute(runsStart).around({
    name: 'turn-start-checkpoint',
    wrap: next => input => {
      if (input.kind !== turnRunKind) return next(input)
      const fromInput = Option.map(decodeTurnStart(input.input), decoded => decoded.threadId)
      const threadId = input.threadId ?? Option.getOrUndefined(fromInput)
      // The caller may name the run id (`agent.run` does), and then the checkpoint is the source of `since: { turn }`.
      const runId = input.runId
      if (threadId === undefined) return next(input)
      return Effect.gen(function* () {
        yield* recorder
          .recordAtTurnStart(threadId, runId)
          .pipe(Effect.catchCause(cause => Effect.logWarning('checkpoints: could not record the turn checkpoint; the turn continues', cause)))
        return yield* next(input)
      })
    },
  })

/**
 * Per-turn checkpoints and rewind of the conversation and the files together. A turn start records the thread's newest
 * message seq and the state of the directory it works in: JJ operation/change/commit ids when the thread has a
 * workspace, a bounded content-addressed file snapshot otherwise. `checkpoints.list` shows the rewind points,
 * `checkpoints.diff` says what changed, and `checkpoints.rewind` restores the files and/or forks the thread.
 *
 * Load it after `runs` (the turn seam is `runs.start`), `threads` (messages, and `threads.fork` for a conversation
 * rewind) and `tools-core` (the fallback `workspace.root`); `workspace` makes the file half cheap and exact.
 */
export const checkpointsPlugin = (options: CheckpointsOptions = {}) =>
  definePlugin({
    id: 'checkpoints',
    version: '0.1.0',
    operations: checkpointOperations,
    setup: Effect.map(buildServices(options), services => [
      ...operationsOf(services),
      ...(options.eachTurn === false ? [] : [turnContribution(services.recorder)]),
      // The thread's Checkpoints panel, and DSH's "Rewind to an earlier turn…" in the composer's ⋯ menu that opens it.
      // Selected by id, so a kernel without the layout plugin keeps this plugin whole.
      contributeEach({
        select: operation => operation.id === 'ui.contributions',
        build: () => ({
          phase: 'finalize',
          name: 'ui-checkpoints-rewind',
          map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
            Effect.succeed(input.slot === undefined ? [...entries, rewindCommand, checkpointsPanel] : entries),
        }),
      }),
    ]),
  })
