import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { Leftover, LeftoverPreview, OverBudget } from '../src/contracts.ts'
import { PanelNoDeps, InspectLeftovers, LeaveThread, LoadLeftovers, OpenLeftovers, PanelMessage, PreviewLeftovers, RunLeftovers, url } from '../src/ui/panel.ts'

/**
 * The Leftovers panel (`src/ui/panel.ts`, owner round 84): one table grouped by the reason a copy needs a decision, the
 * work it holds as rows once a row opens, a size cell that says `?` when nothing measured it, the selection bar, and a
 * receipt per verb that names what it will do before anything runs. The scenes drive the real component; the operations
 * behind it are `leftovers.test.ts` and `actions.test.ts`.
 */

const now = 1_766_000_000_000

/** One leftover as `leftovers.list` answers it: every field, so the contract itself is what a row draws from. */
const leftover = (over: Partial<Leftover> & Pick<Leftover, 'id'>): Leftover => ({
  kind: 'workspace',
  title: `copy ${over.id}`,
  detail: `detail ${over.id}`,
  since: now - 18 * 86_400_000,
  removable: true,
  blocker: null,
  owner: { thread: null, by: null, test: false, pid: null, since: now },
  ownerGone: true,
  ...over,
})

const safeCopy = leftover({
  id: 'workspace:t1',
  title: 'agent-web-ux-r84',
  path: '/dev/notrecode-threads/agent-web-ux-r84',
  project: '/dev/notrecode',
  sizeBytes: 2_400_000_000,
  commits: 0,
  ignoredFiles: 0,
})
const holdingWork = leftover({
  id: 'jj-workspace:/dev/notrecode|agent-x',
  kind: 'jj-workspace',
  title: 'agent-x',
  path: '/dev/notrecode/.jj-workspaces/agent-x',
  project: '/dev/notrecode',
  commits: 2,
  ignoredFiles: 0,
  removable: false,
  blocker: 'Land its changes first.',
  sizeBytes: 1_200_000_000,
})
const holdingFiles = leftover({
  id: 'jj-workspace:/dev/notrecode|agent-y',
  kind: 'jj-workspace',
  title: 'agent-y',
  path: '/dev/notrecode/.jj-workspaces/agent-y',
  project: '/dev/notrecode',
  commits: 0,
  ignoredFiles: 1,
  sizeBytes: 800_000_000,
})
const inUse = leftover({
  id: 'workspace:t3',
  title: 'agent-busy',
  path: '/dev/notrecode-threads/agent-busy',
  project: '/dev/notrecode',
  inUse: { by: 'node', pid: 4321 },
})

const items = [safeCopy, holdingWork, holdingFiles, inUse]

const loaded = (list: ReadonlyArray<Leftover> = items, overBudget: ReadonlyArray<OverBudget> = []) =>
  PanelMessage.Loaded({
    items: list,
    kinds: [{ kind: 'workspace', state: 'ok', count: list.filter(item => item.kind === 'workspace').length, message: null }],
    overBudget,
    asOf: now - 240_000,
    cached: false,
    now,
  })

const opened = (list: ReadonlyArray<Leftover> = items) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(PanelNoDeps, {})

    return s.resolve(OpenLeftovers, PanelMessage.Opened(url.defaults)).resolve(LoadLeftovers, loaded(list))
  })

const receipt: LeftoverPreview = {
  action: 'remove',
  steps: ['remove'],
  items: [
    { id: safeCopy.id, title: safeCopy.title, path: safeCopy.path ?? null, outcome: 'will', commits: 0, files: 0, bytes: 2_400_000_000, note: null },
    {
      id: holdingWork.id,
      title: holdingWork.title,
      path: holdingWork.path ?? null,
      outcome: 'blocked',
      commits: 2,
      files: 0,
      bytes: 1_200_000_000,
      note: 'It holds 2 commit(s) nothing durable keeps: land or abandon them first.',
    },
  ],
  bytes: 2_400_000_000,
  counts: { will: 1, blocked: 1, skipped: 0 },
  token: 'workspace:t1:token|jj-workspace:/dev/notrecode|agent-x:token',
  blocked: null,
}

