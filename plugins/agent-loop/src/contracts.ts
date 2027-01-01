import { BusLagged } from '@notrecode/events-bus/contracts'
import { StreamStopped } from '@notrecode/kernel/errors'
import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { ModelId } from '@notrecode/models/contracts'
import { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { RouteMove, RoutePickedBy } from '@notrecode/runtime-contracts/route-pick'
import { TurnIsolation } from '@notrecode/runtime-contracts/turn-isolation'
import { RunFailureAction, RunState, StoppedBy } from '@notrecode/runs/follow-contracts'
import { MessageAttachmentFailed, MessagePart, ThreadArchived, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/follow-contracts'
import { Schema } from 'effect'

import { agentContextInject } from './context-injection-contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const PositiveCount = Schema.Int.check(Schema.isGreaterThan(0))

/** The run kind every native turn runs as (`runs.start { kind: 'agent.turn' }`). */
export const turnRunKind = 'agent.turn'

/**
 * `inherit`: the installation's approval guards decide (tools-core `approvals`). `ask`: on top of them, the loop asks
 * before every mutation the agent calls. A mode can only tighten the guards, never loosen them.
 */
export const AgentApprovalMode = Schema.Literals(['inherit', 'ask'])
export type AgentApprovalMode = typeof AgentApprovalMode.Type

/**
 * `build`: every allowed tool. `plan`: read-only: the model is offered queries only, any mutation it still calls is
 * refused with a hint, and it answers with a plan the person approves (`agent.plan.approve`) to switch back to `build`.
 */
export const AgentMode = Schema.Literals(['build', 'plan'])
export type AgentMode = typeof AgentMode.Type

const AgentTool = Schema.Struct({
  operationId: Schema.String,
  /** The name the model sees: the operation id with every character outside `[A-Za-z0-9_-]` replaced by `_`. */
  toolName: Schema.String,
  /** False when no loaded plugin defines the operation, or it streams. */
  available: Schema.Boolean,
})

/**
 * One model an external agent can be asked to run: the CLI's own exact id, so a picked pair is always a pair the CLI can
 * serve. `discovered` means the CLI listed it itself; `configured` means the installation listed it because the CLI has
 * no safe machine read, and nothing here calls it verified.
 */
export const AgentModelChoice = Schema.Struct({
  id: Schema.String,
  source: Schema.Literals(['discovered', 'configured']),
  /**
   * The account ids whose catalog lists this id, so a picker can show which login would run it. Never a profile path, a
   * credential or a token.
   */
  accounts: Schema.Array(Schema.String),
  /** False when no enabled account can serve it right now (every one disabled, signed out, or out of quota). */
  available: Schema.Boolean,
  /** The reasoning efforts it takes, least first; empty when it takes none, or nobody knows of one. */
  efforts: Schema.Array(ReasoningEffort),
  description: Schema.optionalKey(Schema.String),
  /**
   * Set on an alias (`opus`): the exact id it resolves to today (`claude-opus-5-5`). A picker shows the alias once with
   * this id beside it instead of listing the same model twice; the exact id stays a choice of its own, so a turn that
   * names it still runs.
   */
  resolves: Schema.optionalKey(Schema.String),
})
export type AgentModelChoice = typeof AgentModelChoice.Type

/** How far an agent's catalog read got, so a picker says `configured` instead of pretending discovery. */
export const AgentModelCatalog = Schema.Struct({
  state: Schema.Literals(['discovered', 'configured', 'unread', 'excluded', 'unavailable']),
  detail: Schema.String,
})
export type AgentModelCatalog = typeof AgentModelCatalog.Type

/**
 * An agent's identity colour: one of the six identity slots the theme paints (`agent-1` … `agent-6`), so a new theme
 * recolours the agent. Absent: the slot its id hashes to.
 */
export const AgentTone = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))

/**
 * One of an agent's fallback routes: a model, who pays (omitted: any usable account, best first; an id: that one; or
 * `{ ids, order: listed|best, rest: stop|any }`), on or off.
 */
export const AgentRoute = Schema.Struct({
  model: ModelId,
  account: Schema.optionalKey(AccountChoice),
  /** `false` keeps the route in the list but skips it. Default true. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** The agent CLI (`vibe`, `codex`…) that runs this route, for an agent on the native loop; absent: the native loop. */
  harness: Schema.optionalKey(Schema.NonEmptyString),
})
export type AgentRoute = typeof AgentRoute.Type

