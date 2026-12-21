// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { budgetPageCommands } from '@notrecode/budgets/ui-metadata'
import { fleetSwitchCommand } from '@notrecode/config/ui-metadata'
import type { PageCommand } from '@notrecode/runtime-contracts/ui'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Schema } from 'effect'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import {
  FocusInput,
  LoadTools,
  PaletteEvents,
  PaletteMessage,
  PaletteNoDeps,
  type PaletteProps,
  ReadRows,
  ReadScopes,
} from '../src/web/views/palette-component.ts'
import { loadedShellActions, loadShellActions, type PaletteContext } from '../src/web/views/palette.ts'
import { PaletteRows } from '../src/web/views/palette-rows.ts'

/**
 * A page command's rows read from a query (`PageCommand.rows`, R13-G): one palette row per row its answer holds, as a
 * `MentionSource` lists its rows. The palette reads the query only while open and only once a word typed starts one of
 * the command's keywords, once per open: the resting palette calls nothing for it.
 */

const context: PaletteContext = {
  threadId: '',
  followedThreadId: '',
  runId: '',
  busy: false,
  runFailed: false,
  pendingApproval: null,
  composerOpen: false,
  canSend: false,
  canAttach: false,
  enabledPlugins: [],
  pluginsLoaded: false,
}

const props = (seed: Partial<PaletteProps> = {}): PaletteProps => ({
  query: '',
  tool: '',
  error: '',
  context,
  object: null,
  objectOnly: false,
  sheet: false,
  capture: null,
  ...seed,
})

const decodeContribution = Schema.decodeUnknownSync(UiContribution)

/** The command as `ui.contributions` decodes it, so its id, input and rows are checked as the page's are. */
const pageCommandOf = (command: PageCommand | undefined): PageCommand => {
  const decoded = decodeContribution(command)
  if (decoded._tag !== 'PageCommand') throw new Error(`expected a PageCommand, got ${decoded._tag}`)
  return decoded
}

/** A fixture plugin's command: deploy one of the workspaces `fixture.workspaces` lists, those that are ready. */
const deployCommand = pageCommandOf({
  _tag: 'PageCommand',
  plugin: 'fixture',
  id: 'page.fixture.deploy',
  title: 'Deploy a workspace',
  description: 'Deploys the workspace `name`. Run only when the user asked.',
  input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  authority: 'human',
  run: { _tag: 'Operation', operation: 'fixture.deploy', input: { name: '{input.name}' } },
  rows: {
    operation: 'fixture.workspaces',
    input: { all: true },
    list: 'workspaces',
    when: 'ready',
    keywords: 'deploy ship workspace',
    label: ['Deploy {name}'],
    runWith: { name: '{name}' },
  },
})

const answer = {
  workspaces: [
    { name: 'alpha', ready: true },
    { name: 'beta', ready: false },
    { name: 'gamma', ready: true },
    { name: 'alpha', ready: true },
  ],
}

const noHits = (query: string) => PaletteMessage.ScopesFound({ query, read: { scopes: [], rows: {}, error: '', failures: {} } })

const pendingReads = (pending: ReadonlyArray<{ readonly command: { readonly name: string } }>) =>
  pending.filter(entry => entry.command.name === 'palette/ReadRows').length

const opened = (seed: Partial<PaletteProps> = {}) =>
  Effect.gen(function* () {
    yield* loadShellActions
    const s = yield* HtmlScene.make(PaletteNoDeps, props(seed))

    s.resolve(LoadTools, PaletteMessage.ToolsLoaded({ tools: [] }))
      .resolve(FocusInput, PaletteMessage.Focused())
      .resolve(ReadScopes, noHits(seed.query ?? ''))
    return s
  })

const withCommand = <A, E, R>(command: PageCommand, body: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => pageRegistry.registerPageCommand(command)),
    () => body,
    remove => Effect.sync(remove),
  )

const withFixture = <A, E, R>(body: Effect.Effect<A, E, R>) => withCommand(deployCommand, body)

