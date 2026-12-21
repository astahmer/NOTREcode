import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Layer, Schema } from 'effect'
import type { Proposal } from '../src/contracts.ts'
import { compositionsPlugin } from '../src/index.ts'
import { Approve, CompositionsMessage, CompositionsNoDeps, LoadHistory, LoadProposals, Reject, Rollback, ShowDiff } from '../src/ui/compositions.ts'

/**
 * The Compositions panel (`plans/work/plugin-ui.md` §7): the compositions plugin declares a panel kind, an Effect UI
 * island, so the palette opens it without the page paying for the panel's code until it is drawn. COMPARISON's
 * "operations are configurable by data" is otherwise invisible in the web: the panel lists proposals, shows one with
 * its field diff, lets a person approve or reject it, lists the stored versions and rolls one back.
 *
 * Approve and reject are a person's decisions (golden rule 12): the panel draws them for the participant the page's
 * connection was authenticated as, draws no decision control for an agent, and the plugin's own guard refuses a call
 * that skips the UI (`compositions.test.ts`).
 */

const greet = defineOperation({ id: 'greet', kind: 'query', input: Schema.Struct({ name: Schema.String }), output: Schema.String })

/** The plugin a composition rearranges: one implementation, one finalizer and one guard, so a rule can move. */
const greeter = definePlugin({
  id: 'greeter',
  version: '1',
  operations: [greet],
  setup: Effect.succeed([
    contribute(greet).impl({ name: 'impl', strength: 'default', run: input => Effect.succeed(`hi ${input.name}`) }),
    contribute(greet).finalize({ name: 'tag-a', map: output => Effect.succeed(`${output}[a]`) }),
    contribute(greet).admit({ name: 'no-mallory', guard: input => Effect.succeed(input.name === 'mallory' ? Verdict.deny('not mallory') : Verdict.allow) }),
  ]),
})

const services = Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: ':memory:' }))

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'compositions-ui-' })
  const kernel = yield* makeKernel([greeter, compositionsPlugin({ home, project: null }), uiHostPlugin()], { arrangers: ['compositions'] })

  return { kernel, home }
})