export const AgentInfo = Schema.Struct({
  id: Schema.String,
  /**
   * Identity, as the agent directory shows it. The native loop always answers them; an agent another agent CLI serves may
   * leave them out, and a reader then falls back to the id, its first letter, the id's hashed tone and on.
   */
  name: Schema.optionalKey(Schema.String),
  glyph: Schema.optionalKey(Schema.String),
  tone: Schema.optionalKey(Schema.NullOr(AgentTone)),
  /** `false`: the `@` menu and mentions leave it out; a turn that names it still runs. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** The standing brief appended to `systemPrompt` (which already includes it). */
  instructions: Schema.optionalKey(Schema.String),
  reasoningEffort: Schema.optionalKey(Schema.NullOr(ReasoningEffort)),
  /** The agent preset its threads run with when the thread chose none. */
  preset: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The agent CLI (`codex`, `claude-code`…) that runs its turns; null: the native loop. */
  harness: Schema.optionalKey(Schema.NullOr(Schema.String)),
  description: Schema.String,
  model: Schema.NullOr(Schema.String),
  /** Who pays for `model`: an account id, or `{ ids, order, rest }`; null: any usable account, best first. */
  account: Schema.optionalKey(Schema.NullOr(AccountChoice)),
  /** Where its turns move, in order, when `model` fails in a retryable way; `enabled: false` routes are skipped. */
  fallbacks: Schema.optionalKey(Schema.Array(AgentRoute)),
  systemPrompt: Schema.String,
  tools: Schema.Array(AgentTool),
  approvalMode: AgentApprovalMode,
  /** Model calls one turn may make before the loop stops; null: no cap, the loop runs until the model stops. */
  maxSteps: Schema.NullOr(PositiveCount),
  isDefault: Schema.Boolean,
  /** True for an agent a CLI runs (`agent-runtimes`): a native model id cannot run on it, and its ids cannot run natively. */
  external: Schema.optionalKey(Schema.Boolean),
  /**
   * `false`: this machine cannot run it (an external agent whose CLI is not installed), so the `@` menu and the Agents
   * panel leave it out. Absent: nothing says otherwise (a native agent, or a CLI whose reach nobody checked).
   */
  available: Schema.optionalKey(Schema.Boolean),
  /**
   * The exact model ids this agent offers, present only when the caller asked (`agents.list { includeModels: true }`):
   * reading them starts a CLI, so a plain agents list never does.
   */
  modelChoices: Schema.optionalKey(Schema.Array(AgentModelChoice)),
  /** The bound on the read behind `modelChoices`, and why it is short. */
  modelCatalog: Schema.optionalKey(AgentModelCatalog),
})
export type AgentInfo = typeof AgentInfo.Type

