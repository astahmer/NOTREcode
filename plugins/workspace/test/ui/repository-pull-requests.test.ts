import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pageOperations, pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import { Effect, Option } from 'effect'
import { workspacePlugin } from '../../src/index.ts'
import type { PullRequestCheck, PullRequestFile, PullRequestMerge, PullRequestRow } from '../../src/repository-pull-request-contracts.ts'
import { vcsPullRequestMerge, vcsPullRequestOverview } from '../../src/repository-pull-request-contracts.ts'
import {
  LoadPullRequestDetail,
  LoadPullRequestPicture,
  MergePullRequest,
  ReadPullRequestOpening,
  RepositoryPullRequestMessage,
  RepositoryPullRequestNoDeps,
} from '../../src/ui/repository-pull-request.ts'
import { LoadPullRequests, pullRequestsUrl, RepositoryPullRequestsMessage, RepositoryPullRequestsNoDeps } from '../../src/ui/repository-pull-requests.ts'
import { PullRequestUi } from '../../src/ui/pull-request-shared.ts'
import { initRepo, services } from '../harness.ts'

/**
 * The repository's pull requests tab and one pull request's detail panel: the filter and rows of a repository, the
 * refusal a missing token gives with its own next step and a copy button, a row that opens the detail panel, unknown
 * checks and unknown line counts that never read as none, last known rows kept with their age while a read fails, and
 * two detail panels that keep their own data.
 */

const root = '/work/potager'
const now = 1_800_000_000_000
const minute = 60_000
const configCommand = ['notre', 'config', 'set', 'workspace.pullRequests.github.secret', 'secret:GITHUB'].join(' ')

const rowOf = (fields: Partial<PullRequestRow> & Pick<PullRequestRow, 'number' | 'state' | 'title'>): PullRequestRow => ({
  url: `https://github.com/example/potager/pull/${fields.number}`,
  draft: false,
  author: 'Claude Work',
  head: 'cart-tax',
  base: 'main',
  headCommit: `head-${fields.number}`,
  mergeCommit: null,
  additions: 22,
  deletions: 4,
  checks: 'passing',
  failingChecks: [],
  reviewDecision: 'REVIEW_REQUIRED',
  updatedAt: now - 4 * minute,
  mergedAt: fields.state === 'merged' ? now - minute : null,
  ...fields,
})

const loaded = (rows: ReadonlyArray<PullRequestRow>, readAt = now - minute) =>
  RepositoryPullRequestsMessage.Loaded({ root, slug: 'example/potager', readAt, now, state: 'open', rows: [...rows] })

const openedTab = (message: typeof RepositoryPullRequestsMessage.Type = loaded([])) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(RepositoryPullRequestsNoDeps, {})
    s.expectExact(pullRequestsUrl.reading).resolve(pullRequestsUrl.reading, pullRequestsUrl.defaults)
    s.expectExact(LoadPullRequests.make({ state: 'open' }))

    return s.resolve(LoadPullRequests, message)
  })

const refusedTab = () =>
  Effect.gen(function* () {
    const repo = yield* initRepo
    yield* repo.jj.text(['git', 'remote', 'add', 'origin', 'git@github.com:example/potager.git'], { cwd: repo.root })
    const kernel = yield* makeKernel([workspacePlugin(), toolsCorePlugin()])
    const refused = yield* Effect.result(kernel.invoke(vcsPullRequestOverview, { root: repo.root, state: 'open' })).pipe(withInvocation(human('alice')))
    if (refused._tag !== 'Failure') assert.fail('an installation without a token must refuse the pull request list')
    const message = refused.failure.message ?? ''
    const hint = refused.failure.hint ?? ''
    assert.include(hint, configCommand)

    return yield* openedTab(RepositoryPullRequestsMessage.Refused({ root: repo.root, state: 'open', message, hint, now }))
  })

