import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

/** A `provider/model` id (`models.list` names them): a settings form draws the model picker for it. */
const ModelSetting = Schema.String.check(Schema.isMinLength(1)).annotate({ [settingKindKey]: 'model' })

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0))

/** How the classify step treats a judge's advice: `off` (final, free) or `decide` (one call per classification). */
const SignalAdviceMode = Schema.Literals(['off', 'decide'])
export type SignalAdviceMode = typeof SignalAdviceMode.Type

/**
 * `plugins.builtin.self-improve.config`. Its own module, importing `effect` only, so the runtime's built-in table can
 * hold it without evaluating the plugin. Every collector is on and free (one SQLite row per friction event, nothing on
 * a successful fast call beyond a clock read); the model review is the one part that spends money, so it is off until
 * `review.enabled` is set.
 */
export const wholeTurnOperations: ReadonlyArray<string> = ['agent.run', 'runs.start', 'runs.resume', 'runs.drive', 'runs.body']

export const SelfImproveOptions = Schema.Struct({
  /** Which signals the collectors record: failed and slow calls, queries, rejected runs, corrections. */
  collectors: Schema.optionalKey(
    Schema.Struct({
      /** Failed mutation calls (and queries with `queries`), keyed by operation and error tag. Default on. */
      failures: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Failed mutation calls (and queries with `queries`), keyed by operation and error tag. Default on.',
        default: true,
      }),
      /** Mutation calls (and queries with `queries`) slower than `slowMs`. Default on. */
      slow: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Mutation calls (and queries with `queries`) slower than `slowMs`. Default on.',
        default: true,
      }),
      /**
       * Time and record queries too. Default off: a failing query is mostly a probe (`workspaces.get` asking whether a
       * thread has a workspace, the top signal of the first dogfooding pass), and unwrapped queries keep the kernel's
       * direct path for reads, the hot path.
       */
      queries: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Time and record queries too. Default off: a failing query is mostly a probe (`workspaces.get` asking whether a thread has a workspace, the top signal of the first dogfooding pass), and unwrapped queries keep the kernel's direct path for reads, the hot path.",
        default: false,
      }),
      /** Rejected approvals (`runs.reject`) and retried runs (`runs.retry`). Default on. */
      runs: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Rejected approvals (`runs.reject`) and retried runs (`runs.retry`). Default on.',
        default: true,
      }),
      /** A human message right after an agent's that reads as pushback (lexical, first 400 characters). Default on. */
      corrections: Schema.optionalKey(Schema.Boolean).annotate({
        description: "A human message right after an agent's that reads as pushback (lexical, first 400 characters). Default on.",
        default: true,
      }),
    }).annotate({
      description: 'Which signals the collectors record: failed and slow calls, queries, rejected runs, corrections.',
      default: { failures: true, slow: true, queries: false, runs: true, corrections: true },
    }),
  ),
  /**
   * Error tags that are control flow, not friction. Default `['RunSuspended']` (a durable run parking on an approval).
   */
  ignoreErrors: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Error tags that are control flow, not friction. Default `['RunSuspended']` (a durable run parking on an approval).",
    default: ['RunSuspended'],
  }),
  /** Operations that last a whole turn by design; their duration is the agent's work, not friction. */
  ignoreSlow: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Operations never counted as slow because they last a whole agent turn by design. Default: agent.run and the runs.* turn operations.',
    default: wholeTurnOperations,
  }),
  /** A call slower than this counts as friction. Default 30 000 ms. */
  slowMs: Schema.optionalKey(PositiveInt).annotate({ description: 'A call slower than this counts as friction. Default 30 000 ms.', default: 30_000 }),
  /** Events kept; beyond it the signal with the most events loses its oldest. Default 5 000. */
  maxEvents: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 1_000_000 }))).annotate({
    description: 'Events kept; beyond it the signal with the most events loses its oldest, so a repeated failure never pushes a rare one out. Default 5 000.',
    default: 5_000,
  }),
  /**
   * When a signal counts as recurring: seen in `threads` threads or `hits` times. Defaults 2 and 3, so one person's
   * session proposes once the same failure comes back (3 and 10 proposed nothing in the first dogfooding pass).
   */
  recurring: Schema.optionalKey(
    Schema.Struct({
      threads: Schema.optionalKey(PositiveInt).annotate({ description: 'Threads in which a key must appear to count as recurring. Default 2.', default: 2 }),
      hits: Schema.optionalKey(PositiveInt).annotate({ description: 'Hits a key needs to count as recurring. Default 3.', default: 3 }),
    }),
  ).annotate({
    description:
      "When a signal counts as recurring: seen in `threads` threads or `hits` times. Defaults 2 and 3, so one person's session proposes once the same failure comes back (3 and 10 proposed nothing in the first dogfooding pass).",
    default: { threads: 2, hits: 3 },
  }),
  /**
   * The thread a recurring signal wakes, once per key per day: the plugin asks the triggers plugin to wake it with a
   * one-line summary of the signal. Unset (the default) wakes nothing. Setting it spends that thread's tokens on every
   * recurring key, which is why it takes a person.
   */
  retroThread: Schema.optionalKey(Schema.NonEmptyString).annotate({
    description:
      'The thread a recurring signal wakes, once per key per day: self-improve asks the triggers plugin to wake it with a one-line summary. Unset (the default) wakes nothing; setting it spends that thread’s tokens on every recurring key.',
  }),
  /**
   * Whether a judge may second-guess the session-pattern classifier: `off` (the default) keeps the heuristic final and
   * spends nothing, `decide` asks a cheap model once per classification that fires, and the only answer it can act on
   * demotes the pattern to a near miss. See `signal-advice.ts`.
   */
  signalAdvice: Schema.optionalKey(SignalAdviceMode).annotate({
    description:
      "Whether a judge may second-guess the session-pattern classifier: 'off' (the default) keeps the heuristic final and spends nothing; 'decide' asks a cheap model once per classification that runs, and it can only demote a pattern to a near miss, never promote one.",
    default: 'off',
  }),
  /** The model review that turns recorded friction into proposals: off until it is enabled. */
  review: Schema.optionalKey(
    Schema.Struct({
      enabled: Schema.Boolean.annotate({ description: 'Run the model review; off by default.', default: false }),
      /** A cheap model; default `deepseek/deepseek-chat`. `models.invoke` checks the id. */
      model: Schema.optionalKey(ModelSetting).annotate({
        description: 'A cheap model; default `deepseek/deepseek-chat`. `models.invoke` checks the id.',
        default: 'deepseek/deepseek-chat',
      }),
      maxOutputTokens: Schema.optionalKey(PositiveInt).annotate({
        description: 'Most tokens one review model answer may carry. Default 1 200.',
        default: 1_200,
      }),
      /** Signals sent to the model per review. Default 10. */
      maxSignals: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
        description: 'Signals sent to the model per review. Default 10.',
        default: 10,
      }),
      /** New proposals stored per review; the rest wait for the next one. Default 3. */
      maxProposals: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 }))).annotate({
        description: 'New proposals stored per review; the rest wait for the next one. Default 3.',
        default: 3,
      }),
      /** Days a `helped` verdict is watched before a key that did not fall is demoted to `confounded`. Default 14. */
      watchDays: Schema.optionalKey(PositiveInt).annotate({
        description: 'Days a `helped` verdict is watched before a key that did not fall is demoted to `confounded`. Default 14.',
        default: 14,
      }),
      /** New friction events since the last fire before a trigger runs the review. Default 5. */
      minEvents: Schema.optionalKey(PositiveInt).annotate({
        description: 'New friction events since the last run before a trigger runs the review. Default 5.',
        default: 5,
      }),
      /**
       * Micro-dollars the retro may spend per UTC day, installation-wide, charged to its own participant
       * (`self-improve:retro`). Unset (the default): no automatic retro — a trigger, automation or agent acting for a
       * person never reaches the model, only a person's own `improve.review` call does.
       */
      dailyCeilingMicros: Schema.optionalKey(PositiveInt).annotate({
        description:
          'Micro-dollars the retro may spend per UTC day, installation-wide, charged to its own participant (`self-improve:retro`). Unset (the default): no automatic retro — a trigger or agent acting for a person never reaches the model, only a person’s own `improve.review` call does.',
      }),
    }).annotate({
      description: 'The model review that turns recorded friction into proposals: off until it is enabled.',
      default: { enabled: false, model: 'deepseek/deepseek-chat', maxOutputTokens: 1_200, maxSignals: 10, maxProposals: 3, watchDays: 14, minEvents: 5 },
    }),
  ),
  /**
   * `improve.retro`: the loop running on its own. Off until a person turns it on, because a fire spends tokens; and never
   * past the budget it names.
   */
  retro: Schema.optionalKey(
    Schema.Struct({
      /** Run the retro on a trigger. Default off: a fire spends tokens, so nobody's installation starts spending on its own. */
      enabled: Schema.Boolean.annotate({
        description: 'Run the retro on a trigger. Default off: a run spends tokens, so nobody’s installation starts spending on its own.',
        default: false,
      }),
      /** At most one fire per this many minutes, whatever the trigger asks for. Default 60. */
      cooldownMinutes: Schema.optionalKey(PositiveInt).annotate({
        description: 'At most one run per this many minutes, whatever the trigger asks for. Default 60.',
        default: 60,
      }),
      /**
       * The `@notrecode/budgets` definition that is the loop's ceiling: a fire is skipped while it has nothing left. Omitted
       * or unreadable means the loop does not spend either.
       */
      budgetId: Schema.optionalKey(Schema.NonEmptyString).annotate({
        description:
          "The budgets definition that is the loop's ceiling: a run is skipped while it has nothing left. When it is set and cannot be read, the loop does not spend.",
      }),
    }).annotate({
      description: 'The loop running on its own: off by default, at most one run per cooldown, never past its budget.',
      default: { enabled: false, cooldownMinutes: 60 },
    }),
  ),
})
export type SelfImproveOptions = typeof SelfImproveOptions.Type

export const defaultThresholds = { threads: 2, hits: 3 } as const