export class AgentNotFound extends Schema.TaggedError<AgentNotFound>()('AgentNotFound', {
  agent: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

export class AgentModelMissing extends Schema.TaggedError<AgentModelMissing>()('AgentModelMissing', { agent: Schema.String, hint: Schema.String }) {}

/**
 * Nothing names what a turn runs on: no model or agent in the call, none the thread picked, and no installation start
 * choice for a person's own start. The hint names how to pick one.
 */
export class TurnRouteMissing extends Schema.TaggedError<TurnRouteMissing>()('TurnRouteMissing', { thread: Schema.String, hint: Schema.String }) {}

/** Why a thread's remembered route can no longer run: its account was removed, or its provider no longer lists its model. */
export const RouteLoss = Schema.Literals(['account-removed', 'model-retired'])
export type RouteLoss = typeof RouteLoss.Type

/**
 * The route a thread remembers can no longer run, and no fallback chain covers it. Owner 2026-12-16 (Q-B): it is never
 * swapped for another; the turn is refused and the hint names the thread's model picker.
 */
export class TurnRouteLost extends Schema.TaggedError<TurnRouteLost>()('TurnRouteLost', {
  thread: Schema.String,
  model: Schema.String,
  account: Schema.NullOr(Schema.String),
  reason: RouteLoss,
  hint: Schema.String,
}) {}

export class NothingToRun extends Schema.TaggedError<NothingToRun>()('NothingToRun', { thread: Schema.String, hint: Schema.String }) {}

/** The way out of `NothingToRun` from agent.run: new input, or the last turn again. */
export const nothingToRunHint =
  'Post a message with messages.send (or agent.steer), then call agent.run; to run the last turn again (one that stopped or failed), call agent.run with retry: true.'

export class AgentRunNotFound extends Schema.TaggedError<AgentRunNotFound>()('AgentRunNotFound', { runId: Schema.String, hint: Schema.String }) {}

/**
 * A dependency (runs, threads, models) failed; `message` names it and `hint` says what to do. `refusal` marks the
 * refusals a turn that names no profile gets from its thread's saved agent (`'saved-agent'`), so a caller that posts
 * the turn's input itself (a trigger wake) can keep it in the thread.
 */
export class AgentLoopFailure extends Schema.TaggedError<AgentLoopFailure>()('AgentLoopFailure', {
  message: Schema.String,
  hint: Schema.String,
  /** Set when the turn was refused before starting because the thread's saved agent cannot take it (`'saved-agent'`). */
  refusal: Schema.optionalKey(Schema.Literal('saved-agent')),
  /** The one next step a failed run offers beside Retry: `agent.compactAndContinue` or `agent.startNewThread`. */
  action: Schema.optionalKey(RunFailureAction),
}) {}

export const ThreadErrors = [ThreadNotFound, ThreadArchived, ThreadsStorageFailure, MessageAttachmentFailed] as const

/**
 * The executor a turn must run as: the fleet worker whose CLI profile holds `account`, that account, and the model that
 * profile runs. A bound turn is served by an agent CLI alone — the native loop has no CLI profile and no worker —
 * and it never falls back to another account, another worker or the CLI's ambient login.
 */
const ExecutionBinding = Schema.Struct({
  workerId: Schema.NonEmptyString,
  account: Schema.NonEmptyString,
  model: Schema.optionalKey(Schema.NonEmptyString),
})

export const ThreadModelRoute = Schema.Struct({
  model: ModelId.annotate({ description: 'The model id the goal, trigger or plan runs, as `notre models list` prints it.' }),
  account: Schema.NullOr(Schema.NonEmptyString).annotate({ description: 'The account id to run as; `null` lets routing pick.' }),
  effort: Schema.NullOr(ReasoningEffort).annotate({
    description: "Reasoning effort; `null` leaves it to the thread's or the saved agent's own, else the model default.",
  }),
  pickedBy: Schema.optionalKey(RoutePickedBy).annotate({
    description:
      '`person`: a person picked the account, so every later turn runs on it or waits for it. Absent: the account holds for the turn it was named for, then the thread follows account routing.',
  }),
})
export type ThreadModelRoute = typeof ThreadModelRoute.Type

export const agentRun = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  asksAs: { does: 'starts a turn in a thread of another installation', elsewhere: 'threadId' },
  exposure: ['ui', 'guest'],
  description:
    "Runs the agent on a thread's pending messages as a durable run and returns its id; follow it with agent.events or runs.watch. An active turn returns its own run and takes new messages at its next model call. `wait: true` returns once the run completes or parks. Spends model tokens: runs only when the person asked.",
  input: Schema.Struct({
    threadId: Schema.String,
    model: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'provider/model (`claude-code/haiku`), or a bare id (`haiku`) that one CLI lists; an id several CLIs list is refused with the full ids to pick from.',
    }),
    agent: Schema.optionalKey(Schema.String),
    profile: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'The agent profile (role, `agents.list`) whose brief an external CLI turn adds to its system prompt, when `agent` names that CLI. agent.run sets it for a role on a CLI route.',
    }),
    route: Schema.optionalKey(ThreadModelRoute).annotate({
      description: 'Run this model on this exact account with this effort. Null effort lets the provider decide; null account leaves routing automatic.',
    }),
    movedFrom: Schema.optionalKey(RouteMove).annotate({
      description: "Set by agent.run: the agent's own model, and why this CLI runs it.",
    }),
    /**
     * The account and worker this turn must run as. Only an agent CLI serves a binding, and it leases exactly
     * that account on exactly that worker or refuses before the CLI starts.
     */
    execution: Schema.optionalKey(ExecutionBinding).annotate({
      description:
        'Run the turn as one account on the fleet worker that holds it (`{ workerId, account, model }`). External CLIs only: the native loop, another account or worker and the CLI’s own sign-in are refused.',
    }),
    isolation: Schema.optionalKey(TurnIsolation).annotate({
      description:
        'Run this turn without the skills, instructions and settings of its account profile and thread: `workspace` works in its own folder alone, `no-tools` only answers. A CLI that cannot do it refuses. Ignored when the call joins an active turn.',
    }),
    wait: Schema.optionalKey(Schema.Boolean),
    /** The id a new turn gets, so a caller can watch it before it starts (delegation's wake trigger); ignored when the call joins an active turn. */
    runId: Schema.optionalKey(Schema.NonEmptyString),
    /**
     * Journal this turn's run as a child of the named run (a fan-out coordinator): `runs.children` lists it with its own
     * thread, and cancelling the parent cancels it. The parent never waits on it. Ignored when the call joins an active
     * turn, like `runId`.
     */
    parentRunId: Schema.optionalKey(Schema.NonEmptyString),
    /**
     * The reasoning effort this run's turns ask the provider for: it wins over the thread, project and installation
     * `agent-loop.reasoningEffort` for those turns and is never stored as a setting, so the next run reads the stored one
     * again. Ignored when the call joins an active turn (like `runId`): that turn already resolved its own effort.
     */
    reasoningEffort: Schema.optionalKey(ReasoningEffort),
    /** A Boolean with its own flag, not `true`-only: a generated command read that as the confirm `--yes` sets (M72, D171). */
    freshSession: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'An external CLI starts a new session for this turn; the next run resumes it. The native loop, and a call that joins an active turn, ignore it.',
    }),
    retry: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Run the last turn again (it stopped or failed: a spend limit, a crash) when nothing is pending; an external CLI resumes its session with the latest input. A thread with no input is refused.',
    }),
    message: Schema.optionalKey(
      Schema.Struct({
        parts: Schema.Array(MessagePart),
        /** Default true; false leaves the message unposted when the call joins a running turn instead of starting one. */
        postWhenJoined: Schema.optionalKey(Schema.Literal(false)).annotate({
          description: 'Set to false to leave this message unposted when the call joins a running turn instead of starting one.',
        }),
      }),
    ).annotate({
      description:
        'A message posted as the caller once the turn starts or joins the active one: a refused run posts nothing. `postWhenJoined: false` waits for its own turn.',
    }),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({
    runId: Schema.String,
    started: Schema.Boolean,
    state: RunState,
    messageId: Schema.optionalKey(Schema.String),
    /**
     * The bus offset `agent.events` published this turn's events after: a watcher subscribes with it as `after` once the
     * run exists, so a subscription that attaches later still receives the turn's deltas (the durable bus replays them).
     * A caller that watches before starting the run keeps watching live, as before.
     */
    eventsFrom: Schema.optionalKey(Schema.Int),
  }),
  error: Schema.Union([AgentNotFound, AgentModelMissing, TurnRouteMissing, TurnRouteLost, NothingToRun, AgentLoopFailure, ...ThreadErrors]),
  // Agent CLIs (Claude Code, Codex) contribute impls matched on their agent ids; the native loop serves the rest.
  matchKey: input => input.agent ?? 'default',
  idempotencyKey: input => input.idempotencyKey,
})