describe('Repository pull requests tab', () => {
  it.effect('scene: without a token the refusal names its own config command and offers a copy button, never zero pull requests', () =>
    Effect.gen(function* () {
      const s = yield* refusedTab()
      s.expect(Locator.attr('data-refusal')).toHaveText(/Pull requests need a GitHub token/)
      s.expect(Locator.attr('data-refusal-hint')).toHaveText(/workspace\.pullRequests\.github\.secret secret:GITHUB/)
      s.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', /workspace\.pullRequests\.github\.secret secret:GITHUB/)
      s.expect(Locator.attr('data-pr-empty')).toBeAbsent()
      s.expect(Locator.text('0 pull requests')).toBeAbsent()
    }).pipe(Effect.provide(services)),
  )

  it.effect('the refusal of a folder without a remote keeps its reason, which is what makes it a note', () =>
    Effect.gen(function* () {
      const repo = yield* initRepo
      const kernel = yield* makeKernel([workspacePlugin(), toolsCorePlugin()])
      const refused = yield* Effect.result(kernel.invoke(vcsPullRequestOverview, { root: repo.root, state: 'open' })).pipe(withInvocation(human('alice')))
      if (refused._tag !== 'Failure') assert.fail('a folder without a remote must refuse the pull request list')
      assert.strictEqual(Option.getOrUndefined(PullRequestUi.refusalOf(refused.failure))?.reason, 'noRemote')
    }).pipe(Effect.provide(services)),
  )

  it.effect('scene: a folder without a remote is said as a note, while a failed read is an alert', () =>
    Effect.gen(function* () {
      const refused = { root, state: 'open', message: 'No origin remote', hint: 'Add one, then read again.', now } as const
      const missing = yield* openedTab(RepositoryPullRequestsMessage.Refused({ ...refused, quiet: true }))
      missing.expect(Locator.attr('data-refusal')).toHaveAttribute('role', 'note')
      const failed = yield* openedTab(RepositoryPullRequestsMessage.Refused(refused))
      failed.expect(Locator.attr('data-refusal')).toHaveAttribute('role', 'alert')
    }),
  )

  it.effect('scene: rows show number, title, author, age, lines and checks, and a row opens the detail panel', () =>
    Effect.gen(function* () {
      const open = rowOf({ number: 42, state: 'open', title: 'Count tax once in the cart' })
      const s = yield* openedTab(loaded([open]))
      s.expect(Locator.attr('data-pr-row', '42')).toExist()
      s.expect(Locator.attr('data-pr-row', '42')).toHaveText(/Count tax once in the cart/)
      s.expect(Locator.attr('data-pr-number', '42')).toHaveText('#42')
      s.expect(Locator.attr('data-pr-author', '42')).toHaveText(/Claude Work/)
      s.expect(Locator.attr('data-pr-age', '42')).toHaveText(/4m ago/)
      s.expect(Locator.attr('data-pr-lines', '42')).toHaveText(/\+22 −4/)
      s.expect(Locator.attr('data-pr-checks', '42')).toHaveAttribute('data-state', 'passing')
      s.expect(Locator.attr('data-pr-checks-text', '42')).toHaveText(/Checks pass, review required/)
      s.click(Locator.attr('data-pr-row', '42')).emitted(IslandEvents.OpenPanel({ kind: 'repository-pull-request', params: { root, number: '42' } }))
    }),
  )

  it.effect('scene: unknown checks and null line counts read as unknown, never as none or zero', () =>
    Effect.gen(function* () {
      const gitlab = rowOf({
        number: 7,
        state: 'open',
        title: 'GitLab change',
        additions: null,
        deletions: null,
        checks: 'unknown',
        author: null,
        reviewDecision: null,
      })
      const s = yield* openedTab(loaded([gitlab]))
      s.expect(Locator.attr('data-pr-checks', '7')).toHaveAttribute('data-state', 'unknown')
      s.expect(Locator.attr('data-pr-checks-text', '7')).toHaveText(/checks unknown/i)
      s.expect(Locator.attr('data-pr-lines', '7')).toHaveText(/lines unknown/i)
      s.expect(Locator.text('0 pull requests')).toBeAbsent()
    }),
  )

  it.effect('the open rows stay when only the merged ones could not be read, and the page says which are missing', () =>
    Effect.gen(function* () {
      const open = rowOf({ number: 42, state: 'open', title: 'Count tax once in the cart' })
      const kernel = yield* SceneKernel.make({
        scene: 'pull-requests-merged-unread',
        fixtures: [
          {
            operation: 'vcs.pullRequest.overview',
            input: { root, state: 'open' },
            reply: { ok: true, output: { root, slug: 'example/potager', readAt: now, rows: [open] } },
          },
          {
            operation: 'vcs.pullRequest.overview',
            input: { root, state: 'closed' },
            reply: { ok: false, error: 'The forge did not answer.' },
          },
        ],
      })
      // SAFETY: the command type names the page framework; this command reads only the kernel client and the island's params.
      const read = LoadPullRequests.use(run => run({ state: 'open' })) as Effect.Effect<typeof RepositoryPullRequestsMessage.Type, never, LoadPullRequests>
      const message = yield* read.pipe(
        Effect.provide(LoadPullRequests.layer),
        Effect.provideService(KernelClient, KernelClient.of(kernel.client)),
        Effect.provideService(IslandParams, IslandParams.of({ project: root })),
      )
      const s = yield* openedTab(message)
      s.expect(Locator.attr('data-pr-row', '42')).toExist()
      s.expect(Locator.attr('data-refusal-message')).toHaveText(/Merged pull requests could not be read\..*The forge did not answer/)
    }),
  )

  it.effect('scene: merged rows sit under their own section, and the filter picks the state the operation reads', () =>
    Effect.gen(function* () {
      const open = rowOf({ number: 42, state: 'open', title: 'Count tax once in the cart' })
      const merged = rowOf({ number: 38, state: 'merged', title: 'Resize product photos on upload', mergedAt: now - minute })
      const s = yield* openedTab(loaded([open, merged]))
      s.expect(Locator.attr('data-pr-section', 'open')).toExist()
      s.expect(Locator.attr('data-pr-section', 'merged')).toHaveText(/Merged/)
      s.expect(Locator.attr('data-pr-row', '38')).toExist()
      s.click(Locator.attr('data-pr-state', 'closed'))
      s.expectExact(pullRequestsUrl.save({ filter: 'closed' }, 'push'), LoadPullRequests.make({ state: 'closed' })).resolve(pullRequestsUrl.writing, undefined)
      s.resolve(LoadPullRequests, RepositoryPullRequestsMessage.Loaded({ root, slug: 'example/potager', readAt: now, now, state: 'closed', rows: [merged] }))
      s.expect(Locator.attr('data-pr-row', '42')).toBeAbsent()
      s.expect(Locator.attr('data-pr-row', '38')).toExist()
    }),
  )

  it.effect('scene: last known rows stay with their age while a read runs or fails', () =>
    Effect.gen(function* () {
      const open = rowOf({ number: 42, state: 'open', title: 'Count tax once in the cart' })
      const s = yield* openedTab(loaded([open], now - 2 * minute))
      s.expect(Locator.attr('data-pr-read-age')).toHaveText(/2m ago/)
      s.click(Locator.attr('data-pr-refresh'))
      s.expectExact(LoadPullRequests.make({ state: 'open' }))
      s.expect(Locator.attr('data-pr-row', '42')).toExist()
      s.expect(Locator.attr('data-pr-read-age')).toHaveText(/2m ago/)
      s.resolve(
        LoadPullRequests,
        RepositoryPullRequestsMessage.Refused({
          root,
          state: 'open',
          message: 'GitHub refused the pull request query.',
          hint: 'Check the token, then retry.',
          now,
        }),
      )
      s.expect(Locator.attr('data-pr-row', '42')).toExist()
      s.expect(Locator.attr('data-pr-read-age')).toHaveText(/2m ago/)
      s.expect(Locator.attr('data-refusal')).toExist()
    }),
  )

  it.effect('scene: an empty successful read names its filter, never zero pull requests', () =>
    Effect.gen(function* () {
      const s = yield* openedTab(loaded([]))
      s.expect(Locator.attr('data-pr-empty')).toHaveText(/No open pull requests/)
      s.expect(Locator.text('0 pull requests')).toBeAbsent()
    }),
  )
})

