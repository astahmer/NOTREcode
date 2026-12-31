import { Caller, defineCliCommand, Output, render, renderElement } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, Schema, Stream } from 'effect'
import { type Fire, triggersRun, type WakeInput, wakeMe, WakeSource, wakeThreadOf } from '../contracts.ts'

/** One fire as the supervisor prints it: the outcome word carries the meaning and the glyph only repeats it. */
const fireLine = (fire: Fire) =>
  `${presentation.statusLabel(fire.outcome === 'fired' ? 'ok' : 'warning', { word: fire.outcome })} ${fire.triggerId} · ${fire.reason}`

/** What `notre wake` fills in: the thread it names, plus every optional part of the trigger the flags left out. */
type WakeOptions = Omit<WakeInput, 'threadId'> & { readonly threadId: string }

/**
 * `notre wake <thread> on <source> [target] [flags]`: one trigger whose action wakes the thread's agent. It prints what it
 * created as one block — the source, the thread it wakes, when it runs — then the one command that reads its history,
 * which is the only thing a person needs next.
 */
const wake = Effect.fn('triggers wake')(function* (options: WakeOptions) {
  const caller = yield* Caller
  const out = yield* Output
  const result = yield* caller.invoke(wakeMe, options)
  yield* render(
    result,
    Effect.gen(function* () {
      const trigger = result.trigger
      const thread = wakeThreadOf(trigger.action)
      yield* out.line(presentation.statusLabel('ok', { word: `created trigger ${trigger.id}` }))
      for (const line of presentation.keyValues([
        { key: 'source', value: `${trigger.source.type} · ${trigger.summary}${trigger.once ? ' (once)' : ''}` },
        { key: 'wakes', value: thread },
        ...(trigger.source.type === 'webhook' ? [{ key: 'deliveries', value: `POST <notre serve address>/hooks/${trigger.id}` }] : []),
        { key: 'runs', value: 'while `notre serve` (or `notre triggers run`) is up' },
        { key: 'next', value: `notre triggers history ${trigger.id}` },
      ]))
        yield* out.line(line)
    }),
  )
})

/** The supervisor in the foreground: every enabled trigger fires while this runs; each fire is one line (JSONL with --json). */
const run = Effect.fn('triggers run')(function* () {
  const caller = yield* Caller
  const out = yield* Output
  yield* out.status('running every enabled trigger; Ctrl-C stops.')
  yield* caller.stream(triggersRun, {}).pipe(Stream.runForEach(fired => renderElement(fired, out.line(fireLine(fired)))))
})

const optional = <A>(key: string, value: A | undefined) => (value === undefined ? {} : { [key]: value })

export const wakeCommand = defineCliCommand({
  args: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread whose agent wakes up.' }),
    on: Schema.Literal('on').annotate({ description: 'The word `on`.' }),
    source: WakeSource.annotate({
      description: 'What wakes it.',
    }),
    target: Schema.optionalKey(
      Schema.String.annotate({
        description:
          '30m / an ISO time (timer), a cron expression, a run id, a thread id, a process name, an event source, a command (poll, script), owner/repo#12 (pr), github|linear|generic (webhook), fleet bookmark or commit id (landing).',
      }),
    ),
  }),
  flags: Schema.Struct({
    event: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Narrow it: run state, pull request event (merged, closed, review, checks, comment, push), event type, webhook event.',
      }),
    ),
    match: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'A regular expression the message text (thread) or the output (process, poll) must match; a poll with it wakes once. Refused on other sources.',
      }),
    ),
    every: Schema.optionalKey(Schema.String.annotate({ description: 'Repeat (timer) or poll interval: 30s, 5m, 1h.' })),
    secret: Schema.optionalKey(Schema.String.annotate({ description: 'Webhook HMAC secret as secret:ALIAS.' })),
    message: Schema.optionalKey(Schema.String.annotate({ description: 'What the agent reads when it wakes.' })),
    agent: Schema.optionalKey(
      Schema.String.annotate({ description: 'Agent to run (default: the thread’s route; a thread with none takes yours, else the wake is refused).' }),
    ),
    once: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Disable after the first wake (default: one-shot sources only).' })),
  }),
  run: ({ args, flags }) =>
    wake({
      threadId: args.thread,
      on: args.source,
      ...optional('target', args.target),
      ...optional('event', flags.event),
      ...optional('match', flags.match),
      ...optional('every', flags.every),
      ...optional('secret', flags.secret),
      ...optional('message', flags.message),
      ...optional('agent', flags.agent),
      ...optional('once', flags.once),
    }),
})

export const triggersRunCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({}),
  run: () => run(),
})