/**
 * `next-step` (default): the message waits for the turn's next safe point and rides its next model call, after any tool
 * result in flight. `now`: the model call in flight is cut (its partial text kept), a running interruptible tool is
 * cancelled, tool calls not started yet are skipped, and the next step starts at once with the message.
 */
export const SteerMode = Schema.Literals(['next-step', 'now'])
export type SteerMode = typeof SteerMode.Type

/** Where a steering message is: posted and waiting (`queued`), in a model call's prompt (`delivered`), answered (`applied`). */
const SteerState = Schema.Literals(['queued', 'delivered', 'applied'])
type SteerState = typeof SteerState.Type

export const agentSteer = defineOperation({
  id: 'agent.steer',
  kind: 'mutation',
  asksAs: { does: 'sends a message to a turn of another installation', elsewhere: 'runId' },
  exposure: ['ui', 'guest'],
  description:
    'Posts a message from the person to the thread of a turn. `mode: "next-step"` (default): a running turn reads it at its next model call; `mode: "now"` stops the model call (and a tool that can be stopped) and starts the next step with it. If the turn ended, a new one starts with the same agent and model (`delivered: "new-run"`). An agent CLI that cannot read mid-turn queues it for the next turn (`delivered: "queued"`, `queuedId`; see agent.queue.list). agent.events reports its delivery. Runs only when the person asked. `attachments` (pictures, files, annotations, as in agent.queue.add) go with the text.',
  input: Schema.Struct({
    runId: Schema.String,
    text: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(MessagePart)),
    annotations: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description:
          "Ids of the caller's own draft annotations this message carries as quotes, as the composer lists them. A draft not listed is never attached; an id that is not one of the caller's drafts is ignored.",
      }),
    ),
    mode: Schema.optionalKey(SteerMode),
    once: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)).annotate({
        description: 'Names what the message was made from (messages.send `once`), such as a queue row: the thread stores one message per value, for good.',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({
    runId: Schema.String,
    /** The posted message's seq; absent when the message was queued, not posted. */
    messageSeq: Schema.optionalKey(Count),
    /** The posted message; `SteerDelivery` events on agent.events name it. */
    messageId: Schema.optionalKey(Schema.String),
    /** The queue row (`agent.queue.list`) of a message stored for the next turn. */
    queuedId: Schema.optionalKey(Schema.String),
    /** Where a queued message goes: into this turn, by the server that drives it, or to a turn of its own afterwards. */
    queuedFor: Schema.optionalKey(Schema.Literals(['this-turn', 'next-turn'])),
    /** How the message is read: `next-step` for a `now` that nothing here can cut a step for. */
    mode: Schema.optionalKey(SteerMode),
    delivered: Schema.Literals(['next-step', 'new-run', 'queued']),
  }),
  error: Schema.Union([AgentRunNotFound, AgentNotFound, AgentModelMissing, TurnRouteMissing, TurnRouteLost, NothingToRun, AgentLoopFailure, ...ThreadErrors]),
  idempotencyKey: input => input.idempotencyKey,
})

/** The parts a steer posts: its text (unless empty) then its pictures, files and annotations in order. */
export const steerParts = (input: { readonly text: string; readonly attachments?: ReadonlyArray<MessagePart> | undefined }): ReadonlyArray<MessagePart> => [
  ...(input.text === '' ? [] : [{ _tag: 'Text' as const, text: input.text }]),
  ...(input.attachments ?? []),
]

/**
 * Takes a steering message the running turn already holds now (owner 2026-12-22: a steer said "queued for the next
 * step" for an hour beside a long command, and nothing could move it). An agent CLI that holds a live session moves the
 * command it is in to the background, or interrupts it when it cannot be moved, so the message it already waits with is the one it reads next: nothing is posted twice, and the
 * delivery still arrives on agent.events. `delivered: false` when that agent CLI holds no live session for the turn (its
 * turns read a message only when the turn ends): the message then goes when the command does, and stopping the turn is
 * the way to send it sooner. Only a press interrupts: a command may be doing real work, and on its own it is only moved.
 */
