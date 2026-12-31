import { Kernel } from '@notrecode/kernel/kernel-service'
import { accountsList } from '@notrecode/ai-accounts/contracts'
import { accountsModelSettings } from '@notrecode/ai-accounts/panel-contracts'
import { modelsList } from '@notrecode/models/contracts'
import { Effect, Option } from 'effect'
import type { AgentTemplateView, TemplateRouteView } from './contracts.ts'
import type { AgentTemplate, AgentsOptions, ListedRoute, SlotRoute, TemplateRoute } from './options.ts'

/**
 * A shipped template names models, never accounts: an account id belongs to one installation, so the default route is
 * the model `models.list` offers on whichever account serves it, and an install that wants one account to pay names it
 * in its own profile (`agents.config.templates`).
 */
const opus: ReadonlyArray<TemplateRoute> = [{ model: 'anthropic/claude-opus-5-6' }]
/**
 * GPT Sol, newest first. Codex offers each CLI version its own catalog, so an older CLI lists 6.1 Sol and not 6.2: the
 * first route this install can call wins, and the rest stay as fallbacks.
 */
const solFamily = ['openai/gpt-6.2-sol', 'openai/gpt-6.1-sol', 'openai/gpt-6-sol'] as const
const sol: ReadonlyArray<TemplateRoute> = solFamily.map(model => ({ model }))
const terra: TemplateRoute = { model: 'openai/gpt-6.1-terra' }
/** DeepSeek 4.1 Flash through OpenCode Go, on whichever account serves it. */
const flash: ReadonlyArray<TemplateRoute> = [{ model: 'opencode-go/deepseek-v4.1-flash' }]
/** The last resort: only once every Flash route is out of usage. */
const luna: TemplateRoute = { model: 'openai/gpt-6-luna' }

/**
 * The roles the NOTREcode lead and the owner decided (plans/work/agent-profiles-and-evals.md): the model each is
 * strongest on first, then the routes that take over when an account is missing or out of usage.
 */
const builtinTemplates: ReadonlyArray<AgentTemplate> = [
  {
    id: 'designer',
    name: 'Designer',
    glyph: 'pen',
    description: 'UI, copy and visual polish from screenshots.',
    instructions: 'Design from screenshots: change the UI and its copy, and prove each change on desktop and phone.',
    preset: 'designer',
    reasoningEffort: 'high',
    routes: opus,
  },
  {
    id: 'ui-reviewer',
    name: 'UI reviewer',
    glyph: 'search',
    description: 'Reviews UI changes from screenshots; never edits.',
    instructions: 'Review the UI change from its screenshots and code: rank what looks or behaves wrong, with the fix.',
    preset: 'reviewer',
    reasoningEffort: 'high',
    routes: opus,
  },
  {
    id: 'planner',
    name: 'Planner',
    glyph: 'compass',
    description: 'Writes a read-only plan: goal, chunks, failing-first tests.',
    instructions:
      'Plan, do not build: the goal, disjoint chunks file by file, the failing-first test of each (what it calls and what it expects), and the open questions, written in the plan, not asked.',
    preset: 'planner',
    reasoningEffort: 'high',
    routes: [...opus, ...sol, terra],
  },
  {
    id: 'executor',
    name: 'Executor',
    glyph: 'wrench',
    description: 'Carries out one written plan chunk in its own workspace.',
    instructions:
      'Carry out the plan chunk you are given and touch only what it names. Write the failing test first when the change has behaviour a test can pin; in a jj repository, one described revision per change.',
    preset: 'executor',
    reasoningEffort: 'high',
    routes: [...flash, terra],
  },
  {
    id: 'cheap-executor',
    name: 'Cheap executor',
    glyph: 'wrench',
    description: 'One small mechanical chunk: a rename, a regen.',
    instructions: 'Carry out the small mechanical chunk you are given exactly as written; ask when it is not mechanical.',
    preset: 'executor',
    reasoningEffort: 'medium',
    routes: [...flash, luna],
  },
  {
    id: 'reconciler',
    name: 'Reconciler',
    glyph: 'bolt',
    description: 'Fixes what blocks a landing: conflicts, red checks, rebases.',
    instructions: 'Make the batch land: resolve conflicts on the target line, fix the red checks, keep each fix its own revision.',
    preset: 'executor',
    reasoningEffort: 'high',
    routes: [terra],
  },
  {
    id: 'reviewer',
    name: 'Reviewer',
    glyph: 'shield',
    description: 'Ranks the findings in the changes; never edits.',
    instructions: 'Review the diff: rank findings by impact, cite file and line, say how to fix each.',
    preset: 'reviewer',
    reasoningEffort: 'high',
    routes: [...opus, terra],
  },
  {
    id: 'researcher',
    name: 'Researcher',
    glyph: 'book',
    description: 'Compares references and docs, writes a note under plans/.',
    instructions: 'Research the question across the code, the references and the web; write the note with sources under plans/.',
    preset: 'researcher',
    reasoningEffort: 'medium',
    routes: [terra, ...flash],
  },
  {
    id: 'qa-tester',
    name: 'QA tester',
    glyph: 'flask',
    description: 'Drives the real app and CLI as a person, then writes ranked findings; never edits product code.',
    instructions:
      'Test like a person: drive the real app and CLI on a scratch home (the verify-notrecode and quality-session skills), take the screenshots, and write ranked findings with how to reproduce each. Do not change product code.',
    preset: 'qa-tester',
    reasoningEffort: 'medium',
    routes: [...flash, terra],
  },
  {
    id: 'drawer',
    name: 'Drawer',
    glyph: 'ruler',
    description: 'Draws the diagram you ask for on a whiteboard, reading the code first; changes no file.',
    instructions:
      'Draw the diagram the person asks for on a whiteboard: read the code it must reflect first, then draw it with the whiteboard tools and export an SVG when they want a file. Change no file and run no command that does.',
    preset: 'drawer',
    reasoningEffort: 'medium',
    routes: [terra, ...flash],
  },
  {
    id: 'lead',
    name: 'Lead',
    glyph: 'compass',
    description: 'Plans, delegates to the other roles, integrates their work and lands it.',
    instructions:
      'Lead the work: plan it, delegate each chunk to the role that fits (subagents allowed), integrate and verify their results yourself, then land.',
    preset: null,
    reasoningEffort: 'high',
    routes: [...opus, ...sol],
  },
]