const check = (fields: Partial<PullRequestCheck> & Pick<PullRequestCheck, 'name' | 'state'>): PullRequestCheck => ({
  startedAt: now - 41_000,
  completedAt: now,
  url: null,
  ...fields,
})

const file = (fields: Partial<PullRequestFile> & Pick<PullRequestFile, 'path' | 'status'>): PullRequestFile => ({
  additions: 3,
  deletions: 2,
  ...fields,
})

const ready: PullRequestMerge = { state: 'ready', reason: null, methods: ['squash', 'merge'] }

const detailOf = (fields: Partial<PullRequestRow> & Pick<PullRequestRow, 'number' | 'state' | 'title'>, merge: PullRequestMerge | null = ready) => {
  const row = rowOf(fields)
  return RepositoryPullRequestMessage.Loaded({
    root,
    number: row.number,
    row,
    body: 'Each line already had its tax and the total added it again. Tax now has its own line.',
    files: [
      file({ path: 'src/cart/cart-total.ts', status: 'modified' }),
      file({ path: 'test/cart-total.test.ts', status: 'added', additions: 14, deletions: 0 }),
    ],
    filesCapped: false,
    checks: [
      check({ name: 'Unit tests', state: 'passing', startedAt: now - 41_000, completedAt: now }),
      check({ name: 'Type check', state: 'passing', startedAt: now - 18_000, completedAt: now }),
      check({ name: 'Build', state: 'passing', startedAt: null, completedAt: null }),
    ],
    merge,
    now,
  })
}

