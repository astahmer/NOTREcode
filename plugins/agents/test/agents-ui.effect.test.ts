import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents, Popover, PopoverEvents } from '@effect/ui-kit'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import type { AgentInfo } from '@notrecode/agent-loop/contracts'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import {
  AgentsForm,
  AgentsMessage,
  AgentsNoDeps,
  LoadDirectory,
  LoadUsage,
  PlanRoutes,
  ResetPreset,
  SaveAgent,
  SavePreset,
  SetPresetActive,
} from '../src/ui/agents.ts'

const { accountLabel, distinctNames, draftOf, editedChoice, fallbackGroups } = AgentsForm

const agent = (id: string, fields: Partial<AgentInfo>): AgentInfo => ({
  id,
  description: '',
  model: 'scripted/default',
  systemPrompt: '',
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 20,
  isDefault: false,
  ...fields,
})

const agents = [
  agent('default', { name: 'notrecode', description: 'The default coding agent.', isDefault: true }),
  agent('reviewer', {
    name: 'Code reviewer',
    glyph: 'search',
    tone: 2,
    description: 'Names what breaks.',
    reasoningEffort: 'high',
    instructions: 'Rank it.',
    fallbacks: [{ model: 'scripted/fast', enabled: false }],
  }),
  agent('codex', { external: true, available: true, description: 'Codex through `codex exec --json`.' }),
  agent('vibe', { external: true, available: false, description: 'Mistral Vibe through `vibe -p`.' }),
]
const loaded = AgentsMessage.Loaded({
  agents,
  models: [
    { id: 'scripted/default', provider: 'scripted' },
    { id: 'scripted/fast', provider: 'scripted' },
    { id: 'deepseek/flash', provider: 'deepseek' },
  ],
  accounts: [
    { id: 'ds-work', name: 'DeepSeek work', provider: 'deepseek' },
    { id: 'ds-home', name: 'DeepSeek home', provider: 'deepseek' },
  ],
  presets: [
    { id: 'careful', name: 'Careful' },
    { id: 'reviewer', name: 'Reviewer' },
  ],
  presetRows: [
    {
      id: 'careful',
      name: 'Careful',
      description: 'Reads first.',
      instructions: 'Read before you write.',
      source: 'builtin' as const,
      shadows: [],
      active: 'active' as const,
      tools: { allow: ['fs.read'], deny: ['shell.*'] },
    },
    {
      id: 'reviewer',
      name: 'Reviewer',
      description: 'Reads.',
      instructions: 'Review.',
      source: 'builtin' as const,
      shadows: [],
      active: 'active' as const,
      tools: 'inherit' as const,
    },
    {
      id: 'mine',
      name: 'Mine',
      description: 'A copy.',
      instructions: 'Read before you write.',
      source: 'home' as const,
      shadows: ['builtin'] as const,
      active: 'disabled' as const,
      tools: 'inherit' as const,
    },
  ],
  now: 1_000_000,
})
const usage = AgentsMessage.UsageLoaded({ handle: 'reviewer', usage: { total: 0, lastUsedAt: null, threads: [] } })
/** The reviewer's switched-on routes, as the editor asks `models.routes` what they would try. */
const reviewerPlan = PlanRoutes.make({ routes: [{ model: 'scripted/default' }] })
const unplanned = AgentsMessage.RoutesPlanned({ plan: null })
/** The button that is a model's whole row: it opens the row on its controls. */
const modelRow = (index: number) => Locator.attr('data-route-toggle', String(index))
const field = (name: string) => Locator.attr('data-agent-field', name)
const rowButton = (handle: string) => Locator.inside(Locator.attr('data-agent-row', handle), Locator.attr('aria-current'))

