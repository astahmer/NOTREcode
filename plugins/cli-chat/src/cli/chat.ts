import { turnRunKind } from '@notrecode/agent-loop/contracts'
import { type ReplCalls, turns } from '@notrecode/agent-loop/cli/turn'
import { turnRender } from '@notrecode/agent-loop/cli/turn-render'
import { Caller, type CallerShape, type CliPreparation, defineCliCommand, failure, LiveServe, Output, projectPath, render } from '@notrecode/cli-plugin'
import { expandMentions } from '@notrecode/cli-repl/mentions'
import { runsList } from '@notrecode/runs/contracts'
import { threadsArchive, threadsCreate, threadsGet, threadsPurge, ThreadTitles } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'

const permissionModes = ['ask', 'auto-edit', 'full-access', 'full-auto'] as const

/**
 * Where a turn this command starts runs, decided before anything boots. `Served`: this home's `notre serve` runs it, so
 * it outlives the command (VISION §6 item 10). `Here`: this process runs it and it stops with the command, because no
 * serve answers (`alone`), the serve would hold this home's first token to `server.expose` (`not-owner`), the serve would
 * run it under other settings than this folder's (`settings`, with what differs), or the user asked for that (`--local`).
 * A turn sent with `--remote`, `--remote-url` or `--server` is `Here` too as far as this command can tell, and its caller
 * is remote: it keeps its own Ctrl-C.
 */
type Placement =
  | { readonly _tag: 'Served'; readonly url: string }
  | { readonly _tag: 'Here'; readonly why: 'alone' | 'local' | 'not-owner' }
  | { readonly _tag: 'Here'; readonly why: 'settings'; readonly differs: string }

interface ChatOptions {
  /** A thread id, or `new` to create one titled from the message. */
  readonly thread: string
  /** The message to post before the turn starts; absent with `--follow`. */
  readonly message: string | undefined
  readonly agent: string | undefined
  readonly model: string | undefined
  /** Approve every parked tool call without asking (`--yes`). */
  readonly yes: boolean
  /** `--permission-mode`: the thread's approval mode, set before the turn starts (what `-p` takes too). */
  readonly permissionMode: (typeof permissionModes)[number] | undefined
  /** `--workspace`: create the thread's JJ workspace when the thread is created. */
  readonly workspace: boolean
  /** `--title`: the new thread's title; absent titles it from the message's first line. */
  readonly title: string | undefined
  /** `--attach`: files sent with the message; images reach vision models and the artifact store keeps them. */
  readonly attach: ReadonlyArray<string>
  /** `--follow`: attach to the turn already running on the thread instead of starting one. */
  readonly follow: boolean
  /** `--after`: the cursor the last line this client saw carried; with `--follow`, the resume point. */
  readonly after: number | undefined
  readonly placement: Placement
}

/** What `chat` reads of `workspaces.get`/`workspaces.create`, called by id so it runs with the workspace plugin off. */
const decodeWorkspace = Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String }))

/** What `chat` reads of `runtime.info` on a server: the project a new thread records there. */
const decodeInfo = Schema.decodeUnknownEffect(Schema.Struct({ project: Schema.NullOr(Schema.String) }))

/**
 * `--follow`: attach to the turn already running on a thread this process did not start, from the cursor another client
 * reached. Nothing is started and nothing is cancelled: this process is a reader, so it may come and go while the turn
 * runs wherever its driver holds it.
 */
const followTurn = Effect.fn('follow turn')(function* (options: ChatOptions, calls: ReplCalls) {
  const out = yield* Output
  if (options.message !== undefined)
    return yield* failure(
      '--follow attaches to a running turn and posts nothing',
      'Drop the message to watch the turn, or drop --follow to start a new one.',
      'invalid_value',
    )
  const threadId = (yield* calls.invoke(threadsGet, { thread: options.thread })).id
  // The newest turn on the thread, whatever state it is in. Asking only for the running ones is a race this command
  // cannot win: a turn that finishes between that check and the subscription loses nothing now, because the attach
  // ends on the run's durable journal, which still holds the terminal state it reached.
  const [running] = yield* calls.invoke(runsList, { kind: turnRunKind, threadId, limit: 1 })
  if (running === undefined)
    return yield* failure(
      `no turn has started on thread ${threadId}`,
      `Start one with \`notre chat ${threadId} "<text>"\`, or list what it did with \`notre runs list --thread ${threadId}\`.`,
      'not_found',
    )
  yield* out.status(`following turn ${running.runId} (${running.state}) from cursor ${options.after ?? 'now'}`)
  const transcript = turns.transcript()
  const phase = yield* turnRender.progress
  const attached = yield* turnRender.withProgress(
    phase,
    turns.attach({
      kernel: calls,
      runId: running.runId,
      threadId,
      after: options.after,
      emit: turnRender.textRenderer(transcript.push, phase),
    }),
  )
  yield* out.status(`turn ${running.runId} ended: ${attached.state}${attached.reason === null ? '' : ` — ${attached.reason}`}`)
  yield* out.status(`resume with --after ${attached.cursor ?? options.after ?? 0}`)
})