const cartTax = { number: 42, state: 'open', title: 'Count tax once in the cart' } as const

/** The operations the page's plugins serve, for one test. */
const serving = (ids: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.sync(() => pageOperations.provide(new Set(ids))),
    () => Effect.sync(() => pageOperations.provide(null)),
  )

const currentRowNumber = (row: { readonly number: number } | null): number | null => row?.number ?? null

const openedDetail = (fields: { root?: string; number?: string } = { root, number: '42' }) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(RepositoryPullRequestNoDeps, {})
    s.expectExact(ReadPullRequestOpening.make())
    s.resolve(ReadPullRequestOpening, RepositoryPullRequestMessage.Opened({ root: fields.root ?? '', number: fields.number ?? '' }))

    return s
  })

describe('Pull request detail panel', () => {
  it.effect('scene: a pull request shows branches, author, body, checks with durations, files and its GitHub link', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      s.expectExact(LoadPullRequestDetail.make({ root, number: 42 }))
      s.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      s.expect(Locator.attr('data-pull-request-detail-number')).toHaveText('#42')
      s.expect(Locator.attr('data-panel-title')).toHaveText('Count tax once in the cart')
      s.expect(Locator.attr('data-pull-request-detail-branches')).toHaveText(/cart-tax into main/)
      s.expect(Locator.attr('data-pull-request-detail-author')).toHaveText(/Claude Work/)
      s.expect(Locator.attr('data-pull-request-detail-body')).toHaveText(/Each line already had its tax/)
      s.expect(Locator.attr('data-pull-request-check', 'Unit tests')).toHaveText(/Unit tests.*41s/s)
      s.expect(Locator.attr('data-pull-request-check', 'Build')).toHaveText(/Build.*duration unknown/s)
      s.expect(Locator.attr('data-pull-request-file', 'src/cart/cart-total.ts')).toHaveText(/\+3.*−2/s)
      s.expect(Locator.attr('data-pull-request-link')).toHaveAttribute('href', 'https://github.com/example/potager/pull/42')
      s.expect(Locator.attr('data-pull-request-link')).toHaveText('Open on github.com')
    }),
  )

  it.effect('scene: the description is Markdown, not its source, and a phone goes back to the page it came from', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      const detail = detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' })
      s.resolve(LoadPullRequestDetail, { ...detail, body: '## Why\n\n- `cartTotal` counts once' })
      s.expect(Locator.inside(Locator.attr('data-pull-request-detail-body'), Locator.tag('li'))).toHaveText('cartTotal counts once')
      s.click(Locator.attr('data-pull-request-back')).emitted(IslandEvents.RunCommand({ command: 'history.back', input: {} }))
    }),
  )

  it.effect('scene: a picture of the description is read once, drawn in place, and one that cannot be read stays a link', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      const shown = 'https://github.com/user-attachments/assets/0b6c1d7e'
      const lost = 'https://elsewhere.example/shot.png'
      const detail = {
        ...detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }),
        body: `<img width="300" alt="Cart" src="${shown}">\n\n![Lost shot](${lost})`,
      }
      const read = (uri: string, src: string | null) => RepositoryPullRequestMessage.PictureRead({ root, number: 42, uri, src })
      s.resolve(LoadPullRequestDetail, detail)
      s.expect(Locator.attr('data-pull-request-picture', 'reading')).toHaveCount(2)
      s.resolve(LoadPullRequestPicture, read(shown, 'data:image/png;base64,AAAA'))
      s.resolve(LoadPullRequestPicture, read(lost, null))
      const picture = Locator.attr('data-pull-request-picture', 'shown')
      s.expect(picture).toHaveCount(1)
      s.expect(picture).toHaveAttribute('href', shown)
      s.expect(Locator.inside(picture, Locator.tag('img'))).toHaveAttribute('alt', 'Cart')
      s.expect(Locator.inside(picture, Locator.tag('img'))).toHaveAttribute('src', 'data:image/png;base64,AAAA')
      s.expect(Locator.attr('href', lost)).toHaveText('Lost shot')
      // Refresh asks again only for the one that is missing.
      s.click(Locator.attr('data-pr-refresh'))
      s.resolve(LoadPullRequestDetail, detail)
      s.expectExact(LoadPullRequestPicture.make({ root, number: 42, uri: lost }))
      s.resolve(LoadPullRequestPicture, read(lost, null))
      s.expect(picture).toHaveCount(1)
    }),
  )

  it.effect('scene: a folded part of the description is one, and GitLab’s own upload address opens on the project’s host', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      const uri = '/uploads/0123abcd/shot.png'
      const detail = detailOf({ number: 42, state: 'open', title: 'Tax', url: 'https://gitlab.com/example/potager/-/merge_requests/42' })
      s.resolve(LoadPullRequestDetail, { ...detail, body: `<details><summary>Shots</summary>\n\n![Cart](${uri})\n</details>` })
      s.resolve(LoadPullRequestPicture, RepositoryPullRequestMessage.PictureRead({ root, number: 42, uri, src: 'data:image/png;base64,AAAA' }))
      s.expect(Locator.inside(Locator.attr('data-pull-request-fold'), Locator.tag('summary'))).toHaveText('Shots')
      s.expect(Locator.attr('data-pull-request-picture', 'shown')).toHaveAttribute('href', `https://gitlab.com/example/potager${uri}`)
    }),
  )

  it.effect('scene: failing checks come first and many passing ones fold into one line', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      const passing = Array.from({ length: 6 }, (_, index) => check({ name: `Job ${index}`, state: 'passing' }))
      const detail = detailOf({ number: 42, state: 'open', title: 'Tax' })
      s.resolve(LoadPullRequestDetail, { ...detail, checks: [...passing, check({ name: 'Lint', state: 'failing' })] })
      const folded = Locator.attr('data-pull-request-passing')
      s.expect(folded).toHaveText(/^6 passing checks/)
      s.expect(Locator.inside(folded, Locator.attr('data-pull-request-check', 'Lint'))).toBeAbsent()
      s.expect(Locator.attr('data-pull-request-check', 'Lint')).toExist()
    }),
  )

  it.effect('scene: the checks bar has a part per check, then a part per state past 40', () =>
    Effect.gen(function* () {
      const detail = detailOf({ number: 42, state: 'open', title: 'Tax' })
      const partsOf = (passing: number) =>
        Effect.gen(function* () {
          const s = yield* openedDetail()
          const checks = Array.from({ length: passing }, (_, index) => check({ name: `Job ${index}`, state: 'passing' }))
          s.resolve(LoadPullRequestDetail, { ...detail, checks: [check({ name: 'Lint', state: 'failing' }), ...checks] })

          return s.expect(Locator.attr('data-pull-request-ci-part'))
        })
      const few = yield* partsOf(2)
      few.toHaveCount(3)
      const many = yield* partsOf(40)
      many.toHaveCount(2)
    }),
  )

  it.effect('scene: the state is said in one word: draft, merged or closed', () =>
    Effect.gen(function* () {
      for (const [fields, word] of [
        [{ state: 'open', draft: true }, 'Draft'],
        [{ state: 'merged' }, 'Merged'],
        [{ state: 'closed' }, 'Closed'],
      ] as const) {
        const s = yield* openedDetail()
        s.resolve(LoadPullRequestDetail, detailOf({ number: 42, title: 'Tax', ...fields }))
        s.expect(Locator.attr('data-pull-request-state')).toHaveText(word)
      }
    }),
  )

  it.effect('scene: Open in viewer opens the pull request source only when the refs operation is served', () =>
    Effect.gen(function* () {
      const hidden = yield* openedDetail()
      hidden.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      hidden.expect(Locator.attr('data-pull-request-open-viewer')).toBeAbsent()
      pageOperations.provide(new Set(['vcs.pullRequest.refs']))
      const s = yield* openedDetail()
      s.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      s.click(Locator.attr('data-pull-request-open-viewer')).emitted(
        IslandEvents.RunCommand({
          command: 'codeviewer.open',
          input: { source: { _tag: 'PullRequest', root, number: 42 } },
        }),
      )
      s.expect(Locator.attr('data-pull-request-open-viewer')).toExist()
      pageOperations.provide(null)
    }).pipe(Effect.ensuring(Effect.sync(() => pageOperations.provide(null)))),
  )

  it.effect('draws pull-request.sections items with the repository root and number and passes their events on', () =>
    Effect.gen(function* () {
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'pull-request.sections' ? [{ id: 'pr-steward.section' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      const s = yield* openedDetail()
      s.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      s.expect(Locator.attr('data-slot-item', 'pr-steward.section')).toExist()
      const asked = IslandEvents.OpenPanel({ kind: 'repository-pull-request', params: { root, number: '42' } })
      s.childEmit(
        slotItemChild('pull-request.sections', 'pr-steward.section', { root, number: '42' }),
        `pull-request-sections:${root}:42:pr-steward.section`,
        asked,
      ).emitted(asked)
    }).pipe(Effect.scoped),
  )

  it.effect('scene: files with null lines read unknown, not zero', () =>
    Effect.gen(function* () {
      const row = rowOf({ number: 7, state: 'open', title: 'GitLab change', additions: null, deletions: null, checks: 'unknown' })
      const s = yield* openedDetail({ root, number: '7' })
      s.resolve(
        LoadPullRequestDetail,
        RepositoryPullRequestMessage.Loaded({
          root,
          number: 7,
          row,
          body: '',
          files: [file({ path: 'src/app.ts', status: 'modified', additions: null, deletions: null })],
          filesCapped: false,
          checks: [],
          merge: null,
          now,
        }),
      )
      s.expect(Locator.attr('data-pull-request-detail-lines')).toHaveText(/lines unknown/i)
      s.expect(Locator.attr('data-pull-request-file', 'src/app.ts')).toHaveText(/lines unknown/i)
      s.expect(Locator.attr('data-pull-request-checks')).toHaveText(/checks unknown/i)
    }),
  )

  it.effect('scene: a missing token keeps the refusal, its hint and the copy button', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      s.resolve(
        LoadPullRequestDetail,
        RepositoryPullRequestMessage.Refused({
          root,
          number: 42,
          message: 'Pull requests need a GitHub token: this installation configures no forge token reference.',
          hint: `Turn it on with \`${configCommand}\` (the alias, never the token itself), then retry.`,
          now,
        }),
      )
      s.expect(Locator.attr('data-refusal')).toExist()
      s.expect(Locator.attr('data-refusal-hint')).toHaveText(/workspace\.pullRequests\.github\.secret/)
      s.expect(Locator.attr('data-copy-command')).toHaveAttribute('data-copy-command', /workspace\.pullRequests\.github\.secret/)
    }),
  )

  it.effect('scene: two detail panels keep their own pull request and state', () =>
    Effect.gen(function* () {
      const one = yield* openedDetail({ root, number: '42' })
      const two = yield* openedDetail({ root, number: '41' })
      one.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      two.resolve(LoadPullRequestDetail, detailOf({ number: 41, state: 'open', title: 'Seed calendar in French' }))
      one.expect(Locator.attr('data-pull-request-detail-number')).toHaveText('#42')
      two.expect(Locator.attr('data-pull-request-detail-number')).toHaveText('#41')
      // One panel failing keeps its own last known detail, and leaves the other panel untouched.
      one.click(Locator.attr('data-pr-refresh'))
      one.expectExact(LoadPullRequestDetail.make({ root, number: 42 }))
      one.resolve(LoadPullRequestDetail, RepositoryPullRequestMessage.Failed({ root, number: 42, message: 'GitHub is unreachable.', now }))
      one.expect(Locator.attr('data-pull-request-detail-number')).toHaveText('#42')
      two.expect(Locator.attr('data-pull-request-detail-number')).toHaveText('#41')
      two.expect(Locator.attr('data-pull-request-error')).toBeAbsent()
    }),
  )

  it.effect('scene: the forge link names the URL host and falls back to its forge when the URL does not parse', () =>
    Effect.gen(function* () {
      const gitlab = yield* openedDetail({ root, number: '42' })
      gitlab.resolve(
        LoadPullRequestDetail,
        detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart', url: 'https://gitlab.com/example/potager/-/merge_requests/42' }),
      )
      gitlab.expect(Locator.attr('data-pull-request-link')).toHaveText('Open on gitlab.com')
      const broken = yield* openedDetail({ root, number: '42' })
      broken.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart', url: 'not a url' }))
      broken.expect(Locator.attr('data-pull-request-link')).toHaveText('Open on its forge')
    }),
  )

  it.effect('an answer for another pull request is ignored and the current one stays', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RepositoryPullRequestNoDeps, {})
      s.resolve(ReadPullRequestOpening, RepositoryPullRequestMessage.Opened({ root, number: '42' }))
      s.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      assert.strictEqual(currentRowNumber(s.model.row), 42)
      s.send(RepositoryPullRequestMessage.Opened({ root, number: '41' }))
      assert.isNull(s.model.row)
      s.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      assert.isNull(s.model.row, 'a stale answer for #42 does not fill the panel opened on #41')
      s.send(detailOf({ number: 41, state: 'open', title: 'Seed calendar in French' }))
      assert.strictEqual(currentRowNumber(s.model.row), 41)
    }),
  )

  it.effect('scene: Reading the pull request… is drawn once while the read is pending', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      s.expect(Locator.attr('data-pull-request-loading')).toHaveCount(1)
      s.expect(Locator.text('Reading the pull request…')).toHaveCount(1)
      s.resolve(LoadPullRequestDetail, detailOf({ number: 42, state: 'open', title: 'Count tax once in the cart' }))
      s.expect(Locator.attr('data-pull-request-loading')).toBeAbsent()
    }),
  )

  it.effect('scene: No files changed only when the forge answered zero files and not capped', () =>
    Effect.gen(function* () {
      const row = rowOf({ number: 42, state: 'open', title: 'Count tax once in the cart' })
      const capped = yield* openedDetail()
      capped.resolve(
        LoadPullRequestDetail,
        RepositoryPullRequestMessage.Loaded({ root, number: 42, row, body: '', files: [], filesCapped: true, checks: [], merge: null, now }),
      )
      capped.expect(Locator.text('No files changed')).toBeAbsent()
      capped.expect(Locator.attr('data-pull-request-files-capped')).toExist()
      const empty = yield* openedDetail()
      empty.resolve(
        LoadPullRequestDetail,
        RepositoryPullRequestMessage.Loaded({ root, number: 42, row, body: '', files: [], filesCapped: false, checks: [], merge: null, now }),
      )
      empty.expect(Locator.text('No files changed')).toExist()
    }),
  )

  it.effect('scene: a panel opened without its repository and number says how it is opened', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail({ root: '', number: '' })
      s.expect(Locator.attr('data-pull-request-no-params')).toHaveText(/Open a pull request/)
      s.expectNone()
    }),
  )

  it.effect('scene: files stand under their folder by name, and a press opens the viewer on that file', () =>
    Effect.gen(function* () {
      yield* serving(['vcs.pullRequest.refs'])
      const s = yield* openedDetail()
      s.resolve(LoadPullRequestDetail, detailOf(cartTax))
      s.expect(Locator.attr('data-pull-request-folder')).toHaveCount(2)
      s.expect(Locator.attr('data-pull-request-folder', 'src/cart')).toHaveText(/src\/cart.*1 file.*cart-total\.ts/s)
      s.click(Locator.attr('data-pull-request-file-open', 'src/cart/cart-total.ts')).emitted(
        IslandEvents.RunCommand({
          command: 'codeviewer.open',
          input: { source: { _tag: 'PullRequest', root, number: 42 }, path: 'src/cart/cart-total.ts' },
        }),
      )
    }).pipe(Effect.scoped),
  )

  it.effect('scene: running checks say how long so far, and a pull request without checks says so', () =>
    Effect.gen(function* () {
      const s = yield* openedDetail()
      const detail = detailOf({ ...cartTax, checks: 'pending' })
      s.resolve(
        LoadPullRequestDetail,
        RepositoryPullRequestMessage.Loaded({
          ...detail,
          checks: [
            check({ name: 'Lint', state: 'passing' }),
            check({ name: 'Deploy', state: 'pending', startedAt: null, completedAt: null }),
            check({ name: 'Build', state: 'pending', startedAt: now - 72_000, completedAt: null }),
          ],
        }),
      )
      s.expect(Locator.attr('data-pull-request-ci-summary')).toHaveText('1 of 3 passed 1 running 1 not started')
      s.expect(Locator.attr('data-pull-request-ci-live')).toHaveText('updates by itself')
      s.expect(Locator.attr('data-pull-request-check', 'Deploy')).toHaveText(/Deploy not started$/)
      s.expect(Locator.attr('data-pull-request-check', 'Build')).toHaveText(/1m 12s so far/)
      const none = yield* openedDetail()
      none.resolve(LoadPullRequestDetail, RepositoryPullRequestMessage.Loaded({ ...detailOf({ ...cartTax, checks: 'none' }), checks: [] }))
      none.expect(Locator.attr('data-pull-request-ci-empty')).toHaveText('No check runs on this pull request.')
    }),
  )

  it.effect('the page reads again by itself while a check runs, silently, and stops once it is settled or failed', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RepositoryPullRequestNoDeps, {})
      s.resolve(ReadPullRequestOpening, RepositoryPullRequestMessage.Opened({ root, number: '42' }))
      s.resolve(LoadPullRequestDetail, detailOf({ ...cartTax, checks: 'pending' }))
      s.send(RepositoryPullRequestMessage.Followed())
      assert.isFalse(s.model.loading, 'nothing on screen moves for a read the page makes by itself')
      const failed = detailOf({ ...cartTax, checks: 'failing' })
      const running = check({ name: 'Browser tests', state: 'pending', completedAt: null })
      s.resolve(LoadPullRequestDetail, { ...failed, checks: [check({ name: 'Lint', state: 'failing' }), running] })
      s.send(RepositoryPullRequestMessage.Followed())
      s.resolve(LoadPullRequestDetail, detailOf(cartTax))
      s.send(RepositoryPullRequestMessage.Followed())
      s.expectNone()
    }),
  )

  it.effect('scene: a merge takes two presses, by the picked method and at the commit on screen, then reads the result', () =>
    Effect.gen(function* () {
      yield* serving([vcsPullRequestMerge.id])
      const s = yield* openedDetail()
      s.resolve(LoadPullRequestDetail, detailOf(cartTax))
      s.expect(Locator.attr('data-pull-request-merge-standing')).toHaveText('Ready to merge into main.')
      s.click(Locator.attr('data-pull-request-merge-press'))
      s.expectNone()
      s.expect(Locator.attr('data-pull-request-merge-asks')).toHaveText(/Merge #42 into main: its commits become one/)
      s.click(Locator.attr('data-pull-request-merge-cancel'))
      s.expect(Locator.attr('data-pull-request-merge-asks')).toBeAbsent()
      s.click(Locator.attr('data-pull-request-merge-press'))
      s.click(Locator.attr('data-pull-request-merge-confirm'))
      s.expectExact(MergePullRequest.make({ root, number: 42, method: 'squash', headCommit: 'head-42' }))
      s.resolve(MergePullRequest, RepositoryPullRequestMessage.Merged({ root, number: 42 }))
      s.expect(Locator.attr('data-pull-request-merge')).toBeAbsent()
      s.resolve(LoadPullRequestDetail, detailOf({ ...cartTax, state: 'merged' }, null))
      s.expect(Locator.attr('data-pull-request-merge')).toBeAbsent()
    }).pipe(Effect.scoped),
  )

  it.effect('scene: a refused merge keeps its reason and next step over the read that follows', () =>
    Effect.gen(function* () {
      yield* serving([vcsPullRequestMerge.id])
      const s = yield* openedDetail()
      s.resolve(LoadPullRequestDetail, detailOf(cartTax))
      s.click(Locator.attr('data-pull-request-merge-press'))
      s.click(Locator.attr('data-pull-request-merge-confirm'))
      s.resolve(MergePullRequest, RepositoryPullRequestMessage.MergeRefused({ root, number: 42, message: 'It moved.', hint: 'Look again.' }))
      s.resolve(LoadPullRequestDetail, detailOf(cartTax))
      s.expect(Locator.attr('data-pull-request-merge-problem')).toHaveText(/It moved\..*Look again\./s)
      s.expect(Locator.attr('data-pull-request-merge-press')).toExist()
    }).pipe(Effect.scoped),
  )

  it.effect('new commits between the two presses take the question back: nothing merges unseen', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(RepositoryPullRequestNoDeps, {})
      s.resolve(ReadPullRequestOpening, RepositoryPullRequestMessage.Opened({ root, number: '42' }))
      s.resolve(LoadPullRequestDetail, detailOf({ ...cartTax, checks: 'pending' }))
      s.send(RepositoryPullRequestMessage.ClickedMerge())
      assert.isTrue(s.model.confirming)
      s.send(RepositoryPullRequestMessage.Followed())
      s.resolve(LoadPullRequestDetail, detailOf({ ...cartTax, headCommit: 'newer' }))
      assert.isFalse(s.model.confirming)
      assert.include(s.model.mergeProblem?.message, 'New commits arrived')
      s.send(RepositoryPullRequestMessage.ConfirmedMerge())
      s.expectNone()
    }),
  )

  it.effect('scene: a blocked pull request says why and offers no Merge, nor does a page where nothing serves it', () =>
    Effect.gen(function* () {
      const unserved = yield* openedDetail()
      unserved.resolve(LoadPullRequestDetail, detailOf(cartTax))
      unserved.expect(Locator.attr('data-pull-request-merge', 'ready')).toExist()
      unserved.expect(Locator.attr('data-pull-request-merge-press')).toBeAbsent()
      yield* serving([vcsPullRequestMerge.id])
      const s = yield* openedDetail()
      s.resolve(LoadPullRequestDetail, detailOf(cartTax, { state: 'blocked', reason: 'It conflicts with main.', methods: ['squash'] }))
      s.expect(Locator.attr('data-pull-request-merge-standing')).toHaveText('It conflicts with main.')
      s.expect(Locator.attr('data-pull-request-merge-press')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})