describe('the Agents panel', () => {
  // Owner 2026-12-11: a change saved in one place shows everywhere at once. An account turned off or a preset hidden
  // elsewhere left this directory on what it read when it opened.
  it.effect('reads the directory again when an account, a model or an agent setting is written anywhere', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      assert.include(s.subscriptions, 'changes')
      s.subscription('changes', AgentsMessage.StoreChanged()).expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
    }),
  )

  it.effect('lists the loop’s own agents with their count, and an edit to a saved one saves the whole draft', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      // Owner round 51: a CLI runtime is a harness, not an agent. The list holds the profiles; the installed harnesses
      // are one row that opens Settings › Harnesses, and one whose CLI is not installed shows nowhere.
      s.expect(Locator.attr('data-agents-count')).toHaveText('2')
      s.expect(Locator.attr('data-agent-row', 'codex')).toBeAbsent()
      s.expect(Locator.attr('data-agent-harnesses', '1')).toHaveText('codex')
      s.click(Locator.attr('data-agent-action', 'harnesses')).emitted(
        IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.harnesses' } }),
      )
      s.expect(Locator.attr('data-agent-line', 'reviewer')).toHaveText('scripted/default · high · Names what breaks.')
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.expect(Locator.attr('data-agent-facts')).toHaveText('@reviewer · 0 threads')
      // The handle is the identity mentions point at: shown, never editable.
      s.expect(field('handle')).toHaveAttribute('readonly', '')
      s.expect(Locator.attr('data-agent-locked')).toExist()
      s.expect(Locator.attr('data-agent-counter', 'agent-name')).toHaveText('13/60')
      s.expect(Locator.attr('data-agent-save-bar')).toBeAbsent()
      s.type(field('name'), 'Reviewer')
      s.expect(Locator.attr('data-agent-counter', 'agent-name')).toHaveText('8/60')
      s.type(field('instructions'), 'Rank what breaks.')
      s.expect(Locator.attr('data-agent-counter', 'agent-instructions')).toHaveText('17/8,000')
      s.click(Locator.attr('data-agent-glyph-choice', 'bolt'))
      s.expect(Locator.attr('data-agent-save-bar')).toExist()
      const draft = { ...draftOf(agents[1] ?? agent('x', {})), name: 'Reviewer', instructions: 'Rank what breaks.', glyph: 'bolt' as const }
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expectExact(SaveAgent.make({ draft, creating: false })).resolve(SaveAgent, AgentsMessage.Saved({ handle: 'reviewer', created: false }))
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      s.expect(Locator.attr('data-agents-notice')).toHaveText('Saved. Threads started from now on run with it.')
    }),
  )

  it.effect('a new agent takes its handle from its name and saves with create, refusing an empty name first', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(Locator.attr('data-agent-action', 'new'))
      s.expectExact(reviewerPlan).resolve(PlanRoutes, unplanned)
      s.expect(field('handle')).toHaveAttribute('readonly', false)
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expect(Locator.attr('data-agent-problem', 'name')).toExist()
      s.type(field('name'), 'Docs Writer')
      s.expect(Locator.attr('data-agent-facts')).toHaveText('@docs-writer · not saved yet')
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expectExact(
        SaveAgent.make({
          draft: {
            handle: '',
            name: 'Docs Writer',
            glyph: '',
            tone: null,
            description: '',
            instructions: '',
            // A new agent starts on the default agent's model: no agent runs on an invisible default.
            routes: [{ model: 'scripted/default', account: null, enabled: true, harness: '' }],
            reasoningEffort: '',
            preset: '',
            harness: '',
            enabled: true,
          },
          creating: true,
        }),
      ).resolve(SaveAgent, AgentsMessage.Failed({ message: '@docs-writer is already an agent' }))
      s.expect(Locator.attr('data-agents-error')).toHaveText('@docs-writer is already an agent')
    }),
  )

  it.effect('its models are an ordered list of routes: add one, pick who pays, move it up, switch one off, save them all', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      const route = (index: number) => Locator.attr('data-agent-route', String(index))
      s.expect(route(0)).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(route(1)).toHaveAttribute('data-route-enabled', 'false')
      // Add: a model under the account that pays for it; DeepSeek has two accounts, so the row still lets it change.
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: 'ds-work|deepseek/flash', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(2)).toHaveAttribute('data-route-model', 'deepseek/flash')
      // A closed row is only read: the model, who pays, what holds it back. Its controls come with opening it.
      s.expect(Locator.attr('data-route-name', '2')).toHaveText('flash')
      s.expect(Locator.attr('data-route-payer', '2')).toHaveText('DeepSeek work')
      s.expect(Locator.attr('data-route-state', '1')).toHaveText('Off')
      s.expect(Locator.attr('data-route-panel')).toBeAbsent()
      s.click(modelRow(0))
      s.expect(modelRow(0)).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-route-account', '0')).toBeAbsent()
      s.expect(Locator.attr('data-route-switch', '0')).toBeAbsent()
      s.expect(Locator.attr('data-route-up', '0')).toHaveAttribute('disabled', '')
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-panel', '0')).toBeAbsent()
      s.expect(Locator.attr('data-route-account-chip', '2')).toHaveText('DeepSeek work')
      s.expect(Locator.attr('data-route-down', '2')).toHaveAttribute('disabled', '')
      s.click(Locator.attr('data-route-up', '2'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(PlanRoutes, unplanned)
      // The open row is the one that moved, so a second move is one more press.
      s.expect(Locator.attr('data-route-panel', '1')).toExist()
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-switch', '2')).toHaveText('Switch on')
      s.click(Locator.attr('data-route-switch', '2'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(2)).toHaveAttribute('data-route-enabled', 'true')
      s.click(modelRow(1))
      s.click(Locator.attr('data-route-up', '1'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'deepseek/flash')
      s.click(Locator.attr('data-agent-action', 'save'))
      const draft = {
        ...draftOf(agents[1] ?? agent('x', {})),
        routes: [
          { model: 'deepseek/flash', account: 'ds-work', enabled: true, harness: '' },
          { model: 'scripted/default', account: null, enabled: true, harness: '' },
          { model: 'scripted/fast', account: null, enabled: true, harness: '' },
        ],
      }
      s.expectExact(SaveAgent.make({ draft, creating: false })).resolve(SaveAgent, AgentsMessage.Saved({ handle: 'reviewer', created: false }))
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
    }),
  )

  it.effect('an open row changes its model in place: the account comes with it, a model already in the list is refused', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.click(modelRow(0))
      s.expect(Locator.attr('data-agent-action', 'route-model-0')).toHaveText('default')
      s.childEmit(Combobox, 'agent-route-model-0', ComboboxEvents.Picked({ value: 'ds-work|deepseek/flash', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      s.expect(Locator.attr('data-agent-route', '0')).toHaveAttribute('data-route-model', 'deepseek/flash')
      s.expect(Locator.attr('data-route-panel', '0')).toExist()
      // Open, its fields name who pays; closed, its own line does.
      s.expect(Locator.attr('data-route-payer', '0')).toBeAbsent()
      s.click(modelRow(0))
      s.expect(Locator.attr('data-route-payer', '0')).toHaveText('DeepSeek work')
      s.expect(Locator.attr('data-agent-route', '1')).toHaveAttribute('data-route-model', 'scripted/fast')
      s.expect(Locator.attr('data-agent-route', '2')).toBeAbsent()
    }),
  )

  // Owner 2026-12-07: "any account for this model, or this model with these accounts, in any order, in this order, or
  // this one account first then the rest". One route, its account chip and popover; the plan line says what runs now.
  it.effect('a route picks who pays: any, several best first, then any other, with the plan naming the next call and a spent account', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.childEmit(Combobox, 'agent-add-model', ComboboxEvents.Picked({ value: 'ds-work|deepseek/flash', reason: 'item-press' }))
      s.resolve(PlanRoutes, unplanned)
      const chip = Locator.attr('data-route-account-chip', '2')
      s.click(modelRow(2))
      s.childEmit(Popover, 'route-account-2', PopoverEvents.RequestedOpen({ triggerId: 'route-account-2-chip', reason: 'trigger-press' }))
      s.click(Locator.attr('data-route-account-any', '2'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('Any account')
      s.click(Locator.attr('data-route-account-option', 'ds-work'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('DeepSeek work')
      s.click(Locator.attr('data-route-account-option', 'ds-home'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('DeepSeek work → home')
      s.click(Locator.attr('data-route-account-up', 'ds-home'))
      s.resolve(PlanRoutes, unplanned)
      s.expect(chip).toHaveText('DeepSeek home → work')
      s.click(Locator.attr('data-route-account-toggle', 'order'))
      s.resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-route-account-toggle', 'rest'))
      s.expectExact(
        PlanRoutes.make({
          routes: [{ model: 'scripted/default' }, { model: 'deepseek/flash', account: { ids: ['ds-home', 'ds-work'], order: 'best', rest: 'any' } }],
        }),
      ).resolve(
        PlanRoutes,
        AgentsMessage.RoutesPlanned({
          plan: {
            attempts: [
              { model: 'scripted/default', account: null, route: 0, left: null },
              { model: 'deepseek/flash', account: 'ds-home', route: 1, left: 64 },
            ],
            skipped: [{ model: 'deepseek/flash', account: 'ds-work', route: 1, reason: 'signed out', until: null }],
          },
        }),
      )
      s.expect(chip).toHaveText('DeepSeek home or work, then any')
      s.expect(chip).toHaveAttribute('data-route-warning', 'true')
      s.click(modelRow(2))
      s.expect(Locator.attr('data-route-payer', '2')).toHaveText('DeepSeek home or work, then any')
      // The first row starts the turn; the third still has an account with room, so it is ready to take over.
      s.expect(Locator.attr('data-route-state', '0')).toHaveText('Runs next')
      s.expect(Locator.attr('data-route-state', '2')).toHaveText('Ready')
      s.expect(Locator.attr('data-agent-plan', 'order')).toHaveText('Tried in order, top to bottom.')
    }),
  )

  it('labels and edits an account choice: one id is a pin, nothing checked is any, the defaults stay out of the file', () => {
    const nameOf = (id: string) => ({ a: 'Mathias', b: 'Mine' })[id] ?? id
    assert.strictEqual(accountLabel(null, nameOf), 'Any account')
    assert.strictEqual(accountLabel('a', nameOf), 'Mathias')
    assert.strictEqual(accountLabel({ ids: ['a'], rest: 'any' }, nameOf), 'Mathias, then any')
    assert.strictEqual(accountLabel({ ids: ['a', 'b'] }, nameOf), 'Mathias → Mine')
    assert.strictEqual(accountLabel({ ids: ['a', 'b'], order: 'best' }, nameOf), 'Mathias or Mine')
    assert.deepStrictEqual(editedChoice(null, 'toggle', 'a'), 'a')
    assert.deepStrictEqual(editedChoice('a', 'rest', ''), { ids: ['a'], rest: 'any' })
    assert.deepStrictEqual(editedChoice({ ids: ['a'], rest: 'any' }, 'toggle', 'a'), null)
    assert.deepStrictEqual(editedChoice({ ids: ['a', 'b'] }, 'down', 'a'), { ids: ['b', 'a'] })
    assert.deepStrictEqual(editedChoice({ ids: ['a', 'b'], order: 'best' }, 'toggle', 'b'), 'a')
    assert.deepStrictEqual(editedChoice({ ids: ['a', 'b'] }, 'any', ''), null)
    const short = distinctNames([
      { id: 'm', name: 'OpenCode Go Mathias' },
      { id: 'a', name: 'OpenCode Go Mine' },
    ])
    assert.deepStrictEqual([short.get('m'), short.get('a')], ['Mathias', 'Mine'])
    assert.strictEqual(distinctNames([{ id: 'm', name: 'OpenCode Go Mathias' }]).get('m'), 'OpenCode Go Mathias')
  })

  // Owner round 51: "+ Add a fallback" offered six Mistral ids in one flat list. Every model of every enabled account,
  // grouped by the account that pays (in the main picker's provider order), searchable, and the same model under two
  // accounts is two routes: OpenCode Go Mathias first, Mine second.
  it('the fallback menu groups every model by the account that pays for it, searchable, one route per account', () => {
    const models = [
      { id: 'opencode-go/kimi-k3', provider: 'opencode-go' },
      { id: 'opencode-go/glm-5.3', provider: 'opencode-go' },
      { id: 'mistral/mistral-large-latest', provider: 'mistral' },
      { id: 'scripted/default', provider: 'scripted' },
    ]
    const accounts = [
      { id: 'mistral-1', name: 'Mistral 1', provider: 'mistral' },
      { id: 'go-mathias', name: 'OpenCode Go Mathias', provider: 'opencode-go' },
      { id: 'go-mine', name: 'OpenCode Go Mine', provider: 'opencode-go' },
    ]
    const shape = (groups: ReturnType<typeof fallbackGroups>) => groups.map(group => [group.title, group.rows.map(row => row.value)])
    assert.deepStrictEqual(shape(fallbackGroups({ models, accounts, routes: [], query: '' })), [
      ['OpenCode Go Mathias', ['go-mathias|opencode-go/kimi-k3', 'go-mathias|opencode-go/glm-5.3']],
      ['OpenCode Go Mine', ['go-mine|opencode-go/kimi-k3', 'go-mine|opencode-go/glm-5.3']],
      ['Mistral 1', ['mistral-1|mistral/mistral-large-latest']],
      ['scripted', ['|scripted/default']],
    ])
    const routes = [{ model: 'opencode-go/kimi-k3', account: 'go-mathias', enabled: true, harness: '' }]
    assert.deepStrictEqual(shape(fallbackGroups({ models, accounts, routes, query: 'KIMI' })), [['OpenCode Go Mine', ['go-mine|opencode-go/kimi-k3']]])
    assert.deepStrictEqual(shape(fallbackGroups({ models, accounts, routes, query: 'mine glm' })), [['OpenCode Go Mine', ['go-mine|opencode-go/glm-5.3']]])
  })

  // Owner round 51: "Why do we have a default model at all, and why can't I even see it?" The default agent read "The
  // harness default model" while it ran on the installation's model. It shows that model as its own; with none, the
  // editor offers only the picker.
  it.effect('the default agent shows the model it runs on, and an agent with none offers Pick a model', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      const unset = agent('bare', { name: 'Bare', model: null })
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, AgentsMessage.Loaded({ ...loaded, agents: [...agents, unset] }))
      s.click(rowButton('default'))
      s.expectExact(LoadUsage.make({ handle: 'default' }), reviewerPlan)
        .resolve(PlanRoutes, unplanned)
        .resolve(LoadUsage, AgentsMessage.UsageLoaded({ handle: 'default', usage: { total: 0, lastUsedAt: null, threads: [] } }))
      s.expect(Locator.attr('data-agent-route', '0')).toHaveAttribute('data-route-model', 'scripted/default')
      s.expect(Locator.text('The harness default model')).toBeAbsent()
      s.expect(Locator.attr('data-agent-plan')).toBeAbsent()
      s.click(rowButton('bare'))
      s.expectExact(LoadUsage.make({ handle: 'bare' })).resolve(
        LoadUsage,
        AgentsMessage.UsageLoaded({ handle: 'bare', usage: { total: 0, lastUsedAt: null, threads: [] } }),
      )
      s.expect(Locator.attr('data-agent-route', '0')).toBeAbsent()
      s.expect(Locator.attr('data-agent-action', 'add-model')).toHaveText('Pick a model')
      s.expect(Locator.attr('data-agent-plan')).toHaveText('Default model: default')
      s.expect(Locator.text('Harness', { exact: true })).toExist()
      s.expect(Locator.attr('data-agent-line', 'bare')).toHaveText('Pick a model')
    }),
  )

  it.effect('a profile picks the harness that runs it: notrecode, or an installed CLI', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      // The primary model's row holds the agent's harness, so the form has no second control for it.
      s.expect(Locator.text('Harness', { exact: true })).toBeAbsent()
      s.click(modelRow(0))
      s.childEmit(SelectField, 'agent-harness', SelectFieldEvents.Changed({ value: 'codex' }))
      s.click(modelRow(0))
      s.expect(Locator.attr('data-route-payer', '0')).toHaveText('Scripted, runs in Codex')
      s.click(Locator.attr('data-agent-action', 'save'))
      s.expectExact(SaveAgent.make({ draft: { ...draftOf(agents[1] ?? agent('x', {})), harness: 'codex' }, creating: false })).resolve(
        SaveAgent,
        AgentsMessage.Saved({ handle: 'reviewer', created: false }),
      )
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
    }),
  )

  it.effect('with nothing to start on, each row says why and the sentence above leads to the sign-in when one would help', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      const skip = (account: string, reason: string, until: number | null = null) => ({ model: 'deepseek/flash', account, route: 0, reason, until })
      const planned = (skipped: ReadonlyArray<ReturnType<typeof skip>>) => AgentsMessage.RoutesPlanned({ plan: { attempts: [], skipped } })
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, planned([skip('ds-home', 'spent'), skip('ds-work', 'signed out')]))
      s.expect(Locator.attr('data-agent-plan')).toHaveText('Nothing can run now.Sign in to DeepSeek work')
      s.expect(Locator.attr('data-route-state', '0')).toHaveText('Limit reached')
      s.expect(Locator.attr('data-agent-plan-sign-in')).toHaveText('Sign in to DeepSeek work')
      s.click(Locator.attr('data-agent-plan-sign-in')).emitted(
        IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.accounts' } }),
      )
      // Signing in would not help a spent account: the row's own reason is all there is to say.
      s.click(modelRow(1))
      s.click(Locator.attr('data-route-switch', '1'))
      // Tomorrow but within a day (the page reads the clock at 1_000_000): the hour alone, so a phone row keeps one line.
      const back = 1_000_000 + 24 * 3_600_000 - 60_000
      s.resolve(PlanRoutes, planned([skip('ds-home', 'spent', back)]))
      s.expect(Locator.attr('data-route-state', '0')).toHaveText(
        `Limit reached until ${new Date(back).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      )
      s.expect(Locator.attr('data-agent-plan')).toHaveText('Nothing can run now.')
      s.expect(Locator.attr('data-agent-plan-sign-in')).toBeAbsent()
    }),
  )

  // Asks h9f7052q and sfp94rvk: a fallback names the harness that runs it, and the plan counts it like any other route.
  it.effect('a fallback picks its own harness: the model moves into that CLI’s namespace and the plan reads it with the others', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, AgentsMessage.RoutesPlanned({ plan: { attempts: [], skipped: [] } }))
      s.click(modelRow(1))
      s.click(Locator.attr('data-route-switch', '1'))
      s.expectExact(PlanRoutes.make({ routes: [{ model: 'scripted/default' }, { model: 'scripted/fast' }] })).resolve(
        PlanRoutes,
        AgentsMessage.RoutesPlanned({ plan: { attempts: [], skipped: [] } }),
      )
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: 'codex' }))
      s.expectExact(PlanRoutes.make({ routes: [{ model: 'scripted/default' }, { model: 'codex/fast' }] })).resolve(
        PlanRoutes,
        AgentsMessage.RoutesPlanned({ plan: { attempts: [{ model: 'codex/fast', account: null, route: 1, left: null }], skipped: [] } }),
      )
      s.expect(Locator.attr('data-route-state', '1')).toHaveText('Runs next')
      // The agent's own harness runs the first model, so a model with another one cannot take that place.
      s.expect(Locator.attr('data-route-up', '1')).toHaveAttribute('disabled', '')
      s.expect(Locator.attr('data-route-pinned', '1')).toHaveText('Only a fallback can run in Codex.')
      s.click(modelRow(0))
      s.expect(Locator.attr('data-route-payer', '1')).toHaveText('Codex')
      s.expect(Locator.attr('data-route-down', '0')).toHaveAttribute('disabled', '')
      s.click(Locator.attr('data-agent-action', 'save'))
      const base = draftOf(agents[1] ?? agent('x', {}))
      const routes = [
        base.routes[0] ?? { model: '', account: null, enabled: true, harness: '' },
        { model: 'codex/fast', account: null, enabled: true, harness: 'codex' },
      ]
      s.expectExact(SaveAgent.make({ draft: { ...base, routes }, creating: false })).resolve(
        SaveAgent,
        AgentsMessage.Saved({ handle: 'reviewer', created: false }),
      )
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
      assert.deepStrictEqual(AgentsForm.saveInputOf({ ...base, routes }, false).fallbacks, [{ model: 'codex/fast', harness: 'codex' }])
    }),
  )

  it.effect('a fallback that leaves its CLI is the model a key pays for again, and removing the first model lets the next one lead', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      const route = (index: number) => Locator.attr('data-agent-route', String(index))
      s.click(modelRow(1))
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: 'codex' }))
      s.expect(route(1)).toHaveAttribute('data-route-model', 'codex/fast')
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: '' }))
      s.expect(route(1)).toHaveAttribute('data-route-model', 'scripted/fast')
      // Only the CLI's own model is left: the agent itself runs in that CLI from then on.
      s.childEmit(SelectField, 'route-harness-1', SelectFieldEvents.Changed({ value: 'codex' }))
      s.click(modelRow(0))
      s.click(Locator.attr('data-route-remove', '0'))
      s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true })
      s.resolve(PlanRoutes, unplanned)
      s.expect(route(0)).toHaveAttribute('data-route-model', 'codex/fast')
      s.expect(route(0)).toHaveAttribute('data-route-enabled', 'true')
      s.expect(Locator.attr('data-route-panel')).toBeAbsent()
      s.click(Locator.attr('data-agent-action', 'save'))
      const base = draftOf(agents[1] ?? agent('x', {}))
      const routes = [{ model: 'codex/fast', account: null, enabled: true, harness: '' }]
      s.expectExact(SaveAgent.make({ draft: { ...base, routes, harness: 'codex' }, creating: false })).resolve(
        SaveAgent,
        AgentsMessage.Saved({ handle: 'reviewer', created: false }),
      )
      s.expectExact(LoadDirectory.make({}), LoadUsage.make({ handle: 'reviewer' }))
        .resolve(LoadDirectory, loaded)
        .resolve(LoadUsage, usage)
    }),
  )

  it.effect('Start thread asks the page for a new thread that runs the agent', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-agent-action', 'start')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', agent: 'reviewer' } }))
    }),
  )

  it.effect('two panels keep their own selection and edits', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(AgentsNoDeps, {})
      const two = yield* HtmlScene.make(AgentsNoDeps, {})
      one.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      two.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      one.click(rowButton('reviewer'))
      one
        .expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      one.type(field('name'), 'Changed')
      one.expect(Locator.attr('data-agent-save-bar')).toExist()
      two.expect(Locator.attr('data-agents-welcome')).toExist()
      two.expect(Locator.attr('data-agent-row', 'reviewer')).toHaveAttribute('data-selected', 'false')
    }),
  )

  it.effect('Tool presets: a built-in edits into a home copy through update, a new one through create, and Reset deletes the copy', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AgentsNoDeps, {})
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(rowButton('reviewer'))
      s.expectExact(LoadUsage.make({ handle: 'reviewer' }), reviewerPlan)
        .resolve(LoadUsage, usage)
        .resolve(PlanRoutes, unplanned)
      s.click(Locator.attr('data-agent-tab', 'presets'))
      // The list says where each preset comes from and which one a person edited.
      s.expect(Locator.inside(Locator.attr('data-preset', 'careful'), Locator.attr('data-preset-badge', 'builtin'))).toHaveText('Built in')
      s.expect(Locator.inside(Locator.attr('data-preset', 'mine'), Locator.attr('data-preset-badge', 'edited'))).toHaveText('Hidden')
      s.expect(Locator.attr('data-preset-list')).toHaveText(/Careful/)
      // Editing a built-in writes a copy: the same update every other channel calls.
      s.click(Locator.attr('data-preset-open', 'careful'))
      s.expect(Locator.attr('data-agent-facts')).toHaveText('Editing it writes your copy; the built-in stays the default')
      s.type(Locator.attr('data-agent-field', 'preset-name'), 'Cautious')
      s.click(Locator.attr('data-preset-action', 'save'))
      s.expectExact(
        SavePreset.make({
          id: 'careful',
          creating: false,
          draft: { name: 'Cautious', description: 'Reads first.', allow: 'fs.read', deny: 'shell.*' },
          tools: { allow: ['fs.read'], deny: ['shell.*'] },
          instructions: 'Read before you write.',
        }),
      ).resolve(SavePreset, AgentsMessage.FinishedPreset({ notice: 'Saved Cautious.' }))
      s.expectExact(LoadDirectory.make({})).resolve(
        LoadDirectory,
        AgentsMessage.Loaded({
          ...loaded,
          presetRows: loaded.presetRows.map(row => (row.id === 'careful' ? { ...row, source: 'home' as const, shadows: ['builtin' as const] } : row)),
        }),
      )
      // Reset deletes the copy, so the built-in shows again; a hidden preset is one Enable away.
      s.click(Locator.attr('data-preset-action', 'reset'))
      s.expectExact(ResetPreset.make({ id: 'careful' })).resolve(ResetPreset, AgentsMessage.FinishedPreset({ notice: 'Reset careful to the builtin version.' }))
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      s.click(Locator.attr('data-preset-back'))
      s.click(Locator.attr('data-preset-action', 'enable-mine'))
      s.expectExact(SetPresetActive.make({ id: 'mine', active: true })).resolve(
        SetPresetActive,
        AgentsMessage.FinishedPreset({ notice: 'mine is a choice again.' }),
      )
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
      // A new preset is created with an id from its name, in the same list the pickers read.
      s.click(Locator.attr('data-preset-action', 'new'))
      s.type(Locator.attr('data-agent-field', 'preset-name'), 'Docs Writer')
      s.type(Locator.attr('data-agent-field', 'preset-allow'), 'fs.read\nfs.grep')
      s.click(Locator.attr('data-preset-action', 'save'))
      s.expectExact(
        SavePreset.make({
          id: 'docs-writer',
          creating: true,
          draft: { name: 'Docs Writer', description: '', allow: 'fs.read\nfs.grep', deny: '' },
          tools: { allow: ['fs.read', 'fs.grep'] },
          instructions: '',
        }),
      ).resolve(SavePreset, AgentsMessage.FinishedPreset({ notice: 'Created Docs Writer.' }))
      s.expectExact(LoadDirectory.make({})).resolve(LoadDirectory, loaded)
    }),
  )
})