describe('Compositions panel', () => {
  it.live('the compositions plugin contributes two panel kinds, each drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const { kernel } = yield* setup
      const entries = yield* kernel.invoke(uiContributions, {})
      const panels = entries.flatMap(entry => (entry._tag === 'PanelKind' && entry.plugin === 'compositions' ? [entry] : []))
      assert.deepStrictEqual(
        panels.map(panel => [panel.id, panel.title, panel.multiple ?? true, panel.source._tag, panel.source._tag === 'Island' ? panel.source.module : '']),
        [
          ['compositions.operations', 'Operations', false, 'Island', '@notrecode/compositions/ui/operations'],
          ['compositions', 'Compositions', true, 'Island', '@notrecode/compositions/ui/compositions'],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})

/** A plan as `operations.explain` reports it, reduced to what a review compares: one implementation here. */
const plan = (winner: string) => ({
  winner,
  steps: [{ contribution: 'greeter/impl', phase: 'impl', placedBy: ['declared'] }],
  skipped: [],
})

/** One proposal as `compositions.proposals` answers it: every field, so a row draws from the contract. */
const proposal = (id: string, over: Partial<Proposal> = {}): Proposal => ({
  id,
  status: 'pending',
  reason: 'tag a is noise',
  author: 'agent:reviewer',
  createdAt: 1_700_000_000_000,
  baseVersion: null,
  changes: [{ contribution: 'greeter/tag-a', enabled: false, reason: 'noise' }],
  preview: [{ operation: 'greet', before: plan('greeter/impl'), after: plan('greeter/impl') }],
  diff: [{ path: 'contributions.greeter/tag-a.enabled', before: true, after: false }],
  ...over,
})

/** One stored version as `compositions.history` lists it. */
const version = (at: number, message: string) => ({ version: at, author: 'human:alice', message, createdAt: 1_700_000_000_000 + at, rules: at })

const loadedProposals = (rows: ReadonlyArray<Proposal>, canDecide: boolean) => CompositionsMessage.Loaded({ proposals: [...rows], canDecide })

const loadedHistory = (active: number | null, versions: ReadonlyArray<ReturnType<typeof version>>) =>
  CompositionsMessage.LoadedHistory({ active, versions: [...versions] })

const inVersion = (at: number, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-version', String(at)), locator)

describe('Compositions on Effect UI', () => {
  it.effect('scene: a pending proposal opens with its field diff and the operations it re-plans', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CompositionsNoDeps, {})
      s.resolve(LoadProposals, loadedProposals([proposal('pr_1')], true))
        .resolve(LoadHistory, loadedHistory(null, []))
        .expect(Locator.attr('data-proposal', 'pr_1'))
        .toExist()
        .expect(Locator.attr('data-proposal-status', 'pending'))
        .toExist()
        // The proposal a person came for opens itself: its diff and its re-plan are drawn without another press.
        .expect(Locator.attr('data-proposal-diff', 'pr_1'))
        .toExist()
        .expect(Locator.attr('data-changes', 'pr_1'))
        .toHaveText(/contributions\.greeter\/tag-a\.enabled: true → false/)
        .expect(Locator.attr('data-proposal-operations', 'pr_1'))
        .toHaveText('It re-plans greet.')
        .expect(Locator.attr('id', 'compositions-proposals-empty'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'compositions-history-empty'))
        .toExist()
    }),
  )

  it.effect('scene: Approve invokes once, with the exact proposal id', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CompositionsNoDeps, {})
      s.resolve(LoadProposals, loadedProposals([proposal('pr_1'), proposal('pr_2')], true))
        .resolve(LoadHistory, loadedHistory(3, [version(3, 'the running composition')]))
        .click(Locator.attr('data-action', 'approve'))
        .expectExact(Approve.make({ id: 'pr_1' }))
        .resolve(Approve, CompositionsMessage.Approved({ id: 'pr_1', version: 4 }))
        .expect(Locator.attr('id', 'compositions-notice'))
        .toHaveText('Approved pr_1: composition v4 is active.')
        // The panel reloads both reads, so the decided proposal and the new version show at once.
        .resolve(LoadProposals, loadedProposals([proposal('pr_1', { status: 'approved', decidedBy: 'human:alice', appliedVersion: 4 })], true))
        .resolve(LoadHistory, loadedHistory(4, [version(4, 'proposal pr_1: tag a is noise')]))
        .expect(Locator.attr('data-proposal-status', 'approved'))
        .toExist()
        .expect(Locator.attr('data-version', '4'))
        .toExist()
    }),
  )

  it.effect('scene: a reject writes nothing and says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CompositionsNoDeps, {})
      s.resolve(LoadProposals, loadedProposals([proposal('pr_1')], true))
        .resolve(LoadHistory, loadedHistory(null, []))
        .click(Locator.attr('data-action', 'reject'))
        .expectExact(Reject.make({ id: 'pr_1' }))
        .resolve(Reject, CompositionsMessage.Rejected({ id: 'pr_1' }))
        .expect(Locator.attr('id', 'compositions-notice'))
        .toHaveText('Rejected pr_1: nothing was applied.')
        .resolve(LoadProposals, loadedProposals([proposal('pr_1', { status: 'rejected', decidedBy: 'human:alice' })], true))
        .expect(Locator.attr('data-proposal-status', 'rejected'))
        .toExist()
    }),
  )

  it.effect('scene: an agent principal sees the proposal and its diff but no decision control', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CompositionsNoDeps, {})
      s.resolve(LoadProposals, loadedProposals([proposal('pr_1')], false))
        .resolve(LoadHistory, loadedHistory(null, []))
        .expect(Locator.attr('data-proposal-diff', 'pr_1'))
        .toExist()
        .expect(Locator.attr('data-action', 'approve'))
        .toBeAbsent()
        .expect(Locator.attr('data-action', 'reject'))
        .toBeAbsent()
        // Never a dead end: the note names the one command that decides it.
        .expect(Locator.attr('data-decide-note', 'pr_1'))
        .toHaveText(/Only a person may decide this.*notre compositions approve pr_1 --yes/)
    }),
  )

  it.effect('scene: a version shows what restoring it changes, and only the confirmation rolls it back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CompositionsNoDeps, {})
      s.resolve(LoadProposals, loadedProposals([], true))
        .resolve(LoadHistory, loadedHistory(2, [version(2, 'tag a off'), version(1, 'tag a on'), version(0, 'the empty composition')]))
        .expect(Locator.attr('data-version'))
        .toHaveCount(3)
        .expect(Locator.attr('data-version-active', 'true'))
        .toHaveText(/v2 · active/)
        .click(inVersion(1, Locator.attr('data-version-action', 'diff')))
        .expectExact(ShowDiff.make({ from: 2, to: 1 }))
        .resolve(
          ShowDiff,
          CompositionsMessage.LoadedDiff({ from: 2, to: 1, changes: [{ path: 'contributions.greeter/tag-a.enabled', before: false, after: true }] }),
        )
        .expect(Locator.attr('data-version-diff', '1'))
        .toExist()
        .expect(Locator.attr('data-changes', '1'))
        .toHaveText(/contributions\.greeter\/tag-a\.enabled: false → true/)
        .click(inVersion(1, Locator.attr('data-version-action', 'rollback')))
        // The confirmation is the only path to the call: asking for it invokes nothing.
        .expect(Locator.attr('data-confirm-rollback', '1'))
        .toExist()
        .expectNone()
        .click(Locator.attr('data-action', 'confirm-rollback'))
        .expectExact(Rollback.make({ version: 1 }))
        .resolve(Rollback, CompositionsMessage.RolledBack({ version: 3, restored: 1 }))
        .expect(Locator.attr('id', 'compositions-notice'))
        .toHaveText('Restored v1 as v3.')
        .expect(Locator.attr('data-confirm-rollback', '1'))
        .toBeAbsent()
        // Both reads reload: the restored version is the active one, and its rollback button is disabled.
        .resolve(LoadProposals, loadedProposals([], true))
        .resolve(LoadHistory, loadedHistory(3, [version(3, 'rollback to v1'), version(2, 'tag a off')]))
        .expect(Locator.attr('data-version-active', 'true'))
        .toHaveText(/v3 · active/)
    }),
  )

  it.effect('scene: two panels keep their own open proposal, so one moves without the other', () =>
    Effect.gen(function* () {
      const rows = [proposal('pr_1'), proposal('pr_2')]
      const first = yield* HtmlScene.make(CompositionsNoDeps, {})
      const second = yield* HtmlScene.make(CompositionsNoDeps, {})
      first
        .resolve(LoadProposals, loadedProposals(rows, true))
        .resolve(LoadHistory, loadedHistory(null, []))
        .expect(Locator.attr('data-proposal-diff', 'pr_1'))
        .toExist()
        .click(Locator.attr('data-proposal-open', 'pr_2'))
        .expect(Locator.attr('data-proposal-diff', 'pr_2'))
        .toExist()
        .expect(Locator.attr('data-proposal-diff', 'pr_1'))
        .toBeAbsent()
      second
        .resolve(LoadProposals, loadedProposals(rows, true))
        .resolve(LoadHistory, loadedHistory(null, []))
        .expect(Locator.attr('data-proposal-diff', 'pr_1'))
        .toExist()
      // The first panel still holds its own selection: a second instance changes nothing of it.
      first.expect(Locator.attr('data-proposal-diff', 'pr_2')).toExist()
    }),
  )
})