describe('the Leftovers panel', () => {
  it.effect('scene: while the read is in flight, the table draws row-shaped skeletons and no count says 0', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened(url.defaults))
      // The loaded table's header is already there, over card rows of bars: nothing jumps when the data lands.
      s.expect(Locator.text('Copy')).toExist()
      s.expect(Locator.attr('data-leftover-skeleton')).toHaveCount(6)
      s.expect(Locator.text('Reading…')).toBeAbsent()
      // Before the read lands no filter claims a count: `All 0` said the installation was empty while it was being read.
      s.expect(Locator.attr('data-reason-filter', '')).toHaveText('All')
      s.expect(Locator.attr('data-reason-filter', 'safe')).toHaveText('Safe')
      // Settle the read the scene showed waiting, after the loading state was asserted.
      s.resolve(LoadLeftovers, loaded([]))
    }),
  )

  it.effect('scene: opened for a thread, the rows read what the clean-up does in the card’s words, and none is called unreadable', () =>
    Effect.gen(function* () {
      // An open thread blocks every row: the reason alone would call each of them unreadable.
      const open = { removable: false, ownerGone: false, blocker: 'Thread t1 is not gone: archive it first.' }
      const planned = [
        leftover({
          ...open,
          id: 'owned:bookmark/x',
          title: 'Branch x',
          plan: { verb: 'keep', label: 'Keep', why: 'bookmark x is kept: it is not on main.', tone: 'warning', by: null, credit: null },
        }),
        leftover({
          ...open,
          id: 'trigger:trg_1',
          title: 'Wake-up: check the build',
          plan: { verb: 'turn-off', label: 'Turn off', why: 'will not fire again', tone: 'plain', by: null, credit: null },
        }),
      ]
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded(planned))
      s.expect(Locator.text('2 items: 1 turn off · 1 keep')).toExist()
      s.expect(Locator.text('Could not be read')).toBeAbsent()
      s.expect(Locator.attr('data-leftover-verb', 'keep')).toExist()
      s.expect(Locator.text('Turn off')).toExist()
      s.expect(Locator.text('bookmark x is kept: it is not on main.')).toExist()
      s.expect(Locator.attr('data-leftover-verb', 'turn-off')).toHaveText('Turn off')
      // A short clean-up is read whole: no search, no sections, no box to tick, and no size nobody measured.
      s.expect(Locator.attr('data-leftovers-few', '')).toExist()
      s.expect(Locator.attr('type', 'search')).toBeAbsent()
      s.expect(Locator.attr('data-leftover-group')).toBeAbsent()
      s.expect(Locator.attr('data-select')).toBeAbsent()
      s.expect(Locator.attr('data-leftover-size', 'unknown')).toBeAbsent()
      s.expect(Locator.text('Clean-up')).toExist()
      s.expect(Locator.attr('data-reason-filter', 'unreadable')).toBeAbsent()
    }),
  )

  it.effect('scene: once the thread is archived, one button previews its whole clean-up and leaves what is kept out of it', () =>
    Effect.gen(function* () {
      const planned = [
        leftover({
          id: 'owned:bookmark/x',
          title: 'Branch x',
          removable: false,
          blocker: 'bookmark x is kept: it is not on main.',
          plan: { verb: 'keep', label: 'Keep', why: 'bookmark x is kept: it is not on main.', tone: 'warning', by: null, credit: null },
        }),
        leftover({
          id: 'trigger:trg_1',
          title: 'Wake-up: check the build',
          plan: { verb: 'turn-off', label: 'Turn off', why: 'will not fire again', tone: 'plain', by: null, credit: null },
        }),
        leftover({
          id: 'owned:tmp/a',
          title: 'Scratch folder',
          plan: { verb: 'delete', label: 'Delete', why: 'scratch files', tone: 'danger', by: null, credit: null },
        }),
      ]
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded(planned))
      s.expect(Locator.attr('data-leftovers-action', 'clean-up')).toHaveText('Clean up 2 of 3…')
      // Each row's own button says what it does: "Remove" on a wake or a step would read as dropping it.
      s.expect(Locator.attr('aria-label', 'Turn off Wake-up: check the build: will not fire again; opens a preview first')).toExist()
      s.expect(Locator.attr('aria-label', 'Delete Scratch folder: cannot be undone; opens a preview first')).toExist()
      // Pressing it only asks for the preview: nothing runs before the receipt is confirmed.
      s.click(Locator.attr('data-leftovers-action', 'clean-up')).expectExact(
        PreviewLeftovers.make({ action: 'remove', ids: ['trigger:trg_1', 'owned:tmp/a'], thread: 't1' }),
      )
      s.resolve(
        PreviewLeftovers,
        PanelMessage.Previewed({
          receipt: {
            ...receipt,
            items: planned
              .slice(1)
              .map(item => ({ id: item.id, title: item.title, path: null, outcome: 'will' as const, commits: 0, files: 0, bytes: null, note: null })),
            counts: { will: 2, blocked: 0, skipped: 0 },
          },
        }),
      )
      s.expect(Locator.attr('data-receipt-run', 'remove')).toHaveText('Turn off 1, delete 1')
      s.expect(Locator.attr('data-receipt-group', 'Wake-up: check the build')).toHaveText('Wake-up: check the buildTurn offwill not fire again')
      s.expect(Locator.attr('data-receipt-group', 'Scratch folder')).toHaveText('Scratch folderDeletescratch files')
      // What cannot be undone stands by name right above the button; what a failure skips names only the verbs planned.
      s.expect(Locator.attr('data-receipt-final', '')).toHaveText('Cannot be undone: deleting “Scratch folder”.')
      s.expect(Locator.attr('data-receipt-failure', '')).toHaveText('Runs top to bottom. If turning off fails, everything after it is skipped.')
      // What stays is part of the answer, with its reason.
      s.expect(Locator.attr('data-receipt-kept', 'Branch x')).toHaveText('Branch xKeepbookmark x is kept: it is not on main.')
    }),
  )

  it.effect('scene: a clean-up says who started it, once when one starter did it all and on each row when they differ', () =>
    Effect.gen(function* () {
      const wake = leftover({
        id: 'trigger:trg_1',
        title: 'Wake-up: check the build',
        plan: { verb: 'turn-off', label: 'Turn off', why: 'will not fire again', tone: 'plain', by: 'tester', credit: null },
      })
      const folder = (by: string, credit: string | null) =>
        leftover({ id: 'owned:tmp/a', title: 'Scratch folder', plan: { verb: 'delete', label: 'Delete', why: 'scratch files', tone: 'danger', by, credit } })
      const preview = {
        ...receipt,
        bytes: null,
        items: [wake, folder('tester', null)].map(item => ({
          id: item.id,
          title: item.title,
          path: null,
          outcome: 'will' as const,
          commits: 0,
          files: 0,
          bytes: null,
          note: null,
        })),
        counts: { will: 2, blocked: 0, skipped: 0 },
      }
      const reviewed = (items: ReadonlyArray<ReturnType<typeof leftover>>) =>
        Effect.gen(function* () {
          const s = yield* HtmlScene.make(PanelNoDeps, {})
          s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded(items))
          s.click(Locator.attr('data-leftovers-action', 'clean-up')).resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt: preview }))

          return s
        })
      const one = yield* reviewed([wake, folder('tester', null)])
      one.expect(Locator.attr('data-leftovers-summary', '')).toHaveText(/1 turn off · 1 delete · started by tester/u)
      one
        .expect(Locator.attr('data-receipt', 'remove'))
        .toHaveText(/when you confirmstarted by testerCannot be undone: deleting “Scratch folder”\.Turn off 1, delete 1Cancel/u)
      one.expect(Locator.attr('data-receipt-group', 'Scratch folder')).toHaveText('Scratch folderDeletescratch files')
      const two = yield* reviewed([{ ...wake, plan: { ...wake.plan!, credit: 'started by tester' } }, folder('builder', 'started by builder')])
      two.expect(Locator.attr('data-leftovers-summary', '')).toHaveText(/1 turn off · 1 delete(?! · started)/u)
      two.expect(Locator.attr('data-receipt-group', 'Scratch folder')).toHaveText('Scratch folderDeletescratch files · started by builder')
    }),
  )

  it.effect('scene: the summary counts what needs a decision, and rows group by reason with their work and size', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-leftovers-panel', ''))
        .toExist()
        .expect(Locator.attr('data-leftovers-summary', ''))
        .toHaveText(/3 to decide · 1 safe copy · 2\.2 GiB free/u)
        // Grouped by reason, most protecting first: work, in use, ignored files, safe.
        .expect(Locator.attr('data-leftover-group', 'unlanded'))
        .toExist()
        .expect(Locator.attr('data-leftover-group', 'safe'))
        .toExist()
        // A copy that holds work still shows the work, even while it is blocked.
        .expect(Locator.attr('data-leftover', holdingWork.id))
        .toExist()
        .expect(Locator.attr('data-leftover-work', ''))
        .toHaveCount(4)
        // Nothing measured one copy's size: `?`, never 0.
        .expect(Locator.attr('data-leftover-size', 'unknown'))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: a section folds to its header and back, and the fold is kept in the address', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-section-toggle', 'safe'))
        .toHaveAttribute('aria-expanded', 'true')
        .click(Locator.attr('data-section-toggle', 'safe'))
        .expectExact(url.writing.make({ texts: { collapsed: 'safe' }, mode: 'replace' }))
        .resolve(url.writing, undefined)
        .expect(Locator.attr('data-section-toggle', 'safe'))
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-leftover', safeCopy.id))
        .toBeAbsent()
        // The other sections keep their rows: a fold is per section.
        .expect(Locator.attr('data-leftover', holdingWork.id))
        .toExist()
        .click(Locator.attr('data-section-toggle', 'safe'))
        .expectExact(url.writing.make({ texts: { collapsed: null }, mode: 'replace' }))
        .resolve(url.writing, undefined)
        .expect(Locator.attr('data-leftover', safeCopy.id))
        .toExist()
    }),
  )

  it.effect('scene: the reason chips filter, and a copy with no measurement says so', () =>
    Effect.gen(function* () {
      const s = yield* opened([safeCopy, leftover({ id: 'workspace:t9', title: 'unmeasured', path: '/dev/w/t9' })])
      s.click(Locator.attr('data-reason-filter', 'safe'))
        .resolve(url.writing, undefined)
        .expect(Locator.attr('data-leftover', safeCopy.id))
        .toExist()
        .expect(Locator.attr('data-leftover-size', 'unknown'))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: opening a row reads its commits and files, and draws them as rows', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-leftover-title', holdingWork.id))
        .expectExact(InspectLeftovers.make({ id: holdingWork.id, thread: '' }))
        .resolve(
          InspectLeftovers,
          PanelMessage.LoadedDetail({
            id: holdingWork.id,
            detail: {
              id: holdingWork.id,
              path: holdingWork.path ?? null,
              target: 'leftovers/agent-x',
              commits: [
                {
                  changeId: 'qwerty123456',
                  commitId: 'abcdef123456',
                  description: 'fix retry backoff',
                  at: now - 3 * 86_400_000,
                  filesChanged: 2,
                  insertions: 38,
                  deletions: 12,
                  landed: 'no',
                  pushed: false,
                },
              ],
              files: [{ path: '.env', sizeBytes: 128, looksSecret: true }],
              inUse: null,
              sizeBytes: 1_200_000_000,
              error: null,
            },
          }),
        )
        .expect(Locator.attr('data-commit', 'qwerty123456'))
        .toExist()
        .expect(Locator.attr('data-ignored-file', '.env'))
        .toExist()
    }),
  )

  it.effect('scene: a copy with a build cache lists its first files, secrets first, and the rest on demand', () =>
    Effect.gen(function* () {
      const files = [
        ...Array.from({ length: 1515 }, (_, index) => ({ path: `docs/site/.astro/chunk-${String(index)}.mjs`, sizeBytes: null, looksSecret: false })),
        { path: '.env', sizeBytes: null, looksSecret: true },
      ]
      const s = yield* opened()
      s.click(Locator.attr('data-leftover-title', holdingFiles.id))
        .expectExact(InspectLeftovers.make({ id: holdingFiles.id, thread: '' }))
        .resolve(
          InspectLeftovers,
          PanelMessage.LoadedDetail({
            id: holdingFiles.id,
            detail: { id: holdingFiles.id, path: holdingFiles.path ?? null, target: null, commits: [], files, inUse: null, sizeBytes: null, error: null },
          }),
        )
        .expect(Locator.attr('data-ignored-file', '.env'))
        .toExist()
        .expect(Locator.attr('data-ignored-file', 'docs/site/.astro/chunk-6.mjs'))
        .toExist()
        .expect(Locator.attr('data-ignored-file', 'docs/site/.astro/chunk-7.mjs'))
        .toBeAbsent()
        // Nothing measured the files: no column of `0 B`.
        .expect(Locator.text('0 B'))
        .toBeAbsent()
        .click(Locator.attr('data-files-toggle', 'all'))
        .expect(Locator.attr('data-ignored-file', 'docs/site/.astro/chunk-1514.mjs'))
        .toExist()
        .click(Locator.attr('data-files-toggle', 'fewer'))
        .expect(Locator.attr('data-ignored-file', 'docs/site/.astro/chunk-7.mjs'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: selecting a row shows the bar, and Remove opens a receipt that names what it will do', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .expect(Locator.attr('data-selection-bar', ''))
        .toExist()
        .click(Locator.attr('data-bulk-action', 'remove'))
        .expectExact(PreviewLeftovers.make({ action: 'remove', ids: [safeCopy.id], thread: '' }))
        .resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt }))
        .expect(Locator.attr('data-receipt', 'remove'))
        .toExist()
        // The blocked copy is named in the receipt, with the work it holds and the reason, not silently dropped.
        .expect(Locator.attr('data-receipt-group', holdingWork.title))
        .toExist()
        .expect(Locator.attr('data-receipt-holds', ''))
        .toHaveText('2 commits')
        .expect(Locator.text('It holds 2 commit(s) nothing durable keeps: land or abandon them first.'))
        .toExist()
        .expect(Locator.attr('data-receipt-run', 'remove'))
        .toHaveText('Remove 1 copy')
        // The sheet holds the scroll while the decision is open: the pane behind it stops scrolling, and the sheet
        // keeps its own (`data-scroll-lock` is the dock body's hook, `overscroll-behavior` the sheet's own).
        .expect(Locator.attr('data-panel-bottom-bar', ''))
        .toExist()
        .expect(Locator.attr('data-scroll-lock', ''))
        .toExist()
      s.click(Locator.attr('data-receipt-cancel', '')).expect(Locator.attr('data-receipt', 'remove')).toBeAbsent()
      s.expect(Locator.attr('data-scroll-lock')).toBeAbsent()
    }),
  )

  it.effect('scene: a receipt folds identical names into one ×N row, drops a fact nobody needs, and names the bytes it frees', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      // The owner's sheet listed `system-prompt.md` forty times, every row `0 commits · 0 files · ? freed`.
      const repeated: LeftoverPreview = {
        action: 'remove',
        steps: ['remove'],
        items: [1, 2, 3].map(index => ({
          id: `artifact:system-prompt-${String(index)}`,
          title: 'system-prompt.md',
          path: null,
          outcome: 'will' as const,
          commits: 0,
          files: 0,
          bytes: 1_024,
          note: null,
        })),
        bytes: 3_072,
        counts: { will: 3, blocked: 0, skipped: 0 },
        token: 'artifact:system-prompt:token',
        blocked: null,
      }
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-bulk-action', 'remove'))
        .resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt: repeated }))
        .expect(Locator.attr('data-receipt-run', 'remove'))
        .toHaveText('Remove 3 copies')
        // One row names the three copies once; the count says how many it stands for.
        .expect(Locator.attr('data-receipt-group', 'system-prompt.md'))
        .toHaveCount(1)
        .expect(Locator.attr('data-receipt-name', ''))
        .toHaveText('system-prompt.md ×3')
        .expect(Locator.attr('data-receipt-freed', ''))
        .toHaveText('frees 3.0 KiB')
        .expect(Locator.attr('data-receipt-repeated', '3'))
        .toHaveCount(1)
      // `0 commits · 0 files` carries nothing: no cell says it.
      s.expect(Locator.attr('data-receipt-holds')).toBeAbsent()
      s.expect(Locator.text('0 commits')).toBeAbsent()
      s.expect(Locator.text('0 files')).toBeAbsent()
    }),
  )

  it.effect('scene: a removal reports the free space the volume measurably gained, not the bytes the preview promised', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const promised: LeftoverPreview = {
        action: 'remove',
        steps: ['remove'],
        items: [
          { id: safeCopy.id, title: safeCopy.title, path: safeCopy.path ?? null, outcome: 'will', commits: 0, files: 0, bytes: 2_400_000_000, note: null },
        ],
        bytes: 2_400_000_000,
        counts: { will: 1, blocked: 0, skipped: 0 },
        token: 'workspace:t1:token',
        blocked: null,
      }
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-bulk-action', 'remove'))
        .resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt: promised }))
        .click(Locator.attr('data-receipt-run', 'remove'))
        .resolve(RunLeftovers, PanelMessage.Ran({ results: [{ id: safeCopy.id, done: true, message: 'removed' }], freedBytes: 300_000_000 }))
        .expect(Locator.attr('data-leftovers-notice', ''))
        .toHaveText('1 done. Freed 286.1 MiB.')
        .resolve(LoadLeftovers, loaded(items.filter(item => item.id !== safeCopy.id)))
    }),
  )

  it.effect('scene: a receipt row whose size nothing measured says nothing about bytes, never `? freed`', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const unmeasured: LeftoverPreview = {
        action: 'remove',
        steps: ['remove'],
        items: [{ id: 'workspace:t9', title: 'agent-unmeasured', path: '/dev/w/t9', outcome: 'will', commits: 0, files: 0, bytes: null, note: null }],
        bytes: null,
        counts: { will: 1, blocked: 0, skipped: 0 },
        token: 'workspace:t9:token',
        blocked: null,
      }
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-bulk-action', 'remove'))
        .resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt: unmeasured }))
        .expect(Locator.attr('data-receipt-name', ''))
        .toHaveText('agent-unmeasured')
      // Nothing measured it: the receipt does not claim a number it does not have.
      s.expect(Locator.attr('data-receipt-freed')).toBeAbsent()
      s.expect(Locator.text('? freed')).toBeAbsent()
    }),
  )

  it.effect('scene: a read that fails says what to do, and an empty preview is four words, not a blank table', () =>
    Effect.gen(function* () {
      const failed = yield* HtmlScene.make(PanelNoDeps, {})
      failed
        .resolve(OpenLeftovers, PanelMessage.Opened(url.defaults))
        .resolve(LoadLeftovers, PanelMessage.Failed({ message: 'Leftovers could not be read (KernelClientError: server restarted).' }))
        .expect(Locator.attr('role', 'alert'))
        .toExist()
      const empty = yield* opened([])
      empty.expect(Locator.text('Nothing left over.')).toExist()
    }),
  )

  it.effect('scene: a remote past its branch budget warns above the table, and one within it says nothing', () =>
    Effect.gen(function* () {
      const within = yield* opened()
      within.expect(Locator.attr('data-branch-budget', 'origin')).toBeAbsent()
      const over = yield* HtmlScene.make(PanelNoDeps, {})
      over
        .resolve(OpenLeftovers, PanelMessage.Opened(url.defaults))
        .resolve(LoadLeftovers, loaded(items, [{ gitDir: '/repo/.git', remote: 'origin', branches: 90, budget: 50 }]))
        .expect(Locator.text('origin holds 90 branches, over the budget of 50.'))
        .toExist()
    }),
  )

  it.effect('scene: a row’s own verb previews that copy alone, whatever else is selected', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(Locator.attr('data-row-action', 'land')).toExist()
      s.expect(Locator.text('keeps a bookmark')).toBeAbsent()
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-row-action', 'land'))
        .expectExact(PreviewLeftovers.make({ action: 'land', ids: [holdingWork.id], thread: '' }))
        .resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt: { ...receipt, action: 'land' } }))
        .expect(Locator.attr('data-receipt', 'land'))
        .toExist()
    }),
  )

  it.effect('no bulk action while the selection the URL kept matches no loaded copy', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      // Coming back to the panel: the URL still names the copies, the read has not landed.
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, selected: [safeCopy.id] }))
        .expect(Locator.attr('data-leftover-skeleton'))
        .toHaveCount(6)
        .expect(Locator.attr('data-selection-bar', ''))
        .toBeAbsent()
      // The read landed without the copy the URL named: still nothing to act on.
      s.resolve(LoadLeftovers, loaded([holdingWork]))
        .expect(Locator.attr('data-selection-bar', ''))
        .toBeAbsent()
    }),
  )

  // Writing-plugins rule 7: two panels of the kind keep their own filter, selection and open row.
  it.effect('two panels keep their own state: a filter, a selection and an open row in one leave the other as it was', () =>
    Effect.gen(function* () {
      const first = yield* opened()
      const second = yield* opened()
      first
        .click(Locator.attr('data-reason-filter', 'safe'))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-leftover-title', safeCopy.id))
        .expectExact(InspectLeftovers.make({ id: safeCopy.id, thread: '' }))
        .resolve(InspectLeftovers, PanelMessage.LoadedDetail({ id: safeCopy.id, detail: null }))
        .expect(Locator.attr('data-leftover', holdingWork.id))
        .toBeAbsent()
        .expect(Locator.attr('data-selection-bar', ''))
        .toExist()
      second
        .expect(Locator.attr('data-leftover', holdingWork.id))
        .toExist()
        .expect(Locator.attr('data-selection-bar', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-leftover-detail', safeCopy.id))
        .toBeAbsent()
      assert.lengthOf(first.all(Locator.attr('data-leftover-group', 'unlanded')), 0, 'the first panel shows only its own filter')
      assert.lengthOf(second.all(Locator.attr('data-leftover-group', 'unlanded')), 1)
    }),
  )

  it.effect('scene: opened for one thread, it reads, previews and removes that thread’s clean-up only, and says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' }))
        .expectExact(LoadLeftovers.make({ refresh: false, thread: 't1' }))
        .resolve(LoadLeftovers, loaded([safeCopy]))
        .expect(Locator.attr('data-leftovers-thread', 't1'))
        .toExist()
        .click(Locator.attr('data-row-action', 'remove'))
        .expectExact(PreviewLeftovers.make({ action: 'remove', ids: [safeCopy.id], thread: 't1' }))
        .resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt }))
        .click(Locator.attr('data-receipt-run', 'remove'))
        .expectExact(RunLeftovers.make({ action: 'remove', ids: [safeCopy.id], token: receipt.token, thread: 't1' }))
        .resolve(RunLeftovers, PanelMessage.Ran({ results: [{ id: safeCopy.id, done: true, message: 'removed' }], freedBytes: 0 }))
        .expectExact(LoadLeftovers.make({ refresh: true, thread: 't1' }))
        .resolve(LoadLeftovers, loaded([]))
        .expect(Locator.text('This thread has nothing to clean up.'))
        .toExist()
    }),
  )

  it.effect('scene: showing all leftovers leaves the thread, and never keeps its rows on screen; the other panel stays on it', () =>
    Effect.gen(function* () {
      const open = Effect.map(HtmlScene.make(PanelNoDeps, {}), s =>
        s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded([safeCopy])),
      )
      const first = yield* open
      const second = yield* open
      first
        .click(Locator.attr('data-leftovers-action', 'clear-thread'))
        .expect(Locator.attr('data-leftover', safeCopy.id))
        .toBeAbsent()
        .expectExact(LeaveThread.make({}), LoadLeftovers.make({ refresh: false, thread: '' }))
        .resolve(LeaveThread, PanelMessage.LeftThread())
        .emitted(IslandEvents.ParamsChanged({ params: { thread: '' } }))
        .resolve(LoadLeftovers, loaded())
        .expect(Locator.attr('data-leftovers-thread'))
        .toBeAbsent()
        .expect(Locator.attr('data-leftover', holdingWork.id))
        .toExist()
      second.expect(Locator.attr('data-leftovers-thread', 't1')).toExist().expect(Locator.attr('data-leftover', holdingWork.id)).toBeAbsent()
    }),
  )

  it('counts a row as safe only when nothing is at stake', () => {
    assert.deepStrictEqual(
      items.map(item => [item.id, item.commits ?? 0, item.ignoredFiles ?? 0, item.inUse ?? null]),
      [
        ['workspace:t1', 0, 0, null],
        ['jj-workspace:/dev/notrecode|agent-x', 2, 0, null],
        ['jj-workspace:/dev/notrecode|agent-y', 0, 1, null],
        ['workspace:t3', 0, 0, { by: 'node', pid: 4321 }],
      ],
    )
  })
})
