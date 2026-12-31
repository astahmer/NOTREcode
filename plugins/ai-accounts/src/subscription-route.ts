import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type ModelRecommendation, modelsRecommend } from '@notrecode/models/contracts'
import { Clock, Effect, Option, Schema } from 'effect'
import type { AccountKind, AccountView, AuthState } from './contracts.ts'
import { drivers } from './drivers.ts'
import { AccountNames } from './account-names.ts'
import { MistralCredit } from './mistral-credit.ts'
import { QuotaLanes } from './quota-lanes.ts'

/** The agents as people name their CLIs. */
export const agentNames: ReadonlyMap<string, string> = new Map([
  ['claude-code', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['copilot', 'GitHub Copilot'],
  ['vibe', 'Mistral Vibe'],
  ['antigravity', 'Antigravity'],
  ['commandcode', 'Command Code'],
])

/** The middle of an answering sentence (`codex-default (codex) answers via the Codex CLI`): what names its agent. */
export const answersVia = (agent: string) => ` (${agent}) answers via the `

const decodeModelAvailability = Schema.decodeUnknownOption(Schema.Array(Schema.Struct({ provider: Schema.String, available: Schema.Boolean })))

/** The agent is loaded when `agents.get` answers for it (agent-runtimes registers `codex` and `claude-code`). */
const isLoaded = (agent: string) => Effect.flatMap(Effect.service(Kernel), kernel => Effect.isSuccess(kernel.invokeEncoded('agents.get', { id: agent })))

/**
 * A replayed script (`NOTRECODE_SCRIPTED_MODEL`) answers every call itself: offering a signed-in subscription instead sent
 * a scripted demo, a recording or a test to the real CLI, which spent a real turn and ignored the script. When a
 * non-offline provider beyond the scripted one can answer, the choice is the person's again.
 */
const scriptedOnly = Effect.flatMap(Effect.service(Kernel), kernel =>
  Effect.map(Effect.option(kernel.invokeEncoded('models.list', {})), read => {
    const models = Option.flatMap(read, decodeModelAvailability).pipe(Option.getOrElse(() => []))
    const providers = new Set(models.filter(model => model.available).map(model => model.provider))
    return providers.has('scripted') && ![...providers].some(provider => provider !== 'scripted' && provider !== 'offline')
  }),
)

/**
 * A kind whose driver has no status command cannot be asked whether it is signed in: `accounts.status` answers `unknown`
 * for it every time, which is "could not ask", never "signed out". Mistral Vibe is such a kind (the Copilot driver has no
 * status command either, and answers from its recorded login outcome), and counting only `authenticated` dropped the one
 * account a first-run Linux machine had while the CLI cannot know the truth without asking interactively.
 */
const answersNoStatus = (kind: AccountKind) => kind !== 'api' && drivers[kind].status === null

/** The accounts a person lets threads use: enabled, and no Vibe login while a Mistral account's Vibe lane is off. */
const usableNow = (views: ReadonlyArray<AccountView>) => {
  const vibeOff = MistralCredit.vibeRefusal(views.map(view => view.account)) !== null
  return views.filter(view => view.account.enabled && !(vibeOff && view.account.kind === 'vibe'))
}

/**
 * Dogfooding F7: `notre setup --yes` adopted the Codex and OpenCode logins and still picked `offline/default`, because a
 * subscription is not a model route: its turns run through the official CLI as an external agent. `models.recommend`
 * now names those agents (`agents`) while one is usable (an enabled account its CLI reports signed in, or cannot be asked
 * about at all, its runtime loaded), and says why in `reason`: a thread runs on it once a person picks it (nothing makes an
 * agent the default any more, plans/09-decisions.md). A signed-in subscription whose runtime is not loaded is named in `runtimesMissing`, so
 * setup can turn the runtimes on first. A login never checked (just adopted) is checked once through its CLI's own status
 * command, unless that kind has no status command to run.
 */
export const subscriptionRoute = <ListFailure extends { readonly _tag: string }, StatusFailure extends { readonly _tag: string }>(options: {
  readonly agents: Readonly<Record<string, Exclude<AccountKind, 'api'>>>
  /** The account list's failure: read best effort, so a failure answers `[]` and the recommendation says nothing about it. */
  readonly list: Effect.Effect<ReadonlyArray<AccountView>, ListFailure>
  /** One account's status probe: a failure is "could not ask", never "signed out". */
  readonly status: (account: string) => Effect.Effect<{ readonly state: AuthState }, StatusFailure, Kernel>
}) =>
  whenLoaded(
    contribute(modelsRecommend).finalize({
      name: 'subscriptions',
      map: (recommendation): Effect.Effect<ModelRecommendation, never, Kernel> =>
        Effect.gen(function* () {
          const kinds = new Set<AccountKind>(Object.values(options.agents))
          const enabled = usableNow(yield* Effect.orElseSucceed(options.list, () => [])).filter(view => kinds.has(view.account.kind))
          /** `unknown` is "could not ask" for a kind with no status command, and a timeout or a crash for one with it. */
          const countsAsSignedIn = (kind: AccountKind, state: AuthState) => state === 'authenticated' || (state === 'unknown' && answersNoStatus(kind))
          const signedIn = yield* Effect.filter(enabled, view => {
            const kind = view.account.kind
            return view.auth !== null
              ? Effect.succeed(countsAsSignedIn(kind, view.auth.state))
              : answersNoStatus(kind)
                ? // Never probe a kind that has nothing to answer with: the call could only return `unknown`.
                  Effect.succeed(true)
                : Effect.map(Effect.option(options.status(view.account.id)), checked => Option.isSome(checked) && countsAsSignedIn(kind, checked.value.state))
          })
          // A scripted replay is the whole point of the run: a subscription would answer instead of it.
          if (yield* scriptedOnly) return { ...recommendation, agents: [], runtimesMissing: [], answering: [] }
          const candidates = Object.entries(options.agents).flatMap(([agent, kind]) => {
            const account = signedIn.find(view => view.account.kind === kind)
            return account === undefined ? [] : [{ agent, kind, priority: account.account.priority }]
          })
          const loaded = yield* Effect.filter(candidates, candidate => isLoaded(candidate.agent))

          const runtimesMissing = candidates.filter(candidate => !loaded.includes(candidate)).map(candidate => candidate.agent)
          const ordered = loaded.toSorted((left, right) => left.priority - right.priority)
          /**
           * One sentence per loaded subscription, in the words a status screen, doctor or `notre models list` prints:
           * `codex-default (codex) answers via the Codex CLI`. It is built here, where the account and the agent are
           * known, so no rendering has to guess who answers once `recommended` (a model id) is `null`.
           */
          const answering = ordered.flatMap(candidate => {
            const [account] = signedIn.filter(view => view.account.kind === candidate.kind)
            if (account === undefined) return []
            const cli = agentNames.get(candidate.agent) ?? candidate.agent
            return [`${account.account.id}${answersVia(candidate.agent)}${cli} CLI`]
          })
          // Every loaded subscription is a start: an account imported after Codex was picked must still be offered (owner
          // round 37), and the agent runs it on its CLI's own model.
          const starts = [
            ...ordered.map(candidate => ({
              id: candidate.agent,
              name: agentNames.get(candidate.agent) ?? candidate.agent,
              pitch: `${signedIn
                .filter(view => view.account.kind === candidate.kind)
                .map(view => AccountNames.readable(view.account))
                .join(', ')} · its CLI's own model, no cost per call`,
            })),
            ...(recommendation.starts ?? []),
          ]
          const first = ordered[0]
          const missing = candidates.find(candidate => !loaded.includes(candidate))
          const why =
            first !== undefined
              ? `your ${first.kind} subscription runs turns through its official CLI as agent ${first.agent}, at no cost per call: \`notre chat --agent ${first.agent}\` runs a thread on it`
              : missing !== undefined
                ? `your ${missing.kind} subscription is not a model: it runs turns through its official CLI as agent ${missing.agent} once \`notre plugins enable agent-runtimes\` loads it`
                : undefined
          if (why === undefined)
            return { ...recommendation, starts, usable: recommendation.usable || loaded.length > 0, agents: [], runtimesMissing: [], answering }
          return {
            ...recommendation,
            starts,
            usable: recommendation.usable || loaded.length > 0,
            agents: ordered.map(candidate => candidate.agent),
            runtimesMissing,
            answering,
            reason: recommendation.fallback ? `${recommendation.reason}; or ${why}` : `${recommendation.reason}; ${why}`,
          }
        }),
    }),
  )

/**
 * The next step when one agent's own logins are spent or signed out but another adopted login is healthy: a turn on that
 * agent, picked for one turn or in the composer for the thread. QA 2026-12-09 (finding 4): the first turn after setup
 * died on the spent Claude plan while Codex was signed in and answering, and the error named only sign-in, enable, wait
 * and add-account — never the route that already worked on that machine. Returns `null` when no other route is both
 * signed in and served by a loaded runtime, so nothing is offered that could not answer.
 */
export const healthyAlternative = Effect.fn('accounts healthy alternative')(function* (options: {
  readonly agents: Readonly<Record<string, Exclude<AccountKind, 'api'>>>
  /** Every account the store holds, local ones included: the same list `accounts.list` reads. */
  readonly list: Effect.Effect<ReadonlyArray<AccountView>, unknown>
  /** The kind whose accounts refused the turn: a route of that same kind is not an alternative. */
  readonly refused: Exclude<AccountKind, 'api'>
}) {
  const views = yield* Effect.orElseSucceed(options.list, () => [])
  const now = yield* Clock.currentTimeMillis
  // A route is the kind its CLI runs as: an account spent for another lane (Mistral's API credit beside its Vibe
  // allowance) still answers here.
  const enabled = usableNow(views).filter(
    view => QuotaLanes.blockFor({ quota: view.quota, now, route: QuotaLanes.routeOf({ kind: view.account.kind, provider: view.account.provider }) }) === null,
  )
  const candidates = Object.entries(options.agents).filter(
    ([, kind]) =>
      kind !== options.refused &&
      enabled.some(
        view =>
          view.account.kind === kind && view.auth !== null && (view.auth.state === 'authenticated' || (view.auth.state === 'unknown' && answersNoStatus(kind))),
      ),
  )
  for (const [agent] of candidates) {
    // Only a runtime that is loaded can run the turn: naming an agent `notre chat --agent` refuses is a dead end.
    if (!(yield* isLoaded(agent))) continue
    // The sentence the next step prints, verbatim: the brief's words, so the QA case and the test agree.
    return `${agentNames.get(agent) ?? agent} is signed in: \`notre chat --agent ${agent} …\`, or pick it in the composer's model picker.`
  }

  return null
})
