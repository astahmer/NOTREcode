import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect } from 'effect'
import { makeApprovalGrants } from '../src/approval-grants.ts'
import { type AllowedChange, approvalsAllowed, approvalsTakeBack, rightsOperations, type StandingAnswer } from '../src/rights-contracts.ts'
import { rightsContributions } from '../src/rights.ts'
import rightsIsland, { AskTakeBack, LoadRights, Rights, RightsMessage, RightsNoDeps, TakeBack } from '../src/ui/rights.ts'

/** Rights and changes: what a person allowed agents, and the one way back, which is a person's too. */

const at = Date.UTC(2026, 11, 26, 12, 0, 0)
const thread = { id: 'thread-1', title: 'Fix the login test' }

const change = (over: Partial<AllowedChange> = {}): AllowedChange => ({
  id: 'c1',
  title: 'Use the preset Reviewer in this thread',
  rows: [{ label: 'Preset', now: 'Default', after: 'Reviewer' }],
  askedBy: 'agent:default',
  approvedBy: 'human:local',
  at,
  takenBackAt: null,
  canTakeBack: true,
  thread,
  onlyThread: null,
  ...over,
})
const answer: StandingAnswer = { id: 'answer-1', call: 'shell.run', agent: 'codex', approvedBy: 'human:local', at, thread }

const row = (id: string) => Locator.attr('data-rights-change', id)
const takeBack = (id: string) => Locator.attr('data-rights-take-back', id)
const opened = Effect.map(HtmlScene.make(RightsNoDeps, {}), s =>
  s.resolve(LoadRights, RightsMessage.Loaded({ changes: [change(), change({ id: 'c2', canTakeBack: false, takenBackAt: at })], standing: [answer] })),
)

describe('the Rights and changes panel', () => {
  it('is drawn by its own island', () => {
    assert.strictEqual(rightsIsland.component, Rights)
  })

  it.effect('scene: shows what each change replaced, and offers no second way back for one taken back', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.expect(row('c1'))
        .toHaveText(/Reviewer in this thread[\s\S]*Asked by agent default in Fix the login test[\s\S]*Preset[\s\S]*Default → Reviewer/)
        .expect(takeBack('c2'))
        .toBeAbsent()
        .expect(Locator.attr('data-rights-taken-back', 'c2'))
        .toExist()
        .expect(Locator.attr('data-rights-answer', 'answer-1'))
        .toHaveText(/shell\.run[\s\S]*codex/)
    }),
  )

  it.effect('scene: a long value shows its start and how much there is, and holds the whole text', () =>
    Effect.gen(function* () {
      const long = 'You are reviewing, not building. '.repeat(12)
      const s = yield* Effect.map(HtmlScene.make(RightsNoDeps, {}), each =>
        each.resolve(LoadRights, RightsMessage.Loaded({ changes: [change({ rows: [{ label: 'Role prompt', now: 'None', after: long }] })], standing: [] })),
      )
      s.expect(Locator.attr('data-long-value', '')).toHaveText(new RegExp(`…[\\s\\S]*Show all ${long.length} characters[\\s\\S]*${long.trim()}`))
    }),
  )

  it.effect('scene: a change of many things shows the first and says how many more there are', () =>
    Effect.gen(function* () {
      const rows = ['Preset', 'Tools', 'Model', 'Limit'].map(label => ({ label, now: 'None', after: `New ${label}` }))
      const s = yield* Effect.map(HtmlScene.make(RightsNoDeps, {}), each =>
        each.resolve(LoadRights, RightsMessage.Loaded({ changes: [change({ rows }), change({ id: 'c2', rows: rows.slice(0, 3) })], standing: [] })),
      )
      s.expect(Locator.attr('data-rights-more', 'c1')).toHaveText(/^2 more: Model, Limit[\s\S]*New Model[\s\S]*New Limit/)
      s.expect(Locator.attr('data-rights-more', 'c2')).toBeAbsent()
    }),
  )

  it.effect('scene: Take back asks first, then reads the list again', () =>
    Effect.gen(function* () {
      const s = yield* opened
      s.click(takeBack('c1'))
        .expectExact(AskTakeBack.make({ id: 'c1', what: 'change', title: change().title }))
        .resolve(AskTakeBack, RightsMessage.ConfirmedTakeBack({ id: 'c1' }))
        .expectExact(TakeBack.make({ id: 'c1' }))
        .resolve(TakeBack, RightsMessage.TakenBack({ what: 'change', title: change().title }))
        .resolve(LoadRights, RightsMessage.Loaded({ changes: [change({ canTakeBack: false, takenBackAt: at })], standing: [] }))
        .expect(Locator.attr('data-rights-notice', ''))
        .toExist()
        .expect(takeBack('c1'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failed read says so and never claims nothing is allowed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(RightsNoDeps, {})
      s.expect(Locator.attr('data-rights-empty', ''))
        .toBeAbsent()
        .resolve(LoadRights, RightsMessage.Failed({ message: 'could not be read' }))
        .expect(Locator.attr('id', 'rights-error'))
        .toExist()
        .expect(Locator.attr('data-rights-empty', ''))
        .toBeAbsent()
    }),
  )

  // Writing-plugins rule 7.
  it.effect('two instances keep their own state', () =>
    Effect.gen(function* () {
      const first = yield* opened
      const second = yield* opened
      first.click(Locator.attr('data-rights-refresh', '')).resolve(LoadRights, RightsMessage.Loaded({ changes: [], standing: [] }))
      first.expect(row('c1')).toBeAbsent().expect(Locator.attr('data-rights-empty', '')).toExist()
      second.expect(row('c1')).toExist()
    }),
  )
})