/**
 * The project a new thread records on the side that owns it: this machine's for a local turn, the server's own for a
 * remote one (`runtime.info`), so a remote `--workspace` never touches this machine's copy.
 */
const threadProjectOf = (caller: CallerShape, here: string) =>
  caller.remote
    ? caller.invokeEncoded('runtime.info', {}).pipe(
        Effect.flatMap(decodeInfo),
        Effect.map(info => info.project ?? undefined),
        Effect.orElseSucceed(() => undefined),
      )
    : Effect.succeed(here)

/** The line that says where the turn runs, so nobody closes a terminal believing the work goes on (or stops) when it does not. */
const placementLine = (placement: Placement, remote: boolean, threadId: string): string | undefined => {
  if (placement._tag === 'Served')
    return `[handed to notre serve at ${placement.url}: thread ${threadId} runs there; Ctrl-C stops watching and leaves it running]`
  if (remote) return undefined
  if (placement.why === 'local') return '[--local: the turn runs in this process and stops with it]'
  if (placement.why === 'not-owner')
    return "[the turn runs in this process and stops with it: this home's `notre serve` runs, but the first of server.tokens is not the owner's token, so it is not handed turns]"
  if (placement.why === 'settings')
    return `[the turn runs in this process and stops with it: this home's \`notre serve\` would run it under other settings (${placement.differs}); run it from the serve's folder, or with the same settings, to hand it over]`
  return '[the turn runs in this process and stops with it: no `notre serve` runs for this home; start one and the next turn keeps running after this command]'
}

/** What Ctrl-C on a handed turn prints: the turn goes on, and the two ways to keep reading it. */
const detachedLine = (url: string, threadId: string, runId: string | undefined): string =>
  `[detached: ${runId === undefined ? `thread ${threadId}` : `run ${runId}`} keeps running on notre serve at ${url}; follow it with \`notre chat ${threadId} --follow\` or open ${url}/?thread=${threadId}; \`notre threads interrupt ${threadId}\` stops it]`

/**
 * One turn on any connection: the same code drives this process's kernel and a server connection, so a remote turn sends
 * the same message, runs the same loop and renders the same text. `project` is where `@mentions` and `--attach` are read
 * here; `threadProject` is the project the new thread records on the side that owns it.
 */
