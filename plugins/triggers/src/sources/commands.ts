import { Kernel } from '@notrecode/kernel/kernel-service'
import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { ContentHash } from '@notrecode/kernel/hash'
import { Clock, Duration, Effect, Option, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SourceFailed, type SourceEvent } from '../contracts.ts'
import { Durations } from '../duration.ts'
import { SourceEnd, type SourceContext, triggerSource } from '../source.ts'
import { type Json, Template } from '../template.ts'

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const toJson = Schema.decodeUnknownEffect(Schema.Json)

const outputLimit = 256_000

/** Runs one command to completion (bounded output, a timeout kills the process group). */
const runCommand = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  input: {
    readonly command: string
    readonly args?: ReadonlyArray<string>
    readonly cwd?: string | undefined
    readonly shell?: boolean
    readonly timeoutMs: number
  },
) =>
  captureProcessTail({ ...input, timeout: Duration.millis(input.timeoutMs), maxBytes: outputLimit }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.flatMap(captured => (captured.timedOut ? Effect.fail(`timed out after ${input.timeoutMs} ms`) : Effect.succeed(captured))),
  )

const shellCommand = (command: string, cwd: string | undefined) =>
  ChildProcess.make(
    command,
    cwd === undefined ? { shell: true, stdin: 'ignore', forceKillAfter: '1 second' } : { shell: true, stdin: 'ignore', forceKillAfter: '1 second', cwd },
  )

/** Between two looks: the value, since when it is the same, and the last look that answered. */
interface Look {
  readonly previous: Json | null
  readonly movedAt: number
  readonly seenAt: number | undefined
  readonly first: boolean
}

const numberOf = (value: Json | undefined): number | undefined => (typeof value === 'number' ? value : undefined)

/**
 * Observes `observe` every `every` milliseconds and emits when the observed value changes. The first observation only
 * records the value, unless `fireOnStart`; a failed observation is skipped (logged) and retried next round. A trigger that
 * waits for one event ends when nothing can bring it: `over` says so, or every look failed for the quiet limit, or, with
 * `stale`, the value did not move for as long. A standing watch never ends.
 */
const changes = (options: {
  readonly everyMs: number
  readonly context: SourceContext
  /** Why no later change can matter, read off the value (a merged pull request); null while one still can. */
  readonly over?: (current: Json) => string | null
  /** Ends a one-time wait whose value stays the same: for a command, which cannot say it is finished. */
  readonly stale?: boolean
  readonly fireOnStart: boolean
  readonly observe: Effect.Effect<Json, string, Kernel>
  readonly toEvents: (current: Json, previous: Json | null) => ReadonlyArray<SourceEvent>
  readonly label: string
}) => {
  const { context } = options
  const saved = Template.objectOf(context.cursor)
  const quiet = Math.max(context.quietMillis, 3 * options.everyMs)
  const start: Look = { previous: saved['last'] ?? null, movedAt: numberOf(saved['at']) ?? context.createdAt, seenAt: undefined, first: true }
  const end = (why: string) => [[SourceEnd.event(why)], Option.none<Look>()] as const

  return Stream.paginate(start, (state): Effect.Effect<readonly [ReadonlyArray<SourceEvent>, Option.Option<Look>], never, Kernel> =>
    Effect.gen(function* () {
      if (!state.first) yield* Effect.sleep(Duration.millis(options.everyMs))
      const now = yield* Clock.currentTimeMillis
      const observed = yield* Effect.result(options.observe)
      if (observed._tag === 'Failure') {
        yield* Effect.logWarning(`${options.label}: ${observed.failure}; it is observed again in ${Durations.describe(options.everyMs)}`)
        // Counted from this start: what failed while nothing ran was never looked at.
        const seenAt = state.seenAt ?? now
        if (context.once && now - seenAt >= quiet) return end(`${options.label} could not be read for ${Durations.describe(quiet)} (${observed.failure})`)

        return [[], Option.some({ ...state, seenAt, first: false })] as const
      }

      const current = observed.success
      const over = context.once ? (options.over?.(current) ?? null) : null
      if (JSON.stringify(current) === JSON.stringify(state.previous)) {
        if (over !== null) return end(over)
        if (context.once && options.stale === true && now - state.movedAt >= quiet)
          return end(`${options.label} answered the same for ${Durations.describe(quiet)}`)

        return [[], Option.some({ ...state, seenAt: now, first: false })] as const
      }
      const next = Option.some<Look>({ previous: current, movedAt: now, seenAt: now, first: false })
      const cursor: Json = { last: current, at: now }
      const checkpoint: SourceEvent = { key: null, subject: null, summary: '', data: null, cursor, checkpoint: true }
      if (state.previous === null && !options.fireOnStart) return [[checkpoint], next] as const
      const events = options.toEvents(current, state.previous).map(event => ({ ...event, cursor }))
      // A change nobody listens to still moves the cursor, so a restart compares against what was last seen.
      return [events.length === 0 ? [checkpoint] : events, next] as const
    }),
  )
}

