import type { EvalRoutes } from '@notrecode/evals/contracts'
import { Schema } from 'effect'
import type { Side, skillbenchDraft, skillbenchEstimate } from '../contracts.ts'

/**
 * The arena's New match form as data: who plays, where the agents and the judges run (each a subscription account and
 * its CLI's model, or a priced API model), and how many rounds. It turns into a skillbench plan, or says what is
 * missing; the estimate and the person's acceptance come after, never a silent fall back to a paid route. The lineup a
 * match was played with is kept in this browser and starts the next form, since every person has their own providers.
 */

const Via = Schema.Literals(['subscription', 'api'])

export const MatchRoute = Schema.Struct({
  via: Via,
  /** A subscription account of `evals.accounts`; empty on the API route. */
  account: Schema.String,
  /** The CLI's model on a subscription (empty: the CLI's own default), the API model otherwise. */
  model: Schema.String,
})
export type MatchRoute = typeof MatchRoute.Type

export const MatchForm = Schema.Struct({
  open: Schema.Boolean,
  /** A skill by name, an absolute folder path, or `none`. */
  a: Schema.String,
  b: Schema.String,
  /** Further players of a contest, each written like B: every skill plays the same tasks, then all are ranked. */
  more: Schema.Array(Schema.String),
  repeats: Schema.Int,
  /** Each agent plays both sides of every task: one, or several to see where the skill helps. */
  agents: Schema.Array(MatchRoute),
  judged: Schema.Boolean,
  /** One judge, or a council that picks each pair by majority; the first also grades rubrics. */
  judges: Schema.Array(MatchRoute),
  /** Agents on different accounts play at the same time; offered when the agents allow it (`lanes`). */
  parallel: Schema.Boolean,
  /** The hard budget of one API run, in dollars as typed. */
  capDollars: Schema.String,
  phase: Schema.Literals(['idle', 'estimating', 'drafting', 'running']),
  error: Schema.String,
  /** What the last draft wrote, for the person to read before estimating again. */
  note: Schema.String,
})
export type MatchForm = typeof MatchForm.Type

type Plan = typeof skillbenchEstimate.input.Type
type Draft = typeof skillbenchDraft.input.Type

/** The routes a person plays with, as this browser keeps them between matches. */
export const Lineup = Schema.Struct({
  agents: Schema.Array(MatchRoute),
  judged: Schema.Boolean,
  judges: Schema.Array(MatchRoute),
  parallel: Schema.optionalKey(Schema.Boolean),
})
export type Lineup = typeof Lineup.Type

const emptyRoute: MatchRoute = { via: 'subscription', account: '', model: '' }

/** The runtimes that run a subscription's own CLI: a pick on one of them is never an API model. */
const cliAgents = new Set(['claude-code', 'codex', 'opencode'])

/** A pick as the composer's model picker reports it (`picker.applied`): the runtime, its model, who pays, `''` when unsaid. */
export const PickerPick = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
})
export type PickerPick = typeof PickerPick.Type

/** A subscription run spends quota and is priced at zero: its budget only has to be above nothing. */
const quotaBudgetMicros = 1_000_000
/** The judge's budget on an API model: one dollar holds a match of a few dozen pairs judged in both orders. */
const judgeBudgetMicros = 1_000_000

export class NewMatch {
  static readonly judgeBudgetMicros = judgeBudgetMicros
  /** The most agents and judges a match takes, as the plan bounds them. */
  static readonly maxAgents = 4
  static readonly maxJudges = 5
  /** The most skills a contest takes, and the most players times agents one eval run holds. */
  static readonly maxPlayers = 6
  static readonly maxSeats = 8
  static readonly emptyRoute = emptyRoute

  static readonly closed: MatchForm = {
    open: false,
    a: '',
    b: 'none',
    more: [],
    repeats: 3,
    agents: [emptyRoute],
    judged: true,
    judges: [emptyRoute],
    parallel: false,
    capDollars: '0.50',
    phase: 'idle',
    error: '',
    note: '',
  }

  /** A fresh route for a role: a subscription first when there is one, since it spends no dollars; else the first available API model. */
  static readonly firstRoute = (routes: EvalRoutes, judging: boolean, skip: ReadonlyArray<MatchRoute> = []): MatchRoute => {
    const api = routes.models.find(model => model.available && model.price !== null && !skip.some(each => each.via === 'api' && each.model === model.id))
    const taken = new Set(skip.flatMap(each => (each.via === 'subscription' ? [each.account] : [])))
    const usable = routes.accounts.filter(each => !judging || each.judges)
    // A new row prefers an account not yet in the lineup: a second agent or judge is meant to be another one.
    const account = usable.find(each => !taken.has(each.id)) ?? (api === undefined ? usable[0] : undefined)
    if (account === undefined) return { via: 'api', account: '', model: api?.id ?? '' }
    // A named model, so the row's picker reads what runs instead of `Choose model`.
    return { via: 'subscription', account: account.id, model: account.models[0] ?? '' }
  }