const chatTurn = Effect.fn('chat turn')(function* (options: ChatOptions, caller: CallerShape) {
  const out = yield* Output
  if (options.follow) return yield* followTurn(options, caller)
  if (options.message === undefined)
    return yield* failure(
      'a message is required unless --follow is given',
      'Run `notre chat <thread> "<text>"`, or `notre chat <thread> --follow` to attach to the turn already running there.',
      'invalid_value',
    )
  const project = yield* projectPath
  // Read before anything is created, so a bad path leaves no empty thread behind.
  const expanded = yield* expandMentions({ text: options.message, project, attach: options.attach })
  if (expanded.missing.length > 0)
    return yield* failure(
      `--attach names no readable file: ${expanded.missing.join(', ')}`,
      'Check the path (relative to the project) and retry; nothing was posted.',
      'invalid_value',
    )
  if (expanded.skipped.length > 0 && options.attach.length > 0)
    return yield* failure(
      `too large to attach: ${expanded.skipped.join(', ')}`,
      'Attach a file under 20 MiB, or mention its path in the message so the agent reads it with a tool.',
      'invalid_value',
    )
  // A turn handed to this home's serve is this machine's: its thread records this project, as a turn run here would.
  const served = options.placement._tag === 'Served' && caller.remote ? options.placement : undefined
  const threadProject = served === undefined ? yield* threadProjectOf(caller, project) : project
  const titled = { title: options.title ?? ThreadTitles.fromMessage(options.message) }
  const created = threadProject === undefined ? titled : { ...titled, project: threadProject }
  const threadId =
    options.thread === 'new' ? (yield* caller.invoke(threadsCreate, created)).id : (yield* caller.invoke(threadsGet, { thread: options.thread })).id

  if (options.workspace) {
    // By id: the workspace plugin may be off. A thread the boot gave a workspace already has one; otherwise it is created
    // here, in the project the thread records, instead of failing a workspace the user asked for.
    const workspace = yield* caller.invokeEncoded('workspaces.get', { thread: threadId }).pipe(
      Effect.catch(() => caller.invokeEncoded('workspaces.create', { thread: threadId, project: threadProject ?? project })),
      Effect.flatMap(decodeWorkspace),
      Effect.catch(() =>
        failure(
          `thread ${threadId} was created without a JJ workspace`,
          `Enable the workspace plugin (\`notre plugins enable workspace\`) or create one with \`notre workspaces create ${threadId}\`. The thread itself exists and is usable.`,
        ),
      ),
    )
    yield* out.status(`workspace ${workspace.path}`)
  }

  const placed = placementLine(options.placement, caller.remote, threadId)
  if (placed !== undefined) yield* out.status(placed)

  if (options.permissionMode !== undefined)
    // By id: the approvals policy is another plugin's (A1), and a runtime without it refuses the call by name.
    yield* caller.invokeEncoded('approvals.setMode', { level: 'thread', id: threadId, mode: options.permissionMode })

  if (expanded.attached.length > 0) yield* out.status(`[attached ${expanded.attached.join(', ')}]`)
  const transcript = turns.transcript()
  const phase = yield* turnRender.progress
  let started = false
  let runId: string | undefined
  // A turn refused before it started (an unknown agent, a model no one serves) leaves no thread this command created
  // for it (QA rerun 2026-12-12 N9): the thread holds only the message just sent, so it goes with the refusal.
  const discardCreated =
    options.thread === 'new'
      ? Effect.andThen(caller.invoke(threadsArchive, { thread: threadId }), caller.invoke(threadsPurge, { threads: [threadId], confirm: true })).pipe(
          Effect.catch(() => out.status(`thread ${threadId} was left behind; \`notre threads archive ${threadId}\` hides it`)),
        )
      : Effect.void
  const outcome = yield* turnRender
    .withProgress(
      phase,
      turns.run({
        kernel: caller,
        threadId,
        start: { _tag: 'message', parts: expanded.parts, attachments: expanded.attachments },
        agent: options.agent,
        model: options.model,
        decide: turnRender.oneShotDecide({ yes: options.yes, interactive: true }),
        emit: turnRender.textRenderer(transcript.push, phase),
        onRun: id =>
          Effect.sync(() => {
            started = true
            runId = id
          }),
        onInterrupt: served === undefined ? 'interrupt' : 'detach',
      }),
    )
    .pipe(
      Effect.tapError(() => (started ? Effect.void : discardCreated)),
      Effect.onInterrupt(() => (served === undefined ? Effect.void : out.status(detachedLine(served.url, threadId, runId)))),
    )
  const run = outcome.run
  yield* out.status(`run ${run.runId}: ${run.state}${run.reason === null ? '' : ` — ${run.reason}`}`)
  // `runs.pause` records no reason, and a budget at its pause threshold is the usual cause.
  if (run.state === 'paused')
    yield* out.status(`held: \`notre budgets status\` shows a budget that paused it; \`notre runs resume ${run.runId}\` continues it once the hold is lifted.`)
  if (run.state === 'failed')
    return yield* failure(
      `the turn failed: ${run.reason ?? 'no reason recorded'}`,
      `Inspect it with \`notre runs show ${run.runId}\`: the reason above names the way out. A new message starts a new turn.`,
    )
  yield* render(run, Effect.void)
})

/** What `prepare` hands the boot: where the turn runs when the user named no server, and the serve to hand it to, if any. */
const placed = (here: Placement, serve?: string): CliPreparation<Placement> =>
  serve === undefined ? { value: here } : { value: here, handOff: { url: serve, value: { _tag: 'Served', url: serve } } }

/**
 * `notre chat [<thread>] [<message>]`: one turn, its text streamed to stdout and its progress to stderr. One argument alone
 * is the message, on a new thread: the explicit form `notre` names when free text is refused (`cli.barePrompt`). `new`
 * stays the thread, so `notre chat new` is still the missing message it always was.
 */
const resolve = (args: { readonly thread?: string; readonly message?: string }, follow: boolean) =>
  args.thread !== undefined && args.thread !== 'new' && args.message === undefined && !follow
    ? { thread: 'new', message: args.thread }
    : { thread: args.thread, message: args.message }