export const agentSteerDeliver = defineOperation({
  id: 'agent.steer.deliver',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Makes a running turn read a steering message it already holds now, not at the end of its command, which goes on in the background or is stopped when it cannot be moved. `messageId` is the one agent.steer answered with (`delivered: "next-step"`); it is never posted again, and its delivery still arrives on agent.events. `delivered: false` when the turn’s agent CLI holds no live session for it: the message goes when the command ends; agent.interrupt sends it sooner. Runs only when the person asked.',
  input: Schema.Struct({
    runId: Schema.String.annotate({ description: 'The running turn that holds the message (`agent.steer`’s `runId`).' }),
    messageId: Schema.String.annotate({ description: 'The posted steering message (`agent.steer`’s `messageId`) to deliver now.' }),
  }),
  output: Schema.Struct({
    /** Whether the agent CLI took the message now; false when it reads one only later, as `reason` says. */
    delivered: Schema.Boolean,
    /**
     * Why not: `step-end`, the loop reads it at its next step, once the step in flight ends; `turn-end`, its agent CLI reads a message only when the turn ends; `not-answering`, the agent CLI was asked
     * and has not answered yet, so the message goes as soon as it does.
     */
    reason: Schema.optionalKey(Schema.Literals(['step-end', 'turn-end', 'not-answering'])),
  }),
  error: Schema.Union([AgentRunNotFound, AgentLoopFailure]),
})

export const agentInterrupt = defineOperation({
  id: 'agent.interrupt',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Stops a turn: a model call, read or command is cut at once, any other started change finishes first, and the run ends `cancelled`. `force` ends a turn that never reaches a step boundary, and the background commands the thread started, which otherwise go on (agent.backgroundCommands lists them). `force` is a person’s to use, and an agent’s only in full access. Runs only when the person asked; agent.run starts a new turn.',
  input: Schema.Struct({
    runId: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    force: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Cancel the turn now even if it never reaches a step boundary (a hung turn), and end the background commands its thread started. A person’s to use: an agent may only in full access, a guest never.',
      }),
    ),
  }),
  output: Schema.Struct({ runId: Schema.String, state: RunState }),
  error: Schema.Union([AgentRunNotFound, AgentLoopFailure]),
})

const BackgroundCommand = Schema.Struct({
  name: Schema.String,
  /** False for a background task that is no command (a watch, a helper). */
  command: Schema.Boolean,
})

export const agentBackgroundCommands = defineOperation({
  id: 'agent.backgroundCommands',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What a Force stop of a running turn (agent.interrupt with `force`) ends besides the turn, by name: the commands its thread left running in the background, and those it leaves because no thread started them. Stop ends none of them. A name is short, without environment variables, and hides values that look like secrets. An agent reads those of its own thread. Read-only.',
  input: Schema.Struct({ runId: Schema.String.annotate({ description: 'The run of the turn, as `notre runs list` prints it.' }) }),
  output: Schema.Struct({
    ends: Schema.Array(BackgroundCommand),
    leaves: Schema.Array(BackgroundCommand),
    /** False when the process that runs the turn cannot name what it left running: `ends` is then incomplete, not empty. */
    known: Schema.Boolean,
    /** The same as a sentence, for the place Force stop is offered; `''` when it ends nothing but the turn. */
    text: Schema.String,
  }),
  error: Schema.Union([AgentRunNotFound, AgentLoopFailure]),
})

export const agentStopBackgroundCommand = defineOperation({
  id: 'agent.stopBackgroundCommand',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Stops one command an agent of a thread left running in the background, by the id delegation.threadBackgroundJobs lists it under. The turn and every other background command go on, no turn starts, and the agent learns of it with its next message. Runs only when the person or an agent asked: an agent stops only a command it started itself, in its own thread; a person any.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'The thread whose agent started the command.' }),
    id: Schema.String.annotate({ description: 'The id of the command in the thread’s list of background commands.' }),
  }),
  output: Schema.Struct({
    /** False when it had already ended. One that still runs, or may, is a failure instead. */
    stopped: Schema.Boolean,
    /** What happened, as a sentence. */
    text: Schema.String,
  }),
  error: Schema.Union([AgentRunNotFound, AgentLoopFailure]),
})