  /**
   * A route as the composer's picker starts on it: a subscription's model under its CLI's runtime (`claude-code/opus`)
   * on its account, an API model on whichever key pays for it.
   */
  static readonly pickerStart = (route: MatchRoute, routes: EvalRoutes | null): PickerPick => {
    if (route.via === 'api') return { agent: '', model: route.model, effort: '', account: '', accountName: '' }
    const agent = routes?.accounts.find(each => each.id === route.account)?.agent ?? ''
    const model = route.model === '' || agent === '' ? route.model : `${agent}/${route.model}`
    return { agent, model, effort: '', account: route.account, accountName: route.account }
  }

  /**
   * The route a picker's pick names, or why it cannot play: an account evals can sign in runs its CLI on the
   * subscription, any other pick is an API model the installation's keys pay for. A judge needs a claude or codex
   * account, or an API model.
   */
  static readonly fromPick = (pick: PickerPick, routes: EvalRoutes, judging: boolean): MatchRoute | string => {
    const named = routes.accounts.find(each => each.id === pick.account)
    const account = named ?? (pick.account === '' ? routes.accounts.find(each => each.agent === pick.agent) : undefined)
    const bare = (agent: string) => (pick.model.startsWith(`${agent}/`) ? pick.model.slice(agent.length + 1) : pick.model)
    if (account !== undefined) {
      if (judging && !account.judges) return `${account.id} runs ${account.agent}, which cannot judge: pick a claude or codex account, or an API model.`
      return { via: 'subscription', account: account.id, model: bare(account.agent) }
    }
    // A CLI's model on an account evals cannot sign in (another machine's, or turned off) has no API route to fall to.
    if (cliAgents.has(pick.agent) || routes.accounts.some(each => each.agent === pick.agent))
      return `${pick.accountName || pick.account || pick.agent} is not a local account evals can sign in: pick one of ${routes.accounts.map(each => each.id).join(', ') || 'your accounts'}, or an API model.`
    return { via: 'api', account: '', model: pick.model }
  }

  /** Whether a kept route still exists here: its account is still in evals.accounts (and can judge), its API model still has a key. */
  static readonly stillThere = (route: MatchRoute, routes: EvalRoutes, judging: boolean) =>
    route.via === 'subscription'
      ? routes.accounts.some(each => each.id === route.account && (!judging || each.judges)) && (!judging || route.model !== '')
      : routes.models.some(each => each.id === route.model && each.available && each.price !== null)

  /**
   * Routes just read: a form already filled (a rematch) keeps its routes; else the lineup this browser last played with,
   * when every route of it is still there; else one default agent and judge.
   */
  static readonly withRoutes = (form: MatchForm, routes: EvalRoutes, kept: Lineup | null = null): MatchForm => {
    const filled = (list: ReadonlyArray<MatchRoute>) => list.some(route => route.account !== '' || route.model !== '')
    if (filled(form.agents) || filled(form.judges)) return form
    const usable =
      kept !== null &&
      kept.agents.length > 0 &&
      kept.judges.length > 0 &&
      kept.agents.every(route => NewMatch.stillThere(route, routes, false)) &&
      kept.judges.every(route => NewMatch.stillThere(route, routes, true))
    if (usable) return { ...form, agents: kept.agents, judged: kept.judged, judges: kept.judges, parallel: kept.parallel === true }

    return { ...form, agents: [NewMatch.firstRoute(routes, false)], judges: [NewMatch.firstRoute(routes, true)] }
  }

  /** What this browser keeps of a form: its routes. */
  static readonly lineupOf = (form: MatchForm): Lineup => ({
    agents: form.agents,
    judged: form.judged,
    judges: form.judges,
    ...(form.parallel ? { parallel: true } : {}),
  })

  /** How many agents can play at the same time: one per subscription account, and one for everything on API keys. */
  static readonly lanes = (form: MatchForm) => new Set(form.agents.map(agent => (agent.via === 'subscription' ? `account:${agent.account}` : 'api'))).size

  /** The side as the plan names it: `none`, a folder by its absolute path, or a skill by name. */
  static readonly side = (text: string): Side | null => {
    const value = text.trim()
    if (value === '') return null
    if (value === 'none') return 'none'

    return value.startsWith('/') ? { dir: value } : { skill: value }
  }

