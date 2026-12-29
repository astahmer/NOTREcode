import { deliveryUncertain } from '@notrecode/agent-loop/delivery-uncertain'
import { ExternalAgentFailure, ExternalProcessResult } from '@notrecode/agent-runtime-contracts/turn'
import { Effect, Option, Schema } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * What an external turn settles from, journaled rather than held in memory.
 *
 * `activity` answers a replay from the journal and never runs its effect again, so the refs a turn fills while its CLI
 * runs — the session the CLI opened, how many tools it called, the failure it reported — are empty on the drive that
 * resumes the run. Everything the turn decides after its process therefore has to be committed with the process
 * outcome, and read back from there: a receipt, not a second read of the world.
 */

/** The step the CLI's process runs under; its committed result is the receipt below. */
export const externalStep = 'external'

/**
 * Where the dispatch intent goes in the run record: durable before the CLI starts, and never a committed activity, so a
 * turn's own timeline says nothing extra about it while a lost drive still finds it.
 */
export const intentStep = 'external-intent'

/**
 * Where a dispatch's launch authorization goes, next to its intent: a keeper starts its CLI only on a server's `Launch`,
 * which the server sends once this row is committed. A fenced intent without it is proof that no CLI ran.
 */
export const launchStep = 'external-launch'
/**
 * Where a warm-session turn starts in its session's keeper lines, recorded before its messages are written: the keeper,
 * the last line before them and their ids. A drive that resumes the run reads the turn from there to the result that
 * answers them, from the live keeper or from its spool, instead of calling the turn uncertain.
 */
export const warmStep = 'external-warm'
/** The facts a keep-warm ping rebuilds its launch from (`cache-warm-facts.ts`). */
export const cacheWarmStep = 'external-cache-warm'

/**
 * Where a dispatch's CLI writes its report, recorded before the CLI starts: the file (`ExternalProtocol.report`) a drive
 * that resumes a lost dispatch reads as proof of the turn it never committed a receipt for. A report that is absent, or
 * that says anything but that the turn finished, is not proof and leaves the uncertainty standing.
 */
export const reportStep = 'external-report'

/**
 * Why the turn runs as its account (`AccountPick`), beside the account its thread's session ran as before (`from`). A
 * `ranked` pick that left `from` without listing it as skipped is a thread whose cache had expired: nothing held it there.
 */
export const accountPickStep = 'account-pick'

/** The account a dispatch leased, as an id: what its CLI spent belongs to it, whatever the resuming drive would lease. */
const DispatchAccount = Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)))

/**
 * The `CODEX_HOME` a dispatch's `codex exec` runs with, recorded before it starts: the server that picks the turn up after
 * a restart reads the size of its requests there (`CodexRollout.sizes`).
 */
export const codexHomeStep = 'external-codex-home'
const CodexHome = Schema.Struct({ path: Schema.NonEmptyString })

/** The report file one dispatch writes; the path is absolute, bounded like every other field of a record row. */
const ExternalReportFile = Schema.Struct({ path: Schema.String, account: DispatchAccount })
export type ExternalReportFile = typeof ExternalReportFile.Type

/** A session id is one identifier; anything longer is not one and is not stored. */
const sessionLimit = 512

/**
 * That a turn dispatched its CLI, recorded before the spawn: the identities of the turn and a nonce of this drive, and
 * nothing else — no profile, no environment, no credential ever reaches the record. It is the only evidence left when a
 * drive dies between starting a CLI and committing its receipt.
 */
export const ExternalTurnIntent = Schema.Struct({
  nonce: Schema.String,
  agent: Schema.String,
  threadId: Schema.String,
  /**
   * The CLI starts under a keeper, only after its launch was committed (`external-launch`): without that row nothing ran.
   * False for every other path (a worker, an app-server, no keeper), and for an intent written before this field: there
   * an intent alone means a CLI may have run.
   */
  fenced: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /**
   * The CLI starts in a thread that only reads, so it can change nothing. False for an intent written before this field:
   * nobody can say its CLI was held, so it counts as one that may still change files.
   */
  onlyReads: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
})
export type ExternalTurnIntent = typeof ExternalTurnIntent.Type

