import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Proposal } from '../src/contracts.ts'
import { Effect } from 'effect'
import { ImproveMessage, ImproveNoDeps, LoadProposals, RunReview } from '../src/ui/improve.ts'
import Island, { Improve } from '../src/ui/improve.ts'
import { SelfImproveOptions } from '../src/settings.ts'
import * as improveUi from '../src/ui-metadata.ts'

/**
 * The Improve panel (`plans/work/ui-parity.md` §4.15), the states around the rows themselves: the empty list, a failed
 * read, the review's answer, a proposal without proof, and the two instances of the panel (writing-plugins rule 7).
 * The decision rows — Fix with an agent, Dismiss with a reason, Apply only with a patch — are
 * `improve-decisions.effect.test.ts`.
 */

const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  id: 'p1',
  key: 'failure:fs.edit:EditError',
  target: 'test',
  title: 'Cover the retry path in fs.edit',
  rationale: 'Three threads hit the same EditError and every one retried by hand.',
  hits: 3,
  threads: 2,
  samples: ['fs.edit failed: ENOENT', 'fs.edit failed: ENOENT again'],
  evidence: ['e1', 'e2'],
  proof: { before: 'vitest run plugins/tools-core → 1 failed', after: 'vitest run plugins/tools-core → green' },
  patch: '*** Begin Patch\n*** End Patch\n',
  source: 'rules',
  model: null,
  status: 'open',
  resolution: null,
  createdAt: 1_766_000_000_000,
  updatedAt: 1_766_000_000_000,
  ...over,
})

const rule = (over: Partial<Proposal> = {}): Proposal => ({
  ...proposal(),
  id: 'p2',
  key: 'correction:messages.send:unwanted-change',
  target: 'agents-md',
  title: 'Amend the smallest-diff rule',
  samples: ['No, only the cause. Do not rewrite that file.'],
  evidence: ['e3'],
  proof: null,
  patch: null,
  ...over,
})

const twoProposals = ImproveMessage.Loaded({ proposals: [proposal(), rule()] })

const row = (id: string) => Locator.attr('data-proposal', id)
const inRow = (id: string, action: string) => Locator.inside(row(id), Locator.attr('data-proposal-action', action))

describe('Improve on Effect UI', () => {
  it.effect('scene: the open proposals are listed with one example each and their own actions', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ImproveNoDeps, {})
      s.resolve(LoadProposals, twoProposals)
        .expect(row('p1'))
        .toExist()
        .expect(Locator.attr('data-proposal-title', 'p1'))
        .toHaveText('Cover the retry path in fs.edit')
        // The quote, then how many more the finding holds: two neighbours in one wrapping line.
        .expect(Locator.attr('data-proposal-example', 'p1'))
        .toHaveText('“fs.edit failed: ENOENT”')
        .expect(Locator.attr('data-proposal-more', 'p1'))
        .toHaveText('1 more')
        .expect(Locator.attr('data-proposal-facts', 'p1'))
        .toHaveText('3 hits · 2 threads · rules')
        // One row's own controls: both offer Fix and Dismiss, so every assertion names the row it is in.
        .expect(inRow('p1', 'fix'))
        .toExist()
        .expect(inRow('p2', 'fix'))
        .toExist()
    }),
  )

  it.effect('scene: a proposal with no proof still starts a thread, and its evidence says nothing was kept', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ImproveNoDeps, {})
      s.resolve(LoadProposals, twoProposals).expect(row('p2')).toExist()
      // A rule or a correction has nothing to prove with a patch; it is still work an agent can do.
      assert.lengthOf(s.all(inRow('p2', 'apply')), 0)
      s.click(Locator.attr('data-proposal-more', 'p1'))
      s.expect(Locator.attr('data-proposal-proof-before', 'p1')).toHaveText('vitest run plugins/tools-core → 1 failed')
      s.expect(Locator.attr('data-proposal-proof-after', 'p1')).toHaveText('vitest run plugins/tools-core → green')
    }),
  )

  it.effect('scene: Run review asks for a review, and the proposals it raises join the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ImproveNoDeps, {})
      s.resolve(LoadProposals, twoProposals)
        .click(Locator.attr('data-action', 'review'))
        .resolve(
          RunReview,
          ImproveMessage.Reviewed({
            proposals: [
              proposal({
                id: 'p3',
                key: 'slow:tools.grep',
                target: 'plugin-fix',
                title: 'Cache the grep walk',
                samples: ['tools.grep took 41 s'],
                evidence: ['e9'],
              }),
            ],
            warnings: ['review.maxProposals reached: 2 keys wait for the next pass'],
          }),
        )
        .expect(row('p3'))
        .toExist()
        .expect(Locator.attr('id', 'improve-notice'))
        .toHaveText('1 new finding. review.maxProposals reached: 2 keys wait for the next pass')
    }),
  )

  it.effect('scene: no open proposal says where the next one comes from, and a failed read is an alert instead', () =>
    Effect.gen(function* () {
      const empty = yield* HtmlScene.make(ImproveNoDeps, {})
      empty
        .resolve(LoadProposals, ImproveMessage.Loaded({ proposals: [] }))
        .expect(Locator.attr('id', 'improve-empty'))
        .toHaveText('Nothing open. Run review to read the recorded friction again.')

      // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
      const failed = yield* HtmlScene.make(ImproveNoDeps, {})
      failed
        .resolve(LoadProposals, ImproveMessage.Failed({ message: 'OperationDenied: improve.proposals is not exposed by this server' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('OperationDenied: improve.proposals is not exposed by this server')
        .expect(Locator.attr('id', 'improve-empty'))
        .toBeAbsent()
    }),
  )
})

describe('the Improve panel is the self-improve plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(improveUi.improvePanel, { _tag: 'PanelKind', plugin: 'self-improve', id: 'improve', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(improveUi.improvePanel.source, { _tag: 'Island', module: '@notrecode/self-improve/ui/improve' })
    assert.deepStrictEqual(Object.keys(improveUi), ['improvePanel'], 'the findings list is no Settings section any more')
    assert.strictEqual(Island.component, Improve)
  })

  it('exposes the self-improve options as the built-in config, so Settings › Self-improve lists that form', () => {
    assert.deepStrictEqual(Object.keys(SelfImproveOptions.fields), [
      'collectors',
      'ignoreErrors',
      'ignoreSlow',
      'slowMs',
      'maxEvents',
      'recurring',
      'retroThread',
      'signalAdvice',
      'review',
      'retro',
    ])
  })

  it.effect('draws the shared panel page: the Improve header above its findings', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ImproveNoDeps, {})
      s.resolve(LoadProposals, twoProposals)
        .expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Improve')))
        .toExist()
        .expect(Locator.attr('id', 'improve-list'))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(ImproveNoDeps, {})
      const second = yield* HtmlScene.make(ImproveNoDeps, {})
      first.resolve(LoadProposals, ImproveMessage.Failed({ message: 'boom' }))
      second.resolve(LoadProposals, ImproveMessage.Loaded({ proposals: [] }))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.attr('id', 'improve-empty')).toBeAbsent()
      second.expect(Locator.attr('id', 'improve-empty')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