export const agentsList = defineOperation({
  id: 'agents.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The configured agents with model, system prompt, tools and permission mode. `includeModels: true` adds each agent CLI's recorded models (`modelChoices`); `readModels: true` starts each stale CLI profile once to read them, without tokens. `model` answers only the CLI agents that run that model id.",
  input: Schema.Struct({
    includeModels: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Also return each agent CLI's recorded model catalog in `modelChoices`; no CLI starts. Off by default.",
    }),
    readModels: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'With includeModels: start each stale CLI profile once to read its catalog (process time, no tokens). Off by default.',
    }),
    /** Which CLI runs a model id: a reader that asks only that gets one row, not every agent with every catalog. */
    model: Schema.optionalKey(Schema.String).annotate({
      description:
        "Only the agents a CLI runs that can run this model id: the one the id starts with (`codex/…`), else each whose recorded catalog lists it (OpenCode's `provider/model`). Empty for a model no CLI runs; no CLI starts.",
    }),
    /**
     * The thread a composer lists agents for (M54): a thread another installation hosts and shares with the caller to
     * write in also lists that installation's agents, by identity, so a message can be written to one of them. This
     * installation's own list ignores it.
     */
    thread: Schema.optionalKey(Schema.String).annotate({
      description:
        "The thread being written in: one another installation hosts and lets the caller write in also lists that installation's agents as `<handle>@<did>`, by who they are only. Ignored otherwise.",
    }),
    /**
     * Agents of other installations to list as well, by identity (M54): a chip in a message names `scout@<did>` long
     * after the composer listed it, so it reads that one agent back from its installation, through a thread that
     * installation shares with the caller. Handles of this installation's own agents are ignored.
     */
    agents: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description:
        "Identities (`<handle>@<did>`) of other installations' agents to list too, read from the installation that runs each one through a thread it shares with the caller; one nothing shares is left out.",
    }),
  }),
  output: Schema.Array(AgentInfo),
})

export const agentsGet = defineOperation({
  id: 'agents.get',
  kind: 'query',
  description: 'One configured agent; `tools[].available` says which allowed operations are loaded.',
  input: Schema.Struct({ id: Schema.String }),
  output: AgentInfo,
  error: AgentNotFound,
})

/** Who an agent is on screen, and nothing it runs with: what a reader of a thread may learn about the agent answering it. */
const AgentIdentity = Schema.Struct({ id: AgentInfo.fields.id, name: AgentInfo.fields.name, glyph: AgentInfo.fields.glyph, tone: AgentInfo.fields.tone })

export const agentsOfThread = defineOperation({
  id: 'agents.ofThread',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "The agent a thread's next turn runs when the caller names none (the thread's own agent, else the loop's own `default`), by id, name, glyph and tone only: a reader of the thread who may not list the agents (an invited guest) still names who it queues for. Read-only.",
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'The thread whose agent to name.' }) }),
  output: AgentIdentity,
  error: Schema.Union([...ThreadErrors]),
})

export const CompactResult = Schema.Struct({
  compacted: Schema.Boolean,
  /** Tool-call ids whose results are now replaced by a placeholder in the prompt. */
  pruned: Schema.Array(Schema.String),
  /** Seq of the last message the summary replaces, null when nothing was summarized. */
  summarizedThrough: Schema.NullOr(Count),
  tokensBefore: Count,
  tokensAfter: Count,
  /** Seq of the compaction marker message, null when nothing changed. */
  markerSeq: Schema.NullOr(Count),
  /** Why no summary could bring the prompt under the threshold, and what to change instead. */
  refusal: Schema.optionalKey(Schema.String),
})
export type CompactResult = typeof CompactResult.Type

/**
 * "Compact and continue" on a failed run: compacts the run's thread by force, then starts the run again (`runs.retry`).
 * Offered when the history is too long for the model and one automatic compaction did not bring it under (turn.ts).
 */
export const agentCompactAndContinue = defineOperation({
  id: 'agent.compactAndContinue',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Compacts the thread of a failed run by force (older turns become a summary), then retries the run. Spends model tokens. Runs only when the person asked.',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Struct({ runId: Schema.String, compacted: Schema.Boolean }),
  error: Schema.Union([AgentLoopFailure, AgentRunNotFound]),
})

/**
 * "Start a new thread" on a failed run whose fixed prompt alone is too long for the model: a new thread with the same
 * title and project, where the person sends the next message.
 */
export const agentStartNewThread = defineOperation({
  id: 'agent.startNewThread',
  kind: 'mutation',
  exposure: ['ui'],
  description: 'Starts a new thread with the same title and project as the thread of a failed run. Runs only when the person asked.',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Struct({ threadId: Schema.String }),
  error: Schema.Union([AgentLoopFailure, AgentRunNotFound]),
})

export const contextCompact = defineOperation({
  id: 'context.compact',
  kind: 'mutation',
  description:
    "Shrinks a thread's agent prompt: prunes large old tool results, then summarizes older turns; recent turns and stored messages stay as they are. Below the threshold it needs `force`. Spends model tokens: runs only when the person asked or a turn needs it.",
  input: Schema.Struct({
    threadId: Schema.String,
    agent: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(ModelId),
    force: Schema.optionalKey(Schema.Boolean),
    /** Makes a retried compaction return the marker an earlier attempt wrote instead of writing a second one. */
    idempotencyKey: Schema.optionalKey(Schema.String),
    measuredTokens: Schema.optionalKey(Schema.Int).annotate({
      description:
        "The prompt's token count as the caller measured it (the provider's reported input tokens plus the new tail), used over the character estimate.",
    }),
  }),
  output: CompactResult,
  error: Schema.Union([AgentNotFound, AgentModelMissing, AgentLoopFailure, ...ThreadErrors]),
})

