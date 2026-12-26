import { agentContext } from '@notrecode/agent-loop/context'
import { AgentLoopFailure, agentEvents, agentInterrupt, agentRun, agentSteer, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { agentMode, agentPlanApprove } from '@notrecode/agent-loop/modes'
import {
  type QuestionBoard,
  QuestionRefused,
  type QuestionRow,
  questionsAnswer,
  questionsAnswerMany,
  questionsBatch,
  questionsBoard,
  questionsGet,
  questionsList,
  questionsPending,
  QuestionStorageFailure,
  questionsWatch,
} from '@notrecode/agent-loop/questions'
import { hostWhere } from '@notrecode/host-open/contracts'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, StreamStopped } from '@notrecode/kernel/errors'
import { callerIsPerson, callerRootedAtOwner } from '@notrecode/kernel/invocation'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { MembersFailure, threadsAccess } from '@notrecode/members/contracts'
import type { WebServer } from '@notrecode/runtime-contracts/servers'
import { usageThreadRoutes } from '@notrecode/usage/contracts'
import { presenceList, PresenceStorageFailure } from '@notrecode/presence/contracts'
import { UsageStoreError } from '@notrecode/runtime-contracts/usage'
import { ApprovalModeNotSaved, approvalsGetMode, approvalsSetMode, FsFailure } from '@notrecode/tools-core/contracts'
import { JournalError, runsApprove, runsGet, runsList, runsReject, runsWatch } from '@notrecode/runs/contracts'
import { type Message, type MessagesEvent, messagesList, messagesSend, messagesWatch, threadsGet, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { encodedOperation } from '@notrecode/transport/client'
import { Duration, Effect, Exit, Option, Record, Schedule, Schema, Stream } from 'effect'
import { webServerTurns } from './contracts.ts'
import type { ServerLinks } from './server-links.ts'
import { ServerThreadIds } from './server-thread-ids.ts'

/** Fields that name a thread or a run of the server that answered; payload fields pass through as that server wrote them. */
const idKeys: ReadonlySet<string> = new Set(['thread', 'threadId', 'parent', 'runId', 'parentRunId'])
/** What a question names besides: itself, the call's first question, and the threads that show it. */
const questionKeys: ReadonlySet<string> = new Set([...idKeys, 'id', 'questionId', 'relayThreadId', 'threads', 'matches'])
/** The approval mode's `id` is the thread it is set on. */
const modeKeys: ReadonlySet<string> = new Set([...idKeys, 'id'])
const opaqueKeys = new Set(['input', 'output', 'pin'])

type Json = Schema.Json

const isJsonArray = (json: Json): json is Schema.JsonArray => Array.isArray(json)

const walk = (json: Json, field: (key: string, value: Json) => Json): Json => {
  if (isJsonArray(json)) return json.map(each => walk(each, field))
  if (json === null || typeof json !== 'object') return json
  return Record.map(json, (value, key) => (opaqueKeys.has(key) ? value : field(key, value)))
}

/** Rewrites each id a field of `keys` holds, alone or in a list. */
const renamed = (keys: ReadonlySet<string>, rename: (id: string) => string, json: Json): Json =>
  walk(json, (key, value) => {
    if (!keys.has(key)) return renamed(keys, rename, value)
    if (typeof value === 'string') return rename(value)
    if (isJsonArray(value)) return value.map(each => (typeof each === 'string' ? rename(each) : renamed(keys, rename, each)))
    return renamed(keys, rename, value)
  })

/** An input in the server's own terms: each `server:<name>/<id>` of that server becomes its plain id. */
const strip = (server: string, json: Json, keys: ReadonlySet<string> = idKeys): Json =>
  renamed(
    keys,
    id => {
      const parsed = ServerThreadIds.parse(id)
      return parsed?.server === server ? parsed.id : id
    },
    json,
  )

/** An answer in this server's terms: every id the server named becomes `server:<name>/<id>`. */
const qualify = (server: string, json: Json, keys: ReadonlySet<string> = idKeys): Json =>
  renamed(keys, id => (id.startsWith('server:') || id.startsWith('notre://') ? id : ServerThreadIds.of(server, id)), json)

const isJson = Schema.is(Schema.Json)
const isDenied = Schema.is(OperationDenied)

/**
 * A refusal the paired server answered, in words that name it: its transport's "not exposed" means that machine does not
 * serve the operation (an older notrecode, a plugin off there), never this server.
 */
const deniedThere = (server: WebServer, denied: OperationDenied) =>
  denied.by === 'transport'
    ? new OperationDenied({
        operationId: denied.operationId,
        reason: `${server.name} does not serve ${denied.operationId}`,
        by: server.name,
        hint: `Update NOTREcode on ${server.name}, or turn on the plugin there that serves ${denied.operationId}.`,
      })
    : new OperationDenied({ operationId: denied.operationId, reason: `${denied.reason} (on ${server.name})`, by: server.name, hint: denied.hint })
const asJson = <E>(value: unknown, failure: () => E): Effect.Effect<Json, E> => (isJson(value) ? Effect.succeed(value) : Effect.fail(failure()))

interface Contract<I, O, E> {
  readonly id: string
  readonly input: Schema.Codec<I, unknown>
  readonly output: Schema.Codec<O, unknown>
  readonly error?: Schema.Codec<E, unknown> | undefined
}

/** What a failed forward becomes when the server's own typed error cannot be read: the operation's storage failure. */
type Fallback<E> = (failure: { readonly message: string; readonly hint: string }) => E

const unreachable = (server: WebServer) => ({
  message: `${server.name} did not answer`,
  hint: `Start \`notre serve\` on ${server.name}; the thread opens again once it answers.`,
})

const unreadable = (server: WebServer, operation: string) => ({
  message: `${server.name} answered ${operation} with something this server cannot read`,
  hint: `Both machines must run the same version: update notrecode on the older one, then retry.`,
})

export interface ServerThreadRouteOptions {
  readonly servers: ReadonlyArray<WebServer>
  readonly links: ServerLinks
  /** How long one read waits for the server, a redial included, before the view shows it did not answer. Default 15 s. */
  readonly readTimeout?: Duration.Input | undefined
  /** How often an open thread whose machine is off asks for it again. Default 2 s. */
  readonly redial?: Duration.Input | undefined
}

/** Messages a fleet thread's last screen keeps while its machine is off. */
const lastScreenSize = 200

/**
 * Opening a paired server's thread here (plugins/paired-servers/README.md): each read the thread view makes
 * names a `server:<name>/<id>` thread or run, and goes to that server over its link with the owner's token, its answer
 * read back in this server's ids. What an agent changes there goes under the agent's name (`ServerLinks.acting`).
 * Streams ride the link's reconnects and resume from their cursor. The person must be the owner: anyone else is refused
 * before a byte leaves.
 */
export const serverThreadRoutes = (options: ServerThreadRouteOptions): ReadonlyArray<Contribution> => {
  const readTimeout = Duration.fromInputUnsafe(options.readTimeout ?? '15 seconds')

  const serverOf = (id: string | undefined): WebServer | undefined => {
    const parsed = id === undefined ? undefined : ServerThreadIds.parse(id)
    return parsed === undefined ? undefined : options.servers.find(server => server.name === parsed.server)
  }

  const ownerOnly = (operation: string) =>
    Effect.flatMap(callerRootedAtOwner, owner =>
      owner
        ? Effect.void
        : Effect.fail(
            new OperationDenied({
              operationId: operation,
              reason: "a paired server's threads are the owner's",
              by: 'paired-servers',
              hint: 'Open it from the owner’s own session on this server.',
            }),
          ),
    )

  /** For what a person decides in that thread and no mark on the operation says so: refused here, before the call leaves. */
  const byPerson =
    <I, O, E>(operation: string, act: string, there: (server: WebServer, input: I) => Effect.Effect<O, E | InvokeError>) =>
    (server: WebServer, input: I): Effect.Effect<O, E | InvokeError> =>
      Effect.flatMap(callerIsPerson, person =>
        person
          ? there(server, input)
          : Effect.fail(
              new OperationDenied({
                operationId: operation,
                reason: `only a person may ${act} in a thread on ${server.name}`,
                by: 'paired-servers',
                hint: `Ask the user to ${act} from that thread's page.`,
              }),
            ),
      )

  /** `write`: the call may have run when the link drops mid-way, so it is never sent twice; the person sees and retries. */
  const forward =
    <I, O, E>(contract: Contract<I, O, E>, fallback: Fallback<E>, kind: 'read' | 'write' = 'read', keys: ReadonlySet<string> = idKeys) =>
    (server: WebServer, input: I): Effect.Effect<O, E | InvokeError> =>
      Effect.gen(function* () {
        yield* ownerOnly(contract.id)
        const encoded = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(contract.input))(input).pipe(
          Effect.mapError(() => fallback(unreadable(server, contract.id))),
        )
        const client = yield* (kind === 'write' ? options.links.acting(server) : options.links.client(server)).pipe(
          Effect.mapError(failure => fallback({ message: failure.message, hint: failure.hint })),
        )
        const call = client
          .invokeById(contract.id, strip(server.name, yield* asJson(encoded, () => fallback(unreadable(server, contract.id))), keys), {
            readOnly: kind === 'read',
          })
          .pipe(
            Effect.catch(error =>
              Effect.gen(function* () {
                if (error._tag === 'OperationFailed' && contract.error !== undefined) {
                  const typed = yield* Effect.option(
                    Schema.decodeUnknownEffect(Schema.toCodecJson(contract.error))(isJson(error.error) ? qualify(server.name, error.error, keys) : error.error),
                  )
                  if (Option.isSome(typed)) return yield* Effect.fail(typed.value)
                }
                if (error._tag === 'OperationDenied') return yield* Effect.fail(deniedThere(server, error))
                return yield* Effect.fail(fallback(error._tag === 'OperationFailed' ? unreadable(server, contract.id) : unreachable(server)))
              }),
            ),
          )
        // A write is never cut: it may be running there, and the person must see its answer, not a guess.
        const answer =
          kind === 'write'
            ? yield* call
            : yield* call.pipe(Effect.timeoutOrElse({ duration: readTimeout, orElse: () => Effect.fail(fallback(unreachable(server))) }))
        return yield* Schema.decodeUnknownEffect(Schema.toCodecJson(contract.output))(qualify(server.name, answer, keys)).pipe(
          Effect.mapError(() => fallback(unreadable(server, contract.id))),
        )
      }).pipe(
        Effect.scoped,
        Effect.withSpan(kind === 'read' ? 'server thread read' : 'server thread act', { attributes: { server: server.name, operation: contract.id } }),
      )

  const watch =
    <I, O, E>(contract: Contract<I, O, E>, fallback: Fallback<E>, keys: ReadonlySet<string> = idKeys) =>
    (server: WebServer, input: I): Stream.Stream<O, E | InvokeError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* ownerOnly(contract.id)
          const encoded = yield* Schema.encodeUnknownEffect(Schema.toCodecJson(contract.input))(input).pipe(
            Effect.mapError(() => fallback(unreadable(server, contract.id))),
          )
          const client = yield* options.links.client(server).pipe(Effect.mapError(failure => fallback({ message: failure.message, hint: failure.hint })))
          const forwarded = strip(server.name, yield* asJson(encoded, () => fallback(unreadable(server, contract.id))), keys)

          return client.stream(encodedOperation(contract.id, 'subscription'), forwarded).pipe(
            Stream.mapError(error => (isDenied(error) ? deniedThere(server, error) : fallback(unreachable(server)))),
            Stream.mapEffect(answer =>
              Schema.decodeUnknownEffect(Schema.toCodecJson(contract.output))(qualify(server.name, answer, keys)).pipe(
                Effect.mapError(() => fallback(unreadable(server, contract.id))),
              ),
            ),
          )
        }),
      )

  const threadFailure: Fallback<ThreadsStorageFailure> = failure => new ThreadsStorageFailure(failure)
  const runFailure =
    (operation: string): Fallback<JournalError> =>
    failure =>
      new JournalError({ operation, message: failure.message, hint: failure.hint })

  const getThere = forward(threadsGet, threadFailure)
  const listThere = forward(messagesList, threadFailure)
  const watchLive = watch(messagesWatch, threadFailure)

  /**
   * What each fleet thread last showed: a page opened while its machine is off still draws it (the last screen), and
   * the watch resumes from its cursor once the machine answers. Memory only: the thread is that machine's to keep.
   */
  const lastScreen = new Map<string, { readonly messages: ReadonlyArray<Message>; readonly cursor: number }>()
  // A snapshot after a cursor (a resumed watch) holds only what followed it: merge by seq, never replace.
  const remember = (thread: string, event: MessagesEvent) => {
    const fresh = event._tag === 'Snapshot' ? event.messages : [event.message]
    const bySeq = new Map((lastScreen.get(thread)?.messages ?? []).map(message => [message.seq, message]))
    for (const message of fresh) bySeq.set(message.seq, message)
    const messages = [...bySeq.values()].sort((left, right) => left.seq - right.seq).slice(-lastScreenSize)
    lastScreen.set(thread, { messages, cursor: Math.max(event.cursor, lastScreen.get(thread)?.cursor ?? 0) })
  }
  /** Answers once the link is welcomed: an offline link is dialed again, a redialing one waited on. */
  const online = (server: WebServer) =>
    Effect.gen(function* () {
      yield* Effect.ignore(options.links.client(server))
      const link = yield* options.links.status(server)
      if (link.status !== 'online') return yield* Effect.fail('not yet')
    })
  const reachable = (server: WebServer) => online(server).pipe(Effect.retry({ schedule: Schedule.spaced(options.redial ?? '2 seconds') }), Effect.ignore)

  const watchThere = (server: WebServer, input: typeof messagesWatch.input.Type) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // The cached screen is the owner's like the thread: refused before anything is shown.
        yield* ownerOnly(messagesWatch.id)
        const live = (from: typeof messagesWatch.input.Type) =>
          watchLive(server, from).pipe(Stream.tap(event => Effect.sync(() => remember(input.thread, event))))
        const known = lastScreen.get(input.thread)
        if (known === undefined || Exit.isSuccess(yield* Effect.exit(online(server)))) return live(input)

        const shown = input.tail === undefined ? known.messages : known.messages.slice(-input.tail)
        const snapshot: MessagesEvent = { _tag: 'Snapshot', thread: input.thread, messages: [...shown], cursor: known.cursor }
        // The last screen now; the rest once the machine answers, from where that screen ended.
        return Stream.concat(Stream.make(snapshot), Stream.unwrap(Effect.as(reachable(server), live({ thread: input.thread, cursor: known.cursor }))))
      }),
    )
  const runsListThere = forward(runsList, runFailure(runsList.id))
  const runsGetThere = forward(runsGet, runFailure(runsGet.id))
  const runsWatchThere = watch(runsWatch, runFailure(runsWatch.id))
  const eventsThere = watch(agentEvents, failure => new StreamStopped(failure))
  const accessThere = forward(threadsAccess, failure => new MembersFailure({ reason: 'storage', ...failure }))
  const agentFailure: Fallback<AgentLoopFailure> = failure => new AgentLoopFailure(failure)
  const sendThere = forward(messagesSend, threadFailure, 'write')
  const runThere = forward(agentRun, agentFailure, 'write')
  const steerThere = forward(agentSteer, agentFailure, 'write')
  const interruptThere = byPerson(agentInterrupt.id, 'stop a turn', forward(agentInterrupt, agentFailure, 'write'))
  const contextThere = forward(agentContext, agentFailure)
  const modeThere = forward(agentMode, agentFailure, 'write')
  const planThere = forward(agentPlanApprove, agentFailure, 'write')
  const approveThere = forward(runsApprove, runFailure(runsApprove.id), 'write')
  const routesRead = forward(usageThreadRoutes, failure => new UsageStoreError({ reason: failure.message, hint: failure.hint }))
  /**
   * The accounts that paid for the thread's turns are that machine's: each is named with the machine, so the header's
   * route chip says whose subscription a turn spent there (owner, 2026-12-11), never one of this machine's.
   */
  const routesThere = (server: WebServer, input: typeof usageThreadRoutes.input.Type) =>
    Effect.map(routesRead(server, input), answer => ({
      routes: answer.routes.map(route => ({
        account: route.account === null ? null : `${route.account} · ${server.name}`,
        provider: route.provider,
        model: route.model,
        effort: route.effort,
        firstAt: route.firstAt,
        lastAt: route.lastAt,
        calls: route.calls,
        turns: route.turns,
        turnRanges: route.turnRanges,
      })),
    }))
  const rejectThere = byPerson(runsReject.id, 'reject a run', forward(runsReject, runFailure(runsReject.id), 'write'))

  const questionFailure: Fallback<QuestionStorageFailure> = failure => new QuestionStorageFailure(failure)
  const questionThere = forward(questionsGet, questionFailure, 'read', questionKeys)
  const batchThere = forward(questionsBatch, questionFailure, 'read', questionKeys)
  const pendingThere = forward(questionsPending, questionFailure, 'read', questionKeys)
  const questionListThere = forward(questionsList, questionFailure, 'read', questionKeys)
  const questionChangesThere = watch(questionsWatch, questionFailure, questionKeys)
  const boardRead = forward(questionsBoard, questionFailure)
  /** A row's id is `<kind>:<id there>`: the answer pressed on it finds its way back by the server's name in it. */
  const boardThere = (server: WebServer, input: typeof questionsBoard.input.Type) =>
    Effect.map(boardRead(server, input), (board): QuestionBoard => {
      const here = (row: QuestionRow): QuestionRow => ({ ...row, id: row.id.replace(/^(?:[aq]:)?/u, kind => `${kind}${ServerThreadIds.of(server.name, '')}`) })

      return {
        ...board,
        rows: board.rows.map(here),
        card: board.card.map(here),
        unanswered: board.unanswered.map(here),
        answered: board.answered.map(here),
      }
    })
  /** An answer's files are kept on this machine, and that server would store a link to nothing: said before it leaves. */
  const wordsOnly = (server: WebServer, answers: ReadonlyArray<typeof questionsAnswer.input.Type>) =>
    answers.some(answer => (answer.attachments ?? []).length > 0)
      ? Effect.fail(
          new QuestionRefused({
            message: `a file added here cannot be sent with an answer to ${server.name}`,
            hint: `Remove the file and answer in words, or answer from NOTREcode on ${server.name}.`,
          }),
        )
      : Effect.void
  const answerSent = forward(questionsAnswer, questionFailure, 'write', questionKeys)
  const answersSent = forward(questionsAnswerMany, questionFailure, 'write', questionKeys)
  const answerThere = byPerson(questionsAnswer.id, 'answer a question', (server, input: typeof questionsAnswer.input.Type) =>
    Effect.andThen(wordsOnly(server, [input]), answerSent(server, input)),
  )
  const answersThere = byPerson(questionsAnswerMany.id, 'answer questions', (server, input: typeof questionsAnswerMany.input.Type) =>
    Effect.andThen(wordsOnly(server, input.answers), answersSent(server, input)),
  )

  const approvalModeRead = forward(
    approvalsGetMode,
    failure => new OperationDenied({ operationId: approvalsGetMode.id, reason: failure.message, by: 'paired-servers', hint: failure.hint }),
  )
  /** The thread alone: a project here is a folder of this machine and means nothing there. */
  const approvalModeThere = (server: WebServer, input: typeof approvalsGetMode.input.Type) =>
    approvalModeRead(server, input.thread === undefined ? {} : { thread: input.thread })
  const setApprovalModeThere = forward(approvalsSetMode, failure => new ApprovalModeNotSaved(failure), 'write', modeKeys)
  /**
   * Who watches the thread is that server's to say (QR#11): its own viewers and runs in one read, where this server's
   * presence would read that thread and its runs over the link at every composer poll.
   */
  const presenceThere = forward(presenceList, failure => new PresenceStorageFailure(failure))
  /** One server's turn steps (QR#5), without the deltas: they move no list row and are most of a turn's traffic; a server that is off or drops is asked again, so its rows move once it answers. */
  const turnsThere = (server: WebServer) =>
    eventsThere(server, { detail: 'steps' }).pipe(
      Stream.filter(isAgentProgress),
      Stream.map(delivery => delivery.event),
      // A server that refuses (an older notrecode, no agent loop there) is not asked again every redial.
      Stream.catchTag('OperationDenied', () => Stream.empty),
      Stream.retry(Schedule.spaced(options.redial ?? '2 seconds')),
    )
  const whereRead = forward(hostWhere, failure => new FsFailure({ path: '.', message: failure.message, hint: failure.hint }))
  /** The machine and folder are that server's (QR#4); its editor opens on that machine's screen, never from here. */
  const whereThere = (server: WebServer, input: typeof hostWhere.input.Type) =>
    Effect.map(whereRead(server, input), where => ({ machine: where.machine ?? server.name, folder: where.folder, name: where.name, editor: null }))

  /** One operation routed by the field that names its thread or run: anything else goes on to this server's own. */
  const routeBy = <I, O, E>(
    operation: OperationDef<I, O, E, UnaryKind>,
    idOf: (input: I) => string | undefined,
    there: (server: WebServer, input: I) => Effect.Effect<O, E | InvokeError>,
  ) =>
    contribute(operation).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => {
        const server = serverOf(idOf(input))
        return server === undefined ? next(input) : there(server, input)
      },
    })

  return [
    contribute(webServerTurns).impl({
      name: 'server-threads',
      run: () =>
        Stream.unwrap(
          Effect.map(callerRootedAtOwner, owner => (owner ? Stream.mergeAll(options.servers.map(turnsThere), { concurrency: 'unbounded' }) : Stream.empty)),
        ),
    }),
    // Acting there spends that machine's accounts under the owner's session there (owner, 2026-12-11): its own rights
    // (`threads.access` answered there) decide, and a refusal keeps its words.
    routeBy(threadsAccess, input => input.thread, accessThere),
    routeBy(messagesSend, input => input.thread, sendThere),
    routeBy(agentRun, input => input.threadId, runThere),
    routeBy(agentSteer, input => input.runId, steerThere),
    routeBy(agentInterrupt, input => input.runId, interruptThere),
    routeBy(runsApprove, input => input.runId, approveThere),
    routeBy(runsReject, input => input.runId, rejectThere),
    routeBy(agentContext, input => input.threadId, contextThere),
    routeBy(agentMode, input => input.threadId, modeThere),
    routeBy(agentPlanApprove, input => input.threadId, planThere),
    routeBy(approvalsGetMode, input => input.thread, approvalModeThere),
    routeBy(approvalsSetMode, input => (input.level === 'thread' ? input.id : undefined), setApprovalModeThere),
    routeBy(questionsGet, input => input.id ?? input.threadId, questionThere),
    routeBy(questionsBatch, input => input.threadId, batchThere),
    routeBy(questionsPending, input => input.threadId, pendingThere),
    routeBy(questionsList, input => input.threadId, questionListThere),
    routeBy(questionsBoard, input => input.threadId, boardThere),
    routeBy(questionsAnswer, input => input.id, answerThere),
    // One form answers one thread's questions, so they share a server; one of another thread is refused there by its id.
    routeBy(questionsAnswerMany, input => input.answers[0]?.id, answersThere),
    contribute(questionsWatch).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => {
        const server = serverOf(input.threadId)
        return server === undefined ? next(input) : questionChangesThere(server, input)
      },
    }),
    routeBy(usageThreadRoutes, input => input.threadId, routesThere),
    routeBy(hostWhere, input => input.thread, whereThere),
    routeBy(presenceList, input => input.thread, presenceThere),
    contribute(threadsGet).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => {
        const server = serverOf(input.thread)
        if (server === undefined) return next(input)
        // The id is the one this server lists; the folder is that machine's, so nothing here opens it.
        return Effect.map(getThere(server, input), thread => ({ ...thread, id: input.thread, project: null }))
      },
    }),
    routeBy(messagesList, input => input.thread, listThere),
    contribute(messagesWatch).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => {
        const server = serverOf(input.thread)
        return server === undefined ? next(input) : watchThere(server, input)
      },
    }),
    routeBy(runsList, input => input.threadId, runsListThere),
    routeBy(runsGet, input => input.runId, runsGetThere),
    contribute(runsWatch).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => {
        const server = serverOf(input.runId)
        return server === undefined ? next(input) : runsWatchThere(server, input)
      },
    }),
    contribute(agentEvents).around({
      name: 'server-threads',
      band: 'outermost',
      wrap: next => input => {
        const server = serverOf(input.runId) ?? serverOf(input.threadId)
        if (server === undefined) return next(input)
        // agent.events carries no error a caller can act on: progress stops, and messages.watch still has the thread.
        // A server that serves no agent loop, or refuses, ends progress the same way: the thread itself still reads.
        return eventsThere(server, input).pipe(Stream.catch(() => Stream.empty))
      },
    }),
  ]
}
