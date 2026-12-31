import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

/** The runs journal could not be read or written during a hand-over. Its own error: `JournalError` lives in the runs plugin's `contracts.ts`. */
export class RunHandoverFailed extends Schema.TaggedError<RunHandoverFailed>()('RunHandoverFailed', {
  operation: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Check that the runs database under NOTRECODE_HOME is writable; runs.recover resumes stranded runs from their journal.'),
    ),
  ),
}) {}

/**
 * The operations a server calls to hand its runs to the next one. The runs plugin and the agent runtimes implement them;
 * the servers in `apps/cli` call them and may not import a plugin, so both meet here. Kept out of the runs plugin's
 * `contracts.ts`: a thin client imports that module, and an operation defined there lands in the thin TUI's bundle even
 * though no thin client can call it.
 */
export const runsHandover = defineOperation({
  id: 'runs.handover',
  kind: 'mutation',
  description:
    "Internal: every run this runtime drives finishes the step it is in, then stops at its next step with its lease released and its state unchanged, so the next server's runs.recover continues it at once. Answers the runs it hands over, and the ones it keeps. Runs only when a server hands its runs to a newer one.",
  input: Schema.Struct({
    detached: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Runs whose work goes on outside this process (a CLI under its keeper): their drives end now instead of at the next step.',
    }),
    taker: Schema.optionalKey(
      Schema.Struct({
        pid: Schema.Int.annotate({ description: 'Its process, which wrote down the settings it applies.' }),
        plugins: Schema.Array(Schema.String).annotate({ description: 'The plugins it loads, as `id@version`.' }),
        repins: Schema.Array(Schema.String).annotate({
          description: 'The run kinds it registers with `repinOnDrift`: it continues such a run although a plugin the run depends on is gone.',
        }),
      }),
    ).annotate({
      description:
        'What the next server loads: a run that depends on a plugin missing there stays here and goes on to its end, unless its kind is in `repins`. So does a run of a project with approvals or a sandbox of its own that server does not apply. Without it every run is handed over.',
    }),
    takeBack: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'The server that took the runs is gone: this runtime drives runs again instead of stopping them at their next step. Answers the runs told to stop before that whose work here has not ended yet.',
    }),
  }),
  output: Schema.Struct({
    runIds: Schema.Array(Schema.String),
    staying: Schema.Array(Schema.String).annotate({
      description:
        'Runs driven here that the next server could not drive: they depend on a plugin it does not load, or their project has settings it does not apply.',
    }),
  }),
  error: RunHandoverFailed,
})

/** Held until there is something to say, so the server that takes the runs learns of each one at once and never polls. */
export const runsHandedOver = defineOperation({
  id: 'runs.handedOver',
  kind: 'query',
  description:
    'Internal: the runs this runtime let go of since `after`, held until there is one. `next` is the `after` of the following call. Read only by the server that hands its runs to a newer one.',
  input: Schema.Struct({ after: Schema.Int }),
  output: Schema.Struct({ runIds: Schema.Array(Schema.String), next: Schema.Int }),
  error: RunHandoverFailed,
})

export const runsTakeOver = defineOperation({
  id: 'runs.takeOver',
  kind: 'mutation',
  description:
    'Internal: drives exactly the runs another server let go of, each under the row and key it already has. A run that finished, waits for something or is driven by anyone is left alone; `leased` names the ones a live lease still holds. Runs only when a server hands its runs over.',
  input: Schema.Struct({ runIds: Schema.Array(Schema.String) }),
  output: Schema.Struct({
    taken: Schema.Array(Schema.String),
    leased: Schema.Array(Schema.String),
    repins: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Only when asked for no run: the run kinds this runtime continues although a plugin is gone, for the `taker` of `runs.handover`.',
    }),
  }),
  error: RunHandoverFailed,
})

/**
 * Internal: a `notre serve` that handed its port to a successor calls it before it drains. Every external CLI turn this
 * process follows through a keeper is marked handed over, so its scope detaches instead of stopping the CLI, and the
 * draining server stops waiting for those runs: the successor re-attaches to their keepers once this process is gone.
 */
export const agentExternalHandover = defineOperation({
  id: 'agent.external.handover',
  kind: 'mutation',
  description:
    'Internal: hands every external CLI turn this server follows through a keeper over to the next server, which re-attaches to their keepers; the CLIs keep running. Answers the runs handed over. Runs only when a server hands over to a newer one.',
  input: Schema.Struct({
    warmOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Mark only warm session turns: a plain stop leaves them working under their keepers, while a turn’s own keeper still stops its CLI.',
    }),
    takeBack: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'The server that was to take the turns is gone: unmark them, so a turn that ends or is stopped here stops its CLI again.',
    }),
    runIds: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'With `takeBack`: only the turns of these runs, which stay with this server.',
    }),
  }),
  output: Schema.Struct({ runIds: Schema.Array(Schema.String) }),
})