const PollConfig = Schema.Struct({
  every: Schema.optionalKey(Schema.String).annotate({ description: 'Interval, default 1m.' }),
  command: Schema.optionalKey(Schema.String).annotate({ description: 'A shell command; its stdout (JSON when it parses) is the observed value.' }),
  operation: Schema.optionalKey(Schema.String).annotate({ description: 'Or an operation id whose output is the observed value.' }),
  input: Schema.optionalKey(Schema.Json),
  cwd: Schema.optionalKey(Schema.String),
  select: Schema.optionalKey(Schema.String).annotate({ description: 'A dotted path into the JSON value; only that part counts as a change.' }),
  timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3_600 }))),
  fireOnStart: Schema.optionalKey(Schema.Boolean),
})
type PollConfig = typeof PollConfig.Type

const ScriptConfig = Schema.Struct({
  command: Schema.NonEmptyString.annotate({ description: 'A long-running shell command; every stdout line is an event (JSON lines keep their fields).' }),
  cwd: Schema.optionalKey(Schema.String),
})

const VcsConfig = Schema.Struct({
  ref: Schema.NonEmptyString.annotate({ description: 'A jj revset that names one revision (main@origin, trunk()) or a git ref (origin/main, HEAD).' }),
  tool: Schema.optionalKey(Schema.Literals(['jj', 'git'])).annotate({ description: 'Default jj.' }),
  cwd: Schema.optionalKey(Schema.String),
  every: Schema.optionalKey(Schema.String).annotate({ description: 'Interval, default 1m.' }),
  executable: Schema.optionalKey(Schema.String).annotate({ description: 'The jj or git executable (default jj or git).' }),
})

const PrConfig = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(/^[\w.-]+\/[\w.-]+$/)).annotate({ description: 'owner/name' }),
  number: Schema.Int.check(Schema.isGreaterThan(0)),
  every: Schema.optionalKey(Schema.String),
  events: Schema.optionalKey(Schema.Array(Schema.Literals(['merged', 'closed', 'reopened', 'review', 'checks', 'comment', 'push']))),
  gh: Schema.optionalKey(Schema.String).annotate({ description: 'The gh executable (default `gh`), authenticated with `gh auth login`.' }),
})