const EventBase = { runId: Schema.String, threadId: Schema.String, step: Count }

/** Live progress of turns in this process. Durable state is in the thread and the run journal; these are the partial updates. */
export const AgentEvent = Schema.Union([
  Schema.TaggedStruct('StepStarted', EventBase),
  Schema.TaggedStruct('TextDelta', { ...EventBase, delta: Schema.String }),
  Schema.TaggedStruct('ReasoningDelta', { ...EventBase, delta: Schema.String }),
  /** A failed model attempt's streamed partial is dropped from live previews before the step is retried. */
  Schema.TaggedStruct('PartialDropped', EventBase),
  Schema.TaggedStruct('ToolCalled', { ...EventBase, callId: Schema.String, operationId: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolFinished', { ...EventBase, callId: Schema.String, isError: Schema.Boolean, interrupted: Schema.optionalKey(Schema.Boolean) }),
  Schema.TaggedStruct('ApprovalNeeded', { ...EventBase, callId: Schema.String, reason: Schema.String }),
  Schema.TaggedStruct('Compacted', { ...EventBase, pruned: Count, summarizedThrough: Schema.NullOr(Count) }),
  Schema.TaggedStruct('StepFinished', { ...EventBase, finishReason: Schema.String, messageSeq: Schema.NullOr(Count) }),
  Schema.TaggedStruct('TurnFinished', { ...EventBase, stopReason: Schema.Literals(['stop', 'max-steps', 'interrupted', 'rejected']) }),
  /** A steering message moved: `queued` when posted, `delivered` when a model call's prompt includes it, `applied` once that call answered. */
  Schema.TaggedStruct('SteerDelivery', { ...EventBase, messageId: Schema.String, messageSeq: Count, mode: SteerMode, state: SteerState }),
  /**
   * The turn was stopped: cancelled or paused by a person, an agent, its deadline, its parent run or a service (the budget
   * guard). Published once the thread holds the `agent.interrupt` notice that says the same.
   */
  Schema.TaggedStruct('Interrupted', {
    /** `step` is 0: a stop lands between steps or on a parked turn, not inside one. */
    ...EventBase,
    state: Schema.Literals(['cancelled', 'paused']),
    by: StoppedBy,
    reason: Schema.NullOr(Schema.String),
  }),
])
export type AgentEvent = typeof AgentEvent.Type

/**
 * One progress delivery and the durable cursor it came from: the offset of the event bus record that holds it. A client
 * that comes back passes the last cursor it saw as `after` and gets everything after it, once, from any process on the
 * home — the resume token of a turn it attached to.
 */
export const AgentDelivery = Schema.TaggedStruct('Delivery', { cursor: Count, event: AgentEvent })
export type AgentDelivery = typeof AgentDelivery.Type

/**
 * What `agent.events` sends: a `Delivery`, or `Lagged` when this watcher fell further behind than the bus retains.
 * The partial updates in the lagged range are gone; the completed steps are in the thread (`messages.watch`). With
 * `restarted` the cursor it resumed from belongs to a log that no longer exists: it reads the thread again.
 */
export const AgentEventsOutput = Schema.Union([AgentDelivery, BusLagged])
export type AgentEventsOutput = typeof AgentEventsOutput.Type

/** For watchers that only render progress: keeps the deliveries, drops `Lagged` (the thread has the completed steps). */
export const isAgentProgress = (output: AgentEventsOutput): output is AgentDelivery => output._tag !== 'Lagged'

export const agentEvents = defineOperation({
  id: 'agent.events',
  kind: 'subscription',
  exposure: ['ui', 'guest'],
  description:
    'Progress of agent turns (deltas, tool calls, permission requests, compaction) by run or thread. A delivery’s `cursor` as `after` resumes there. `Lagged`: the watcher fell behind; with `restarted`, read the thread again.',
  input: Schema.Struct({
    runId: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String),
    /** The `cursor` of the last delivery this client saw: everything after it is delivered first, then the turn live. */
    after: Schema.optionalKey(Count),
    detail: Schema.optionalKey(Schema.Literal('steps')).annotate({
      description: '`steps`: no text or reasoning deltas, and tool calls with a null input.',
    }),
  }),
  output: AgentEventsOutput,
  /** The transport ends a shared watcher with it only when the run it followed died: a slow one is resumed (`resume`). */
  error: StreamStopped,
  // Progress only, never the state a subscriber must reconstruct: one shared run per (thread, run) serves every
  // watcher, each of which sees the events from the moment it subscribed, as it did with a source of its own.
  fanout: true,
  // A watcher slower than a fast model (a page rendering every reasoning delta) falls behind the shared run: the
  // transport resumes it after the bus offset it last received instead of stopping it.
  resume: {
    cursor: output => String(output._tag === 'Delivery' ? output.cursor : output.resumeCursor),
    from: (input, cursor) => ({ ...input, after: Number(cursor) }),
  },
})

const ToolRef = Schema.Struct({ operationId: Schema.String, toolName: Schema.String })

export const AgentToolset = Schema.Struct({
  agent: Schema.String,
  /** `none`: no catalog; `eager`: the catalog is in every call; `deferred`: found through `tools_search`. */
  mode: Schema.Literals(['none', 'eager', 'deferred']),
  /** Tools in every model call: the agent's `tools` (plus `tools_search` when deferred, plus the catalog when eager). */
  alwaysLoaded: Schema.Array(ToolRef),
  /** Catalog tools a search in this thread found, offered in full from then on (deferred mode, with `threadId`). */
  loaded: Schema.Array(ToolRef),
  /** `operations` (the catalog's ids) only when the input asks with `catalog: true`. */
  catalog: Schema.Struct({ size: Count, estimatedTokens: Count, operations: Schema.optionalKey(Schema.Array(Schema.String)) }),
  /** What the next model call offers: tool count and estimated schema tokens. */
  offered: Schema.Struct({ tools: Count, estimatedTokens: Count }),
  /** Offered tools whose schema plus description exceeded the per-tool token budget (`deferThreshold.toolTokens`); their description was trimmed. */
  oversized: Schema.Array(Schema.String),
})
export type AgentToolset = typeof AgentToolset.Type

export const agentTools = defineOperation({
  id: 'agent.tools',
  kind: 'query',
  description:
    "An agent's resolved tool set: the always-loaded tools, the deferred catalog's size and token cost. With `threadId`: the agent of that thread's next turn (or `agent`) under its preset, and the catalog tools a search there loaded.",
  input: Schema.Struct({
    agent: Schema.optionalKey(Schema.String),
    threadId: Schema.optionalKey(Schema.String),
    /** Also list the catalog's operation ids (code mode lets a program call any of them). */
    catalog: Schema.optionalKey(Schema.Boolean),
  }),
  output: AgentToolset,
  error: Schema.Union([AgentNotFound, AgentLoopFailure, ...ThreadErrors]),
})

/** Where the route a thread's automation runs on came from: already the thread's, named by the call, or its creator's. */
const ThreadRouteSource = Schema.Literals(['thread', 'call', 'person', 'agent'])

export const agentThreadRoute = defineOperation({
  id: 'agent.threadRoute',
  kind: 'mutation',
  description:
    "Gives a thread the route a goal, a trigger or a plan runs on, before it is created: `route` when given, else the thread's own, else its creator's (a person's Use for new threads, the route of an agent's turn). An MCP client names one or uses the thread's. Saved as the thread's `agent-loop.modelRoute`; refused with TurnRouteMissing when nothing resolves. Runs only when a goal, a trigger or a plan is being created for the thread.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id the goal, trigger or plan belongs to.' }),
    route: Schema.optionalKey(ThreadModelRoute).annotate({ description: 'The route to record; omitted keeps the thread’s own or its creator’s.' }),
  }),
  output: Schema.Struct({
    source: ThreadRouteSource,
    /** Null when the thread runs its own agent, whose model the turn takes. */
    route: Schema.NullOr(ThreadModelRoute),
  }),
  error: Schema.Union([TurnRouteMissing, AgentLoopFailure]),
})