  /**
   * The draft of side A's eval tasks the form can ask for, or what it lacks: drafting is one model call on the first
   * judge's route, since a judge is already a claude or codex account, or a priced API model.
   */
  static readonly draft = (form: MatchForm): Draft | string => {
    const source = NewMatch.side(form.a)
    if (source === null || source === 'none') return 'Name the skill for side A: an installed skill or an absolute folder path.'
    const [judge] = form.judges
    if (judge === undefined || judge.model === '' || (judge.via === 'subscription' && judge.account === ''))
      return 'Pick the judge’s account and model: it drafts the tasks.'
    return judge.via === 'subscription'
      ? { source, model: judge.model, account: judge.account, budgetMicros: quotaBudgetMicros }
      : { source, model: judge.model, budgetMicros: judgeBudgetMicros }
  }

  /** The plan the form asks for, or what it still lacks, in a sentence a person can act on. */
  static readonly plan = (form: MatchForm): Plan | string => {
    const a = NewMatch.side(form.a)
    if (a === null || a === 'none') return 'Name the skill for side A: an installed skill or an absolute folder path.'
    const b = NewMatch.side(form.b) ?? 'none'
    const more: Array<Side> = []
    for (const [index, text] of form.more.entries()) {
      const player = NewMatch.side(text)
      if (player === null) return `Name side ${'CDEF'[index]}: a skill, an absolute folder path or none, or remove it.`
      more.push(player)
    }
    const names = [a, b, ...more].map(player => (player === 'none' ? 'none' : 'dir' in player ? player.dir : player.skill))
    if (more.length > 0 && new Set(names).size < names.length) return 'Two sides are the same: change one, or remove it.'
    if (names.length * form.agents.length > NewMatch.maxSeats)
      return `${names.length} skills on ${form.agents.length} agents is ${names.length * form.agents.length} seats, and a match holds ${NewMatch.maxSeats}: remove an agent or a skill.`
    const several = (list: ReadonlyArray<MatchRoute>, index: number, role: string) => (list.length === 1 ? role : `${role} ${index + 1}`)
    for (const [index, agent] of form.agents.entries()) {
      const who = several(form.agents, index, 'the agent')
      if (agent.via === 'subscription' && agent.account === '') return `Pick the subscription account ${who} runs on.`
      if (agent.via === 'api' && agent.model === '') return `Pick the API model ${who} runs on.`
    }
    if (form.judged)
      for (const [index, judge] of form.judges.entries()) {
        const whose = form.judges.length === 1 ? 'the judge’s' : `judge ${index + 1}’s`
        if (judge.via === 'subscription' && (judge.account === '' || judge.model === '')) return `Pick ${whose} subscription account and model.`
        if (judge.via === 'api' && judge.model === '') return `Pick ${whose} API model.`
      }
    const same = (x: MatchRoute, y: MatchRoute) => x.via === y.via && x.account === y.account && x.model === y.model
    if (form.agents.some((route, index) => form.agents.findIndex(other => same(other, route)) !== index))
      return 'Two agents are the same account and model: change one, or remove it.'
    if (form.judged && form.judges.some((route, index) => form.judges.findIndex(other => same(other, route)) !== index))
      return 'Two judges are the same account and model: change one, or remove it.'
    const onApi = form.agents.some(agent => agent.via === 'api')
    const cap = Math.round(Number.parseFloat(form.capDollars) * 1_000_000)
    if (onApi && !(cap >= 1)) return 'Give the per-run cap in dollars, such as 0.50.'

    const agentOf = (route: MatchRoute) => ({
      ...(route.via === 'subscription' ? { account: route.account } : {}),
      ...(route.model === '' ? {} : { model: route.model }),
    })
    const judgeOf = (route: MatchRoute) =>
      route.via === 'subscription'
        ? { model: route.model, account: route.account, budgetMicros: quotaBudgetMicros }
        : { model: route.model, budgetMicros: judgeBudgetMicros }
    const [agent] = form.agents
    const [judge] = form.judges

    return {
      a,
      b,
      ...(more.length === 0 ? {} : { more }),
      repeats: form.repeats,
      ...(form.parallel && NewMatch.lanes(form) > 1 ? { parallel: true } : {}),
      // The CLI agents read their own skills folder, not notrecode's: on a subscription the skill opens the prompt, and
      // every agent of a match gets it the same way so the sides compare.
      mode: form.agents.some(route => route.via === 'subscription') ? 'inline' : 'installed',
      budgetMicros: onApi ? cap : quotaBudgetMicros,
      ...(form.agents.length === 1 && agent !== undefined ? agentOf(agent) : { agents: form.agents.map(agentOf) }),
      ...(!form.judged ? {} : form.judges.length === 1 && judge !== undefined ? { judge: judgeOf(judge) } : { judges: form.judges.map(judgeOf) }),
    }
  }
}