/** That the CLI of the dispatch `nonce` may start: committed before its keeper is told to start it. */
const ExternalTurnLaunch = Schema.Struct({ nonce: Schema.String, account: DispatchAccount })
type ExternalTurnLaunch = typeof ExternalTurnLaunch.Type

export const ExternalWarmTurn = Schema.Struct({
  keeperId: Schema.String,
  after: Schema.Int,
  uuids: Schema.Array(Schema.String),
  /** The account the session lives in, as leased: its keeper's record names it too, until that keeper is gone. */
  account: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The turn resumed its CLI session on a new keeper after the first one died unanswered; it does so once. */
  retry: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
})
export type ExternalWarmTurn = typeof ExternalWarmTurn.Type

/**
 * One turn's process outcome together with the half of it that used to live only in refs: the session to resume, the
 * tool tally (and the account, which rides on the process result), and the failure the CLI reported — a normalized Vibe
 * gateway diagnostic included, which stays the whole message rather than becoming a green turn on replay.
 */
export const ExternalTurnReceipt = Schema.Struct({
  /** The dispatch this receipt belongs to; null only for a run whose intent predates this field. */
  nonce: Schema.NullOr(Schema.String),
  result: ExternalProcessResult,
  sessionId: Schema.NullOr(Schema.String),
  toolCalls: Schema.Int,
  failure: Schema.NullOr(Schema.String),
})
export type ExternalTurnReceipt = typeof ExternalTurnReceipt.Type