/** One `statusCheckRollup` entry: a CheckRun (`status`/`conclusion`) or a legacy commit StatusContext (`state`). */
const Check = Schema.Struct({
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const PrView = Schema.Struct({
  state: Schema.String,
  url: Schema.optionalKey(Schema.String),
  title: Schema.optionalKey(Schema.String),
  mergedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  headRefOid: Schema.optionalKey(Schema.String),
  comments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  statusCheckRollup: Schema.optionalKey(Schema.Array(Check)),
})
const decodePrView = Schema.decodeUnknownOption(PrView)

const checkPending = (check: typeof Check.Type) =>
  (check.status !== undefined && check.status !== null && check.status !== 'COMPLETED') || check.state === 'PENDING'

const checkFailing = (check: typeof Check.Type) =>
  check.conclusion === 'FAILURE' || check.conclusion === 'TIMED_OUT' || check.conclusion === 'CANCELLED' || check.state === 'FAILURE' || check.state === 'ERROR'

/** One word for a PR's checks: none, pending while any runs, then failing or passing. */
const checksWord = (checks: ReadonlyArray<typeof Check.Type>): string => {
  if (checks.length === 0) return 'none'
  if (checks.some(checkPending)) return 'pending'
  return checks.some(checkFailing) ? 'failing' : 'passing'
}

/** The fields of a PR whose changes are events; small, so it is the cursor itself. */
const prSnapshot = (view: typeof PrView.Type): Json => {
  const checks = view.statusCheckRollup ?? []
  return {
    state: view.state,
    mergedAt: view.mergedAt ?? null,
    review: view.reviewDecision ?? null,
    head: view.headRefOid ?? null,
    comments: view.comments?.length ?? 0,
    checks: checksWord(checks),
    url: view.url ?? null,
    title: view.title ?? null,
  }
}

/** Event names a change between two PR snapshots means. */
const prEvents = (current: Json, previous: Json | null): ReadonlyArray<{ readonly name: string; readonly detail: string }> => {
  const changed = (key: string) => JSON.stringify(Template.fieldOf(current, key)) !== JSON.stringify(Template.fieldOf(previous, key))
  const state = String(Template.fieldOf(current, 'state'))
  const events: Array<{ name: string; detail: string }> = []
  if (changed('state') || previous === null) {
    if (state === 'MERGED') events.push({ name: 'merged', detail: String(Template.fieldOf(current, 'mergedAt')) })
    if (state === 'CLOSED') events.push({ name: 'closed', detail: 'closed' })
    if (state === 'OPEN' && previous !== null) events.push({ name: 'reopened', detail: 'open' })
  }
  if (previous !== null) {
    if (changed('review') && Template.fieldOf(current, 'review') !== null) events.push({ name: 'review', detail: String(Template.fieldOf(current, 'review')) })
    // Keyed by head, not by the aggregate alone: a push whose checks finish before the next poll with the same result
    // as the previous head must still say checks settled for the new head.
    if ((changed('checks') || changed('head')) && Template.fieldOf(current, 'checks') !== 'pending')
      events.push({ name: 'checks', detail: `${String(Template.fieldOf(current, 'head'))}:${String(Template.fieldOf(current, 'checks'))}` })
    if (changed('comments') && Number(Template.fieldOf(current, 'comments')) > Number(Template.fieldOf(previous, 'comments')))
      events.push({ name: 'comment', detail: String(Template.fieldOf(current, 'comments')) })
    if (changed('head')) events.push({ name: 'push', detail: String(Template.fieldOf(current, 'head')) })
  }
  return events
}

const failed = (type: string, hint: string) => (cause: unknown) =>
  new SourceFailed({ type, message: cause instanceof Error ? cause.message : String(cause), hint })

/** Sources that run commands: `poll` (a command or operation, fire on change), `script` (stdout lines), `github.pr` (gh) and `vcs.ref` (jj or git). */
export const commandSources = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) => [
  ...triggerSource({
    type: 'poll',
    description: 'Runs a command or an operation on an interval and fires when its output (or the `select`ed part) changes.',
    config: PollConfig,
    eventData: Schema.Struct({ value: Schema.Json, previous: Schema.Json }),
    validate: (config: PollConfig) => {
      if ((config.command === undefined) === (config.operation === undefined)) return 'set exactly one of command or operation'
      if (config.every !== undefined && Durations.parse(config.every) === undefined) return `every: cannot read "${config.every}" as a duration`
      return null
    },
    describe: config => ({
      summary: `poll ${config.command ?? config.operation ?? ''}${config.select === undefined ? '' : ` .${config.select}`} every ${Durations.describe(Durations.parse(config.every ?? '1m') ?? 60_000)}`,
    }),
    events: (config, context) => {
      const select = (value: Json): Json => (config.select === undefined ? value : (Template.readPath(value, config.select) ?? null))
      const timeoutMs = (config.timeoutSeconds ?? 60) * 1000
      const observe: Effect.Effect<Json, string, Kernel> =
        config.operation !== undefined
          ? Effect.gen(function* () {
              const kernel = yield* Kernel
              const output = yield* kernel
                .invokeEncoded(config.operation ?? '', config.input ?? {})
                .pipe(Effect.mapError(error => `${config.operation}: ${error._tag}`))

              return select(yield* Effect.mapError(toJson(output), error => error.message))
            })
          : Effect.gen(function* () {
              const result = yield* runCommand(spawner, { command: config.command ?? '', cwd: config.cwd, shell: true, timeoutMs }).pipe(
                Effect.mapError(error => `\`${config.command}\` failed: ${String(error)}`),
              )
              if (result.exitCode !== 0) return yield* Effect.fail(`\`${config.command}\` exited ${result.exitCode}: ${result.stderr.trim().slice(0, 300)}`)

              const text = result.stdout.trim()
              return select(Option.getOrElse(decodeJson(text), (): Json => text))
            })
      return changes({
        everyMs: Durations.parse(config.every ?? '1m') ?? 60_000,
        context,
        fireOnStart: config.fireOnStart ?? false,
        observe,
        stale: true,
        label: `poll ${config.command ?? config.operation}`,
        toEvents: (current, before) => [
          {
            key: `poll:${ContentHash.short(JSON.stringify(current))}`,
            subject: null,
            summary: `${config.command ?? config.operation} changed${typeof current === 'string' ? `: ${current.slice(0, 120)}` : ''}`,
            data: { value: Template.bounded(current), previous: Template.bounded(before ?? null) },
          },
        ],
      })
    },
  }),
  ...triggerSource({
    type: 'script',
    description: 'A custom long-running command: every stdout line is an event (a JSON line keeps its fields; `key`/`id` dedups, `summary` describes).',
    config: ScriptConfig,
    // Every stdout line is data as it parses: the fields are whatever the command prints.
    eventData: Schema.Record(Schema.String, Schema.Json),
    describe: config => ({ summary: `script ${config.command}` }),
    events: config =>
      Stream.unwrap(
        Effect.map(spawner.spawn(shellCommand(config.command, config.cwd)), handle =>
          handle.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.filter(line => line.trim().length > 0),
            Stream.map((line): SourceEvent => {
              const parsed = decodeJson(line)
              const data: Json = Option.match(parsed, {
                onNone: () => ({ line }),
                onSome: value => (Template.isJsonObject(value) ? value : { line, value }),
              })
              const keyField = Template.fieldOf(data, 'key') ?? Template.fieldOf(data, 'id')
              const summary = Template.fieldOf(data, 'summary')
              return {
                key: typeof keyField === 'string' || typeof keyField === 'number' ? `script:${keyField}` : null,
                subject: null,
                summary: typeof summary === 'string' ? summary : line.slice(0, 160),
                data: Template.bounded(data),
              }
            }),
          ),
        ),
      ).pipe(Stream.mapError(failed('script', `Check that \`${config.command}\` runs in a shell${config.cwd === undefined ? '' : ` in ${config.cwd}`}.`))),
  }),
  ...triggerSource({
    type: 'github.pr',
    description: 'A GitHub pull request changed, polled with `gh pr view`: merged, closed, reopened, review, checks (settled), comment, push.',
    config: PrConfig,
    eventData: Schema.Struct({
      repo: Schema.String,
      number: Schema.Number,
      event: Schema.String,
      state: Schema.String,
      mergedAt: Schema.NullOr(Schema.String),
      review: Schema.NullOr(Schema.String),
      head: Schema.NullOr(Schema.String),
      comments: Schema.Number,
      checks: Schema.String,
      url: Schema.NullOr(Schema.String),
      title: Schema.NullOr(Schema.String),
    }),
    validate: config =>
      config.every !== undefined && Durations.parse(config.every) === undefined ? `every: cannot read "${config.every}" as a duration` : null,
    describe: config => ({
      summary: `PR ${config.repo}#${config.number}${config.events === undefined ? '' : ` ${config.events.join('/')}`}`,
      once: config.events !== undefined && config.events.every(name => name === 'merged' || name === 'closed'),
    }),
    events: (config, context) => {
      const wanted: ReadonlyArray<string> | undefined = config.events
      const observe = Effect.gen(function* () {
        const result = yield* runCommand(spawner, {
          command: config.gh ?? 'gh',
          args: [
            'pr',
            'view',
            String(config.number),
            '--repo',
            config.repo,
            '--json',
            'state,url,title,mergedAt,reviewDecision,headRefOid,comments,statusCheckRollup',
          ],
          timeoutMs: 60_000,
        }).pipe(Effect.mapError(error => `gh failed: ${String(error)} (install gh and run gh auth login)`))
        if (result.exitCode !== 0) return yield* Effect.fail(`gh pr view exited ${result.exitCode}: ${result.stderr.trim().slice(0, 300)}`)
        const view = Option.flatMap(decodeJson(result.stdout), decodePrView)
        if (Option.isNone(view)) return yield* Effect.fail('gh pr view returned no readable PR JSON')

        return prSnapshot(view.value)
      })
      return changes({
        everyMs: Durations.parse(config.every ?? '1m') ?? 60_000,
        context,
        // The first observation fires only for a terminal state (asking to wake on a PR that already merged wakes at once).
        fireOnStart: true,
        observe,
        over: current => (Template.fieldOf(current, 'state') === 'MERGED' ? `PR ${config.repo}#${config.number} is merged` : null),
        label: `PR ${config.repo}#${config.number}`,
        toEvents: (current, before) =>
          prEvents(current, before)
            .filter(event => (wanted === undefined ? before !== null || event.name === 'merged' || event.name === 'closed' : wanted.includes(event.name)))
            .map(event => ({
              key: `pr:${config.repo}#${config.number}:${event.name}:${event.detail}`,
              subject: null,
              summary: `PR ${config.repo}#${config.number} ${event.name}${event.name === 'review' || event.name === 'checks' ? ` (${String(Template.fieldOf(current, event.name === 'review' ? 'review' : 'checks'))})` : ''}`,
              data: { repo: config.repo, number: config.number, event: event.name, ...Template.objectOf(current) },
            })),
      })
    },
  }),
  ...triggerSource({
    type: 'vcs.ref',
    description: 'A jj revision or git ref moved in the local checkout (it does not fetch): the commit a revset or ref names changed.',
    config: VcsConfig,
    eventData: Schema.Struct({ ref: Schema.String, tool: Schema.String, commit: Schema.String, previous: Schema.NullOr(Schema.String) }),
    validate: config =>
      config.every !== undefined && Durations.parse(config.every) === undefined ? `every: cannot read "${config.every}" as a duration` : null,
    describe: config => ({ summary: `${config.tool ?? 'jj'} ${config.ref} moves` }),
    events: (config, context) => {
      const tool = config.tool ?? 'jj'
      const executable = config.executable ?? tool
      const observe = Effect.gen(function* () {
        const args =
          tool === 'git'
            ? ['rev-parse', '--verify', `${config.ref}^{commit}`]
            : ['--no-pager', '--color=never', 'log', '--ignore-working-copy', '--no-graph', '-r', config.ref, '-T', 'commit_id ++ "\n"']
        const result = yield* runCommand(spawner, { command: executable, args, cwd: config.cwd, timeoutMs: 60_000 }).pipe(
          Effect.mapError(error => `\`${executable}\` could not run: ${String(error)} (is it installed, and is the ref in this checkout?)`),
        )
        if (result.exitCode !== 0)
          return yield* Effect.fail(`\`${tool} could not read ${config.ref}\` exited ${result.exitCode}: ${result.stderr.trim().slice(0, 300)}`)
        const commits = result.stdout
          .split('\n')
          .map(line => line.trim())
          .filter(line => line.length > 0)
        if (commits.length === 0) return yield* Effect.fail(`${config.ref} names no revision`)
        if (commits.length > 1) return yield* Effect.fail(`${config.ref} names ${commits.length} revisions; give a revset that names one`)

        return { commit: commits[0] ?? '' }
      })
      return changes({
        everyMs: Durations.parse(config.every ?? '1m') ?? 60_000,
        context,
        // The first observation only records the commit: a trigger created now fires on the next move, not on its own start.
        fireOnStart: false,
        observe,
        label: `vcs ${config.ref}`,
        toEvents: (current, before) => {
          const commit = String(Template.fieldOf(current, 'commit'))
          const previousCommit = Template.fieldOf(before, 'commit')
          return [
            {
              key: `vcs:${config.ref}:${commit}`,
              subject: null,
              summary: `${config.ref} moved to ${commit.slice(0, 12)}`,
              data: { ref: config.ref, tool, commit, previous: typeof previousCommit === 'string' ? previousCommit : null },
            },
          ]
        },
      })
    },
  }),
]