describe('query-driven palette rows', () => {
  it.effect('the resting palette reads no row query and lists none of its rows', () =>
    withFixture(
      Effect.gen(function* () {
        const s = yield* opened()
        s.check(current => assert.equal(pendingReads(current.pending), 0, 'nothing is read at rest'))
        const deploy = (loadedShellActions() ?? []).find(action => action.name === 'fixture.deploy')
        assert.isUndefined(deploy?.rows?.read({ ...context, query: '' }), 'an empty query names no row query')
        // Even with an answer at hand, a query that names none of the keywords lists none of its rows.
        const rows = PaletteRows.rows({ query: '', context, actions: loadedShellActions() ?? [], queried: { 'fixture.deploy': answer } })
        assert.isFalse(rows.some(row => row.key.startsWith('action:fixture.deploy:')))
        s.type(Locator.attr('id', 'palette-input'), 'zzz')
        s.check(current => assert.equal(pendingReads(current.pending), 0, 'a query that names no keyword reads nothing'))
        s.resolve(ReadScopes, noHits(''))
      }),
    ),
  )

  it.effect('a matching query reads the query once and lists one row per ready result, which runs the command with it', () =>
    withFixture(
      Effect.gen(function* () {
        const s = yield* opened()
        const input = Locator.attr('id', 'palette-input')
        s.type(input, 'dep')
        s.expectHas(ReadRows.make({ name: 'fixture.deploy', operation: 'fixture.workspaces', input: { all: true } }))
        s.resolve(ReadRows, PaletteMessage.RowsRead({ name: 'fixture.deploy', answer }))
        // `beta` is not ready and the second `alpha` runs the same input: two rows.
        s.expect(Locator.attr('data-value', 'action:fixture.deploy:row:{"name":"alpha"}')).toHaveText('Deploy alphaCommand')
        s.expect(Locator.attr('data-value', 'action:fixture.deploy:row:{"name":"gamma"}')).toHaveText('Deploy gammaCommand')
        s.expect(Locator.attr('data-value', 'action:fixture.deploy:row:{"name":"beta"}')).toBeAbsent()
        // Narrowing the query reads nothing again and keeps the row whose words it starts.
        s.type(input, 'deploy gam')
        s.check(current => assert.equal(pendingReads(current.pending), 0, 'read once per open'))
        s.expect(Locator.attr('data-value', 'action:fixture.deploy:row:{"name":"alpha"}')).toBeAbsent()
        s.click(Locator.attr('data-value', 'action:fixture.deploy:row:{"name":"gamma"}')).emitted(
          PaletteEvents.Ran({ command: { id: 'page.fixture.deploy', input: { name: 'gamma' } } }),
        )
        s.resolve(ReadScopes, noHits(''))
      }),
    ),
  )

  it.effect('a command its plugin registers after the person typed reads its rows then', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.type(Locator.attr('id', 'palette-input'), 'deploy')
      s.check(current => assert.equal(pendingReads(current.pending), 0, 'no command declares rows yet'))
      yield* withFixture(
        Effect.sync(() =>
          s
            .subscription('commands', PaletteMessage.CommandsChanged())
            .expectHas(ReadRows.make({ name: 'fixture.deploy', operation: 'fixture.workspaces', input: { all: true } }))
            .resolve(ReadRows, PaletteMessage.RowsRead({ name: 'fixture.deploy', answer }))
            .expect(Locator.attr('data-value', 'action:fixture.deploy:row:{"name":"alpha"}'))
            .toHaveText('Deploy alphaCommand')
            .resolve(ReadScopes, noHits('')),
        ),
      )
    }),
  )

  it.effect('a command typed into the palette reads its rows at open', () =>
    withFixture(
      Effect.gen(function* () {
        const s = yield* opened({ query: 'ship' })
        s.expectHas(ReadRows.make({ name: 'fixture.deploy', operation: 'fixture.workspaces', input: { all: true } }))
        s.resolve(ReadRows, PaletteMessage.RowsRead({ name: 'fixture.deploy', answer }))
      }),
    ),
  )
})

describe("budgets' rows", () => {
  const resume = pageCommandOf(budgetPageCommands.find(command => command.id === 'page.budgets.resume'))

  it.effect('"resume" lists Resume runs held by <id> for each budget holding runs, which runs page.budgets.resume', () =>
    withCommand(
      resume,
      Effect.gen(function* () {
        const s = yield* opened()
        s.type(Locator.attr('id', 'palette-input'), 'resume')
        s.expectHas(ReadRows.make({ name: 'budgets.resume', operation: 'budgets.status', input: {} }))
        s.resolve(
          ReadRows,
          PaletteMessage.RowsRead({
            name: 'budgets.resume',
            answer: [
              { id: 'daily', held: [{ runId: 'r1', mode: 'paused', reason: 'spent', at: 1 }] },
              { id: 'weekly', held: [] },
            ],
          }),
        )
        s.expect(Locator.attr('data-value', 'action:budgets.resume:row:{"budgetId":"daily"}')).toHaveText('Resume runs held by dailyCommand')
        s.expect(Locator.attr('data-value', 'action:budgets.resume:row:{"budgetId":"weekly"}')).toBeAbsent()
        s.click(Locator.attr('data-value', 'action:budgets.resume:row:{"budgetId":"daily"}')).emitted(
          PaletteEvents.Ran({ command: { id: 'page.budgets.resume', input: { budgetId: 'daily' } } }),
        )
        s.resolve(ReadScopes, noHits(''))
      }),
    ),
  )
})

describe('the Fleet switch (dogfood 2026-12-05 evening #8)', () => {
  const turnOn = pageCommandOf(fleetSwitchCommand)
  const fleet = (enabled: boolean) => PaletteMessage.RowsRead({ name: 'config.fleeton', answer: { settings: [{ key: 'fleet.enabled', value: enabled }] } })

  it.effect('"fleet" lists Turn on Fleet while the coordinator is off, which runs page.config.fleeton', () =>
    withCommand(
      turnOn,
      Effect.gen(function* () {
        const s = yield* opened()
        s.type(Locator.attr('id', 'palette-input'), 'fleet')
        s.expectHas(ReadRows.make({ name: 'config.fleeton', operation: 'config.get', input: { key: 'fleet.enabled' } }))
        s.resolve(ReadRows, fleet(false))
        s.expect(Locator.attr('data-value', 'action:config.fleeton:row:{}')).toHaveText('Turn on FleetCommand')
        s.click(Locator.attr('data-value', 'action:config.fleeton:row:{}')).emitted(PaletteEvents.Ran({ command: { id: 'page.config.fleeton', input: {} } }))
        s.resolve(ReadScopes, noHits(''))
      }),
    ),
  )

  it.effect('lists nothing once Fleet is on', () =>
    withCommand(
      turnOn,
      Effect.gen(function* () {
        const s = yield* opened()
        s.type(Locator.attr('id', 'palette-input'), 'machines')
        s.resolve(ReadRows, fleet(true))
        s.expect(Locator.attr('data-value', 'action:config.fleeton:row:{}')).toBeAbsent()
        s.resolve(ReadScopes, noHits(''))
      }),
    ),
  )

  it('turns it on through config.set, a write only a person runs', () => {
    assert.deepStrictEqual(turnOn.run, { _tag: 'Operation', operation: 'config.set', input: { key: 'fleet.enabled', value: true } })
    assert.strictEqual(turnOn.authority, 'human')
  })
})