/** The command that fills a slot, as the person types it. */
const fillSlot = (slot: string) => `notre config set plugins.builtin.agents.config.slots.${slot} '{"model":"<provider/model>"}'`

/**
 * The templates with each route checked against this install: a model is ready when `models.list` offers it with an
 * account, and a named account when `accounts.list` has it enabled (without the accounts plugin the model's own
 * check stands).
 */
const resolveTemplates = (options: AgentsOptions) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const loaded = (id: string) => Effect.map(Effect.option(kernel.operation(id)), Option.isSome)
    const models = (yield* loaded(modelsList.id)) ? yield* kernel.invoke(modelsList, {}) : []
    const callable = new Set(models.flatMap(model => (model.available ? [model.id] : [])))
    const accounts = (yield* loaded(accountsList.id))
      ? new Set((yield* kernel.invoke(accountsList, { enabled: true }).pipe(Effect.orElseSucceed(() => []))).map(view => view.account.id))
      : undefined
    const settingsLoaded = yield* loaded(accountsModelSettings.id)
    const catalogs = new Map<string, ReadonlySet<string>>()
    const catalogOf = (account: string) =>
      Effect.gen(function* () {
        const known = catalogs.get(account)
        if (known !== undefined) return known
        const settings = settingsLoaded ? yield* Effect.option(kernel.invoke(accountsModelSettings, { account })) : Option.none()

        const ids: ReadonlySet<string> = new Set(Option.isSome(settings) ? settings.value.models.map(model => model.id) : [])
        catalogs.set(account, ids)
        return ids
      })
    /** The first preferred id the account's CLI lists; the first preferred when nothing lists its models. */
    const listed = (route: ListedRoute) => Effect.map(catalogOf(route.account), ids => route.prefer.find(id => ids.has(id)) ?? route.prefer[0])
    const slots = options.slots ?? {}
    const named = (route: SlotRoute, slot: string | null): TemplateRouteView => {
      const base = { model: route.model, account: route.account ?? null, slot }
      if (!callable.has(route.model))
        return {
          ...base,
          state: 'missing',
          reason: 'no account serves this model: add one with `notre accounts add` (`notre models list` shows what is callable)',
        }
      if (route.account !== undefined && accounts !== undefined && !accounts.has(route.account))
        return {
          ...base,
          state: 'missing',
          reason: `account ${route.account} is not set up or is off: \`notre accounts list\`, then \`notre accounts add\` or \`notre accounts enable\``,
        }
      return { ...base, state: 'ready', reason: '' }
    }
    const view = (route: TemplateRoute): Effect.Effect<TemplateRouteView, never, Kernel> => {
      if ('prefer' in route) return Effect.map(listed(route), id => named({ model: `${route.provider}/${id}`, account: route.account }, null))
      if (!('slot' in route)) return Effect.succeed(named(route, null))
      const filled = slots[route.slot]
      return Effect.succeed(
        filled === undefined
          ? { model: null, account: null, slot: route.slot, state: 'unfilled', reason: `slot ${route.slot} is empty: fill it with \`${fillSlot(route.slot)}\`` }
          : named(filled, route.slot),
      )
    }
    return yield* Effect.forEach(options.templates ?? builtinTemplates, template =>
      Effect.map(Effect.forEach(template.routes, view), (routes): AgentTemplateView => ({
        ...template,
        routes,
        ready: routes.some(route => route.state === 'ready'),
      })),
    )
  }).pipe(Effect.withSpan('agent templates resolve'))

export class AgentTemplates {
  static readonly resolve = resolveTemplates
}