/**
 * Whether the thread's next turn would leave its spent API accounts for a CLI, decided as `agent.run` decides it. For whoever
 * holds a turn back until a limit resets (`plugins/delegation`): with another route open there is nothing to wait for.
 */
export const agentCliFallback = defineOperation({
  id: 'agent.cliFallback',
  kind: 'query',
  description: "The CLI and model a thread's next turn would run on while its API accounts have no room, else null. Read-only.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id.' }),
    agent: Schema.optionalKey(Schema.String).annotate({ description: 'Default: the thread’s own.' }),
  }),
  output: Schema.NullOr(Schema.Struct({ harness: Schema.String, model: Schema.String })),
  error: AgentLoopFailure,
})

/**
 * The operations of this module. `agent.context` (`./context`), `agent.prompt` (`prompt-contracts.ts`) and the plan-mode operations (`./modes`) live in their own
 * modules so a client that imports these contracts (the web entry) does not carry their schemas; the plugin registers all.
 */
export const operations = [
  agentRun,
  agentSteer,
  agentSteerDeliver,
  agentInterrupt,
  agentBackgroundCommands,
  agentStopBackgroundCommand,
  agentsList,
  agentsGet,
  agentsOfThread,
  agentTools,
  contextCompact,
  agentCompactAndContinue,
  agentStartNewThread,
  agentEvents,
  agentContextInject,
  agentThreadRoute,
  agentCliFallback,
] as const

export { liveGoalRounds } from './goal-rounds.ts'