export const chat = defineCliCommand({
  args: Schema.Struct({
    thread: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Thread id, or "new" to create one titled from the message (or from --title). One argument alone is the message, on a new thread.',
      }),
    ),
    message: Schema.optionalKey(Schema.String.annotate({ description: 'The message to post before the turn starts; omit it with --follow.' })),
  }),
  flags: Schema.Struct({
    agent: Schema.optionalKey(Schema.String.annotate({ description: 'Agent id (default: the configured default agent).' })),
    model: Schema.optionalKey(Schema.String.annotate({ description: 'Model id, e.g. anthropic/claude-sonnet-4-5 (`notre models list` shows the ids).' })),
    yes: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Approve every parked tool call without asking.' })),
    permissionMode: Schema.optionalKey(
      Schema.Literals(permissionModes).annotate({
        description: "Set the thread's approval mode first (approvals.setMode): ask | auto-edit | full-access (full-auto is its old name).",
      }),
    ),
    workspace: Schema.optionalKey(Schema.Boolean.annotate({ description: "Create the new thread's JJ workspace together with it." })),
    title: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Title of the new thread (default: the first line of the message); the landing queue describes the landed revision with it.',
      }),
    ),
    attach: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description: 'Send a file with the message (repeatable): images and PDFs reach vision models, any file is kept as an artifact.',
      }),
    ),
    follow: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: 'Attach to the turn already running on the thread instead of posting a message: streams it from where another client left off.',
      }),
    ),
    after: Schema.optionalKey(
      Schema.Int.annotate({ description: 'With --follow: the `cursor` of the last line you saw, to resume with no repeated and no lost event.' }),
    ),
    local: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Run the turn in this process even when this home's `notre serve` runs; it then stops with this command.",
      }),
    ),
  }),
  // `--follow` is a reader: it boots without boot recovery, so watching a turn never takes it over. A turn goes to this
  // home's live `notre serve` when one answers, so it outlives this command; otherwise (or with `--local`) it boots the
  // full profile here, so `notre runs approve` resumes it on the same plugin set it pinned.
  prepare: ({ flags }) =>
    Effect.gen(function* () {
      const here: Placement = { _tag: 'Here', why: flags.local === true ? 'local' : 'alone' }
      if (flags.follow === true) return { ...placed(here), recoverRuns: false as const }
      if (flags.local === true) return placed(here)
      const serve = yield* (yield* LiveServe).connection
      if (Option.isNone(serve)) return placed(here)
      // Only the owner's own credential is served every operation a turn calls; another token is held to `server.expose`,
      // which may not serve `agent.run`, so its turn stays here rather than fail where it used to work.
      if (serve.value.owner !== true) return placed({ _tag: 'Here', why: 'not-owner' })
      // The serve runs a turn under its own folder's `.notrecode/` and approval mode: a repository that asks before each
      // tool keeps its turn here rather than have the serve run its tools unasked.
      const differs = serve.value.differs === undefined ? "this CLI cannot tell the serve's settings" : yield* serve.value.differs
      if (differs !== undefined) return placed({ _tag: 'Here', why: 'settings', differs })
      return placed(here, serve.value.url)
    }),
  run: ({ args, flags, prepared }) =>
    Effect.gen(function* () {
      const follow = flags.follow === true
      const target = resolve(args, follow)
      const workspace = flags.workspace === true
      const thread = target.thread
      if (thread === undefined)
        return yield* failure(
          'notre chat needs a thread and a message',
          'Run `notre chat "<prompt>"` for one turn on a new thread, or `notre chat <thread> --follow` to attach to the turn already running there.',
          'missing_required',
        )
      // A thread's title is written once, when the thread is created; changing it afterwards is a rename (`threads.rename`).
      if (flags.title !== undefined && thread !== 'new')
        return yield* failure(
          '--title names a new thread',
          `Run \`notre chat new "<text>" --title "<title>"\`, or rename this thread with \`notre threads rename ${thread} "<title>"\`.`,
          'invalid_value',
        )
      if (workspace && thread !== 'new')
        return yield* failure(
          '--workspace creates a workspace together with a new thread',
          `Run \`notre chat new "<text>" --workspace\`, or create the workspace explicitly with \`notre workspaces create ${thread}\` from another shell.`,
          'invalid_value',
        )
      const caller = yield* Caller
      return yield* chatTurn(
        {
          thread,
          message: target.message,
          agent: flags.agent,
          model: flags.model,
          yes: flags.yes === true,
          permissionMode: flags.permissionMode,
          workspace,
          title: flags.title,
          attach: flags.attach ?? [],
          follow,
          after: flags.after,
          placement: prepared,
        },
        caller,
      )
    }),
})
