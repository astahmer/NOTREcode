import type { EvalRoutes } from '@notrecode/evals/contracts'
import { Schema } from 'effect'
import type { skillbenchEstimate, Side } from '../contracts.ts'

/**
 * The arena's New match form as data: who plays, where the agent and the judge run (a subscription account and its CLI's
 * model, or a priced API model), and how many rounds. It turns into a skillbench plan, or says what is missing; the
 * estimate and the person's acceptance come after, never a silent fall back to a paid route.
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
  repeats: Schema.Int,
  agent: MatchRoute,
  judged: Schema.Boolean,
  judge: MatchRoute,
  /** The hard budget of one API run, in dollars as typed. */
  capDollars: Schema.String,
  phase: Schema.Literals(['idle', 'estimating', 'running']),
  error: Schema.String,
})
export type MatchForm = typeof MatchForm.Type

type Plan = typeof skillbenchEstimate.input.Type

/** A subscription run spends quota and is priced at zero: its budget only has to be above nothing. */
const quotaBudgetMicros = 1_000_000
/** The judge's budget on an API model: one dollar holds a match of a few dozen pairs judged in both orders. */
const judgeBudgetMicros = 1_000_000

export class NewMatch {
  static readonly judgeBudgetMicros = judgeBudgetMicros

  static readonly closed: MatchForm = {
    open: false,
    a: '',
    b: 'none',
    repeats: 3,
    agent: { via: 'subscription', account: '', model: '' },
    judged: true,
    judge: { via: 'subscription', account: '', model: '' },
    capDollars: '0.50',
    phase: 'idle',
    error: '',
  }

  /** Routes just read: a subscription first when there is one, since it spends no dollars; else the first available API model. */
  static readonly withRoutes = (form: MatchForm, routes: EvalRoutes): MatchForm => {
    const api = routes.models.find(model => model.available && model.price !== null)?.id ?? ''
    const pick = (route: MatchRoute, judging: boolean): MatchRoute => {
      if (route.account !== '' || route.model !== '') return route
      const account = routes.accounts.find(each => !judging || each.judges)
      if (account === undefined) return { via: 'api', account: '', model: api }
      // A judge needs a named model; an agent may leave its CLI's default.
      return { via: 'subscription', account: account.id, model: judging ? (account.models[0] ?? '') : '' }
    }

    return { ...form, agent: pick(form.agent, false), judge: pick(form.judge, true) }
  }

  /** The side as the plan names it: `none`, a folder by its absolute path, or a skill by name. */
  static readonly side = (text: string): Side | null => {
    const value = text.trim()
    if (value === '') return null
    if (value === 'none') return 'none'

    return value.startsWith('/') ? { dir: value } : { skill: value }
  }

  /** The plan the form asks for, or what it still lacks, in a sentence a person can act on. */
  static readonly plan = (form: MatchForm): Plan | string => {
    const a = NewMatch.side(form.a)
    if (a === null || a === 'none') return 'Name the skill for side A: an installed skill or an absolute folder path.'
    const b = NewMatch.side(form.b) ?? 'none'
    const agent = form.agent
    if (agent.via === 'subscription' && agent.account === '') return 'Pick the subscription account the agent runs on.'
    if (agent.via === 'api' && agent.model === '') return 'Pick the API model the agent runs on.'
    if (form.judged && form.judge.via === 'subscription' && (form.judge.account === '' || form.judge.model === ''))
      return 'Pick the judge’s subscription account and model.'
    if (form.judged && form.judge.via === 'api' && form.judge.model === '') return 'Pick the judge’s API model.'
    const cap = Math.round(Number.parseFloat(form.capDollars) * 1_000_000)
    if (agent.via === 'api' && !(cap >= 1)) return 'Give the per-run cap in dollars, such as 0.50.'

    return {
      a,
      b,
      repeats: form.repeats,
      // The CLI agents read their own skills folder, not notrecode's: on a subscription the skill opens the prompt.
      mode: agent.via === 'subscription' ? 'inline' : 'installed',
      budgetMicros: agent.via === 'subscription' ? quotaBudgetMicros : cap,
      ...(agent.via === 'subscription' ? { account: agent.account } : {}),
      ...(agent.model === '' ? {} : { model: agent.model }),
      ...(form.judged
        ? {
            judge:
              form.judge.via === 'subscription'
                ? { model: form.judge.model, account: form.judge.account, budgetMicros: quotaBudgetMicros }
                : { model: form.judge.model, budgetMicros: judgeBudgetMicros },
          }
        : {}),
    }
  }
}