const bounded = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit - 1)}…` : text)

/** The recovery a person can act on: what to read, and the one call that starts a new turn. */
const freshTurnHint = (input: { readonly threadId: string; readonly agent: string }) =>
  `Read what already happened before you retry (\`notre runs show <runId>\`, and \`git status\` in the thread's workspace), then call agent.run again: \`notre ops run agent.run '{"threadId":"${input.threadId}","agent":"${input.agent}","freshSession":true,"wait":true}'\` sends the thread's last message again in a new CLI session, and waits for its answer, instead of resuming one that may be half-written.`

/**
 * The dispatch intent and the receipt as one seam: what a turn writes before a CLI exists, what it commits with the
 * process outcome, and what a replay of the run is allowed to settle from.
 */
export class ExternalReceipt {
  /** How much of the CLI's own text a receipt keeps: a failure is one diagnostic, not the page a gateway answered with. */
  static readonly textLimit = 2_000

  /** The way out a turn whose outcome is uncertain names: read what happened, then the fresh turn on this thread and agent. */
  static freshTurnHint(input: { readonly threadId: string; readonly agent: string }): string {
    return freshTurnHint(input)
  }

  /** The intent one drive records: a fresh nonce, so two drives of one run are two dispatches and never one. */
  static dispatch(input: { readonly agent: string; readonly threadId: string; readonly fenced: boolean; readonly onlyReads?: boolean }): ExternalTurnIntent {
    return { nonce: WallClock.randomId(), agent: input.agent, threadId: input.threadId, fenced: input.fenced, onlyReads: input.onlyReads === true }
  }

  /**
   * Whether an earlier dispatch may have run a CLI: always for an unfenced one, and for a fenced one only when its launch
   * was committed. A fenced intent with no launch is a dispatch whose CLI never ran (a keeper nobody launched).
   */
  static mayHaveRun(input: { readonly intent: ExternalTurnIntent; readonly launch: Option.Option<ExternalTurnLaunch> }): boolean {
    return !input.intent.fenced || Option.exists(input.launch, launch => launch.nonce === input.intent.nonce)
  }

  /** The launch a run committed, or none. */
  static readLaunch(data: typeof Schema.Json.Type): Option.Option<ExternalTurnLaunch> {
    return Schema.decodeUnknownOption(ExternalTurnLaunch)(data)
  }

  static readWarm(data: typeof Schema.Json.Type): Option.Option<ExternalWarmTurn> {
    return Schema.decodeUnknownOption(ExternalWarmTurn)(data)
  }

  /** The intent a run recorded, or none: a record entry that is not one is ignored, like any other foreign entry. */
  static readIntent(data: typeof Schema.Json.Type): Option.Option<ExternalTurnIntent> {
    return Option.filter(Schema.decodeUnknownOption(ExternalTurnIntent)(data), (intent: ExternalTurnIntent) => intent.nonce !== '')
  }

  /** The report file a dispatch declared and the account it ran as, or none when this turn writes none or the row is not one. */
  static readReportFile(data: typeof Schema.Json.Type): Option.Option<ExternalReportFile> {
    return Option.filter(Schema.decodeUnknownOption(ExternalReportFile)(data), named => named.path !== '')
  }

  /** The Codex home a dispatch recorded, or none when it ran no `codex exec` here or the row is not one. */
  static readCodexHome(data: typeof Schema.Json.Type): string | null {
    return Option.getOrNull(Option.map(Schema.decodeUnknownOption(CodexHome)(data), home => home.path))
  }

  /** The receipt one finished turn commits: every field bounded, so one CLI cannot grow a journal row without end. */
  static of(input: {
    readonly intent: ExternalTurnIntent | null
    readonly result: ExternalProcessResult
    readonly sessionId: string | null
    readonly toolCalls: number
    readonly failure: string | null
  }): ExternalTurnReceipt {
    return {
      nonce: input.intent === null ? null : bounded(input.intent.nonce, sessionLimit),
      result: input.result,
      sessionId: input.sessionId === null ? null : bounded(input.sessionId, sessionLimit),
      // A tally is a count of calls that happened: a negative one is a broken row, never a turn that un-called a tool.
      toolCalls: Math.max(0, Math.trunc(input.toolCalls)),
      failure: input.failure === null ? null : bounded(input.failure, ExternalReceipt.textLimit),
    }
  }

  /**
   * The receipt a replay settles from, or none when the row is not one this runtime can trust: an out-of-bounds field is
   * a receipt from something else, and the turn refuses rather than settle from half of it.
   */
  static read(receipt: ExternalTurnReceipt): Option.Option<ExternalTurnReceipt> {
    const withinBounds =
      receipt.toolCalls >= 0 &&
      (receipt.nonce === null || (receipt.nonce !== '' && receipt.nonce.length <= sessionLimit)) &&
      (receipt.sessionId === null || receipt.sessionId.length <= sessionLimit) &&
      (receipt.failure === null || receipt.failure.length <= ExternalReceipt.textLimit)
    return withinBounds ? Option.some(receipt) : Option.none()
  }

  /**
   * A drive found the intent of a dispatch whose receipt never committed: the CLI may have run. Nothing here can prove
   * it did not — an absent report, a 502 or a dead pid are not proof — so the turn reports the uncertainty and starts
   * nothing, which is the one outcome that cannot repeat a side effect.
   */
  static lostDispatch(intent: ExternalTurnIntent): ExternalAgentFailure {
    return new ExternalAgentFailure({
      message: `${deliveryUncertain}: this ${intent.agent} turn was dispatched (intent ${intent.nonce}) and its outcome was never journaled, so a CLI may already have run: this turn starts nothing`,
      hint: freshTurnHint(intent),
    })
  }

  /** The record could not be read, so the fence is a guess: refuse instead of starting a CLI that may have a twin. */
  static unreadableDispatch(input: {
    readonly runId: string
    readonly threadId: string
    readonly agent: string
    readonly cause: string
  }): ExternalAgentFailure {
    return new ExternalAgentFailure({
      message: `this turn cannot tell whether a CLI was already started for it: its run record could not be read (${input.cause})`,
      hint: freshTurnHint(input),
    })
  }

  /** The turn's own receipt is not one this runtime can settle from: say so, and name the fresh turn instead of a guess. */
  static unreadableReceipt(input: { readonly runId: string; readonly threadId: string; readonly agent: string }): ExternalAgentFailure {
    return new ExternalAgentFailure({
      message: `the receipt this turn committed for run ${input.runId} cannot be read, so nothing is known about the CLI it ran`,
      hint: freshTurnHint(input),
    })
  }
}