describe('approvals.allowed and approvals.takeBack', () => {
  it.effect('list the answers that still hold, and only a person ends one', () =>
    Effect.gen(function* () {
      const grants = yield* makeApprovalGrants
      const byLoop = ['thread-1', 'notes.add', 'human:local'].join('\u0000')
      const byCli = ['thread-1', 'codex', 'shell', 'human:local'].join('\u0000')
      yield* grants.keep(byLoop, 'human:local')
      yield* grants.keep(byCli, 'human:local')
      // A change a person refused allows nothing.
      yield* grants.keep(['change refused', 'thread-1', 'preset', 'x'].join('\u0000'), 'human:local')
      const kernel = yield* makeKernel([
        personOnlyPlugin,
        definePlugin({ id: 'rights', version: '1', operations: [...rightsOperations], setup: rightsContributions }),
      ])

      const { standing, changes } = yield* kernel.invoke(approvalsAllowed, {})
      assert.deepStrictEqual(changes, [])
      assert.sameDeepMembers(
        standing.map(({ call, agent: named }) => ({ call, agent: named })),
        [
          { call: 'notes.add', agent: null },
          { call: 'shell', agent: 'codex' },
        ],
      )

      const id = standing.find(each => each.call === 'shell')?.id ?? ''
      const refused = yield* kernel.invoke(approvalsTakeBack, { id }).pipe(withInvocation(agent('agent:default')), Effect.flip)
      assert.strictEqual(refused._tag, 'OperationDenied')
      assert.strictEqual(yield* grants.find(byCli), 'human:local')

      const signedIn = (...may: ReadonlyArray<string>) =>
        kernel.invoke(approvalsTakeBack, { id }).pipe(withInvocation(human('local')), Effect.provideService(CallerGrant, new Set(may)))
      assert.include(JSON.stringify(yield* Effect.flip(signedIn('approvals.takeBack'))), 'cannot answer approvals')
      assert.strictEqual(yield* grants.find(byCli), 'human:local')

      yield* signedIn('approvals.takeBack', 'runs.approve')
      assert.isUndefined(yield* grants.find(byCli))
      assert.strictEqual(yield* grants.find(byLoop), 'human:local')
    }).pipe(Effect.scoped, Effect.provide(SqlitePlatform.node({ filename: ':memory:' }))),
  )
})
