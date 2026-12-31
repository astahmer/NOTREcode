import { Actions } from '../src/actions.ts'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { Leftover, LeftoverPreview, OverBudget } from '../src/contracts.ts'
import {
  CopyPath,
  PanelNoDeps,
  InspectLeftovers,
  LeaveThread,
  LoadLeftovers,
  OpenLeftovers,
  OpenSaved,
  PanelMessage,
  PreviewLeftovers,
  RunLeftovers,
  url,
} from '../src/ui/panel.ts'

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
  it.effect('groups unavailable kinds, preserves failures and treats a zero timestamp as unknown', () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(PanelNoDeps, {})
      scene.resolve(OpenLeftovers, PanelMessage.Opened(url.defaults)).resolve(
        LoadLeftovers,
        PanelMessage.Loaded({
          items: [{ ...safeCopy, since: 0 }],
          kinds: [
            ...['keeper-spool', 'keeper-log', 'claude-transcript'].map(kind => ({ kind, state: 'unavailable' as const, count: 0, message: null })),
            { kind: 'run', state: 'failed', count: 0, message: 'Retry' },
          ],
          overBudget: [],
          asOf: now,
          cached: false,
          now,
        }),
      )
      scene.expect(Locator.text('3 kinds skipped. Enable their plugins in Settings.')).toExist()
      scene.expect(Locator.text('run · failed: Retry')).toExist()
      scene.expect(Locator.text('unknown')).toExist()
    }),
  )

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
          title: 'Automation: check the build',
          plan: { verb: 'turn-off', label: 'Turn off', why: 'can be turned on again', tone: 'plain', by: null, credit: null },
        }),
      ]
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded(planned))
      s.expect(Locator.text('Turn off 1 automation · keep 1 branch')).toExist()
      s.expect(Locator.text('Could not be read')).toBeAbsent()
      s.expect(Locator.attr('data-leftover-verb', 'keep')).toExist()
      s.expect(Locator.text('Will turn off')).toExist()
      s.expect(Locator.text('bookmark x is kept: it is not on main.')).toExist()
      s.expect(Locator.attr('data-leftover-verb', 'turn-off')).toHaveText('Will turn off')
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
          title: 'Automation: check the build',
          plan: { verb: 'turn-off', label: 'Turn off', why: 'can be turned on again', tone: 'plain', by: null, credit: null },
        }),
        leftover({
          id: 'owned:tmp/a',
          title: 'Scratch folder',
          plan: { verb: 'delete', label: 'Delete', why: 'scratch files', tone: 'danger', by: null, credit: null },
        }),
      ]
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded(planned))
      s.expect(Locator.attr('data-leftovers-action', 'clean-up')).toHaveText('Clean up…')
      // One button confirms the whole clean-up: no row carries its own beside it.
      s.expect(Locator.attr('data-row-action', 'remove')).toBeAbsent()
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
      // The question names the clean-up, the button says what it does to each kind.
      s.expect(Locator.attr('data-receipt-run', 'remove')).toHaveText('Turn off 1 automation, delete 1 scratch folder')
      s.expect(Locator.attr('data-receipt', 'remove')).toHaveText(/^Clean up this thread\?/u)
      s.expect(Locator.attr('data-receipt-group', 'Automation: check the build')).toHaveText('Automation: check the build')
      s.expect(Locator.attr('data-receipt-group', 'Scratch folder')).toHaveText('Scratch folderscratch files')
      // What cannot be undone stands by name right above the button; what a failure skips names only the verbs planned.
      s.expect(Locator.attr('data-receipt-final', '')).toHaveText('Cannot be undone: deleting “Scratch folder”.')
      // And what a person can still get back, with the way to do it.
      s.expect(Locator.attr('data-receipt-back', '')).toHaveText('What you can recover: 1 automation, by turning it on again.')
      // A very low window hides that line and says the same in one, beside the button.
      s.expect(Locator.attr('data-receipt-final-short', '')).toHaveText('Deletes 1 scratch folder for good')
      s.expect(Locator.attr('data-receipt-failure', '')).toHaveText('If turning off the automation fails, nothing is deleted.')
      // What stays is part of the answer, with its reason.
      s.expect(Locator.attr('data-receipt-kept', 'Branch x')).toHaveText('Branch xbookmark x is kept: it is not on main.')
      // Every row stands under what happens to it, in the order the clean-up runs.
      s.expect(Locator.attr('data-receipt-section', 'turn-off')).toHaveText(/^Turn off1 automation· can be turned on again/u)
      s.expect(Locator.attr('data-receipt-section', 'delete')).toHaveText(/^Delete1 scratch folder/u)
      s.expect(Locator.attr('data-receipt-section', 'keep')).toHaveText(/^Keep1 branch· left as it is/u)
      // A refusal is said in the dialog, which covers the page's own error line, and its answers stay.
      s.click(Locator.attr('data-receipt-run', 'remove')).resolve(RunLeftovers, PanelMessage.Failed({ message: 'The list changed: read it again.' }))
      s.expect(Locator.attr('data-receipt-error', '')).toHaveText('The list changed: read it again.')
      // No key reaches the rows behind the question; Cancel takes it away and nothing ran.
      s.click(Locator.attr('data-receipt-cancel', '')).expect(Locator.attr('data-receipt', 'remove')).toBeAbsent()
    }),
  )

  it.effect('scene: the clean-up dialog offers Save files on a row it keeps for its files, and pressing it asks before copying', () =>
    Effect.gen(function* () {
      const wake = leftover({
        id: 'trigger:trg_1',
        kind: 'trigger',
        title: 'Automation: check the build',
        plan: { verb: 'turn-off', label: 'Turn off', why: 'can be turned on again', tone: 'plain', by: null, credit: null },
      })
      const brief = 'after.png, before.png, before.html, after.html, report.md'
      const why = `5 unsaved files: ${brief}. Save them and the folder can be deleted`
      const folder = leftover({
        id: 'workspace:t1',
        title: 'Compare the share dialog',
        path: '/dev/thread-t1',
        removable: false,
        ignoredFiles: 5,
        plan: { verb: 'keep', label: 'Keep', why, tone: 'warning', by: null, credit: null },
      })
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1', here: true })).resolve(LoadLeftovers, loaded([folder, wake]))
      s.click(Locator.attr('data-open-media', 't1')).emitted(IslandEvents.OpenPanel({ kind: 'media', params: { threadId: 't1', folder: 'yes' } }))
      s.click(Locator.attr('data-leftovers-action', 'clean-up')).resolve(
        PreviewLeftovers,
        PanelMessage.Previewed({
          receipt: {
            ...receipt,
            bytes: null,
            items: [{ id: wake.id, title: wake.title, path: null, outcome: 'will', commits: 0, files: 0, bytes: null, note: null }],
            counts: { will: 1, blocked: 0, skipped: 0 },
          },
        }),
      )
      const kept = Locator.attr('data-receipt-kept', folder.title)
      s.expect(kept).toHaveText(`${folder.title}${why}Folder ${folder.path}Save 5 files`)
      s.click(Locator.inside(kept, Locator.attr('data-row-action', 'rescue'))).expectExact(
        PreviewLeftovers.make({ action: 'rescue', ids: [folder.id], thread: 't1' }),
      )
      const saving: LeftoverPreview = {
        ...receipt,
        action: 'rescue',
        steps: ['rescue'],
        bytes: null,
        items: [{ id: folder.id, title: folder.title, path: folder.path ?? null, outcome: 'will', commits: 0, files: 5, bytes: null, note: brief }],
        counts: { will: 1, blocked: 0, skipped: 0 },
        savesTo: '/home/leftovers/rescued',
      }
      s.resolve(PreviewLeftovers, PanelMessage.Previewed({ receipt: saving }))
      s.expect(Locator.attr('data-receipt', 'rescue')).toHaveText(/^Save these 5 files\?/u)
      s.expect(Locator.attr('data-receipt-saves-to', '')).toHaveText(
        'Copies go to a new folder that clean-up never touches, in /home/leftovers/rescued. The originals stay where they are.',
      )
      s.expect(Locator.attr('data-receipt-run', 'rescue')).toHaveText('Save 5 files')
      // The question counts them, so the row names them and does not count again.
      s.expect(Locator.attr('data-receipt-group', folder.title)).toHaveText(`${folder.title}${brief}`)
      // Afterwards the page says where they are, with the way there.
      const savedTo = '/home/leftovers/rescued/t1-1'
      s.click(Locator.attr('data-receipt-run', 'rescue')).resolve(
        RunLeftovers,
        PanelMessage.Ran({ results: [{ id: folder.id, done: true, message: 'Saved 5 files.', savedTo }] }),
      )
      // The rows are the old ones until the list is read again, and the page says so.
      s.expect(Locator.attr('data-leftovers-panel', '')).toHaveAttribute('aria-busy', 'true')
      const freed = leftover({
        ...folder,
        removable: true,
        ignoredFiles: 0,
        gone: true,
        saved: { count: 5, places: [savedTo] },
        plan: {
          verb: 'delete',
          label: 'Delete',
          why: `Deletes its folder; its 5 files are saved in ${savedTo}`,
          tone: 'danger',
          by: null,
          credit: null,
        },
      })
      s.resolve(LoadLeftovers, loaded([freed, wake]))
      s.expect(Locator.attr('data-leftovers-panel', '')).toHaveAttribute('aria-busy', 'false')
      s.expect(Locator.attr('data-leftovers-notice', '')).toHaveText('Saved 5 files. The folder is still here: it is deleted when you confirm the clean-up.')
      s.expect(Locator.attr('data-leftovers-open-saved', savedTo)).toHaveText('Open saved files')
      // The file tools keep the installation's home closed, so the Files panel answered "secret": a folder window opens instead.
      s.click(Locator.attr('data-leftovers-open-saved', savedTo))
        .expectExact(OpenSaved.make({ path: savedTo }))
        .resolve(OpenSaved, PanelMessage.OpenedSaved({ hidden: ['.tmp'] }))
      s.expect(Locator.attr('data-leftovers-notice', '')).toHaveText(/^Opened the saved files\. \.tmp is hidden there: /u)
      // The row and the question before deleting say the same, and only what no copy holds is called final.
      s.expect(Locator.inside(Locator.attr('data-leftover', folder.id), Locator.attr('data-leftover-why', ''))).toHaveText(freed.plan?.why ?? '')
      s.click(Locator.attr('data-leftovers-action', 'clean-up')).resolve(
        PreviewLeftovers,
        PanelMessage.Previewed({
          receipt: {
            ...receipt,
            bytes: null,
            items: [{ id: folder.id, title: folder.title, path: folder.path ?? null, outcome: 'will', commits: 0, files: 0, bytes: null, note: null }],
            counts: { will: 1, blocked: 0, skipped: 0 },
          },
        }),
      )
      s.expect(Locator.attr('data-receipt-section', 'delete')).toHaveText(
        new RegExp(`${folder.title}Deletes its folder; its 5 files are saved in ${savedTo}Folder ${folder.path}$`, 'u'),
      )
      s.expect(Locator.attr('data-receipt-final', '')).toHaveText(
        `Cannot be undone: deleting the folder of “${folder.title}”, with any build output and caches in it.`,
      )
      s.expect(Locator.attr('data-receipt-back', '')).toHaveText('What you can recover: 5 files, from their copies.')
    }),
  )

  it.effect('scene: a page away from the server copies where the saved files are, and a file kept in the project opens the project', () =>
    Effect.gen(function* () {
      const savedTo = '/home/leftovers/rescued/t1-1'
      const saved = leftover({
        id: 'workspace:t1',
        title: 'Saved',
        path: '/dev/thread-t1',
        project: '/dev/app',
        gone: true,
        saved: { count: 5, places: [savedTo, '/dev/app'] },
      })
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded([saved]))
      // A window would open on the server's screen, not on this one.
      s.expect(Locator.attr('data-leftovers-open-saved', savedTo)).toHaveText('Copy folder path')
      s.click(Locator.attr('data-leftovers-open-saved', savedTo))
        .expectExact(CopyPath.make({ text: savedTo }))
        .resolve(CopyPath, PanelMessage.CopiedDone())
      s.click(Locator.attr('data-leftovers-open-saved', '/dev/app')).emitted(
        IslandEvents.OpenPanel({ kind: 'files', params: { threadId: 't1', path: '/dev/app' } }),
      )
    }),
  )

  it.effect('scene: a clean-up says who started it, once when one starter did it all and on each row when they differ', () =>
    Effect.gen(function* () {
      const wake = leftover({
        id: 'trigger:trg_1',
        title: 'Automation: check the build',
        plan: { verb: 'turn-off', label: 'Turn off', why: 'can be turned on again', tone: 'plain', by: 'tester', credit: null },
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
      one.expect(Locator.attr('data-leftovers-summary', '')).toHaveText(/Turn off 1 automation · delete 1 scratch folder · started by tester/u)
      one
        .expect(Locator.attr('data-receipt', 'remove'))
        .toHaveText(
          /^Clean up this thread\?(?!started by).*Cannot be undone: deleting “Scratch folder”\..*for goodCancelTurn off 1 automation, delete 1 scratch folder$/u,
        )
      one.expect(Locator.attr('data-receipt-group', 'Scratch folder')).toHaveText('Scratch folderscratch files')
      const two = yield* reviewed([{ ...wake, plan: { ...wake.plan!, credit: 'started by tester' } }, folder('builder', 'started by builder')])
      two.expect(Locator.attr('data-leftovers-summary', '')).toHaveText(/Turn off 1 automation · delete 1 scratch folder(?! · started)/u)
      two.expect(Locator.attr('data-receipt-group', 'Scratch folder')).toHaveText('Scratch folderscratch files · started by builder')
    }),
  )

  it.effect('scene: a branch kept for want of proof is compared with main where it is listed, in the review and in the confirmation', () =>
    Effect.gen(function* () {
      const why = 'Not known if it is on main. Compare them, then delete it yourself'
      const branch = leftover({
        id: 'owned:bookmark/x',
        title: 'Branch x',
        path: '/repo',
        removable: false,
        blocker: `${why}.`,
        plan: { verb: 'keep', label: 'Keep', why, tone: 'warning', by: null, credit: null },
      })
      const wake = leftover({
        id: 'trigger:trg_1',
        title: 'Automation: check the build',
        plan: { verb: 'turn-off', label: 'Turn off', why: 'can be turned on again', tone: 'plain', by: null, credit: null },
      })
      const commit = (id: string, landed: 'content' | 'no') => ({
        changeId: id,
        commitId: id,
        description: `feat: ${id}`,
        at: now,
        filesChanged: 1,
        insertions: 3,
        deletions: 1,
        landed,
        pushed: false,
      })
      const detail = { id: branch.id, path: '/repo', target: null, commits: [], files: [], inUse: null, sizeBytes: null, error: null }
      const s = yield* HtmlScene.make(PanelNoDeps, {})
      s.resolve(OpenLeftovers, PanelMessage.Opened({ ...url.defaults, thread: 't1' })).resolve(LoadLeftovers, loaded([branch, wake]))
      s.expect(Locator.attr('data-row-action', 'compare')).toHaveText('Compare with main')
      s.click(Locator.attr('data-leftovers-action', 'clean-up')).resolve(
        PreviewLeftovers,
        PanelMessage.Previewed({
          receipt: {
            ...receipt,
            bytes: null,
            items: [{ id: wake.id, title: wake.title, path: null, outcome: 'will', commits: 0, files: 0, bytes: null, note: null }],
            counts: { will: 1, blocked: 0, skipped: 0 },
          },
        }),
      )
      const kept = Locator.attr('data-receipt-kept', 'Branch x')
      s.expect(kept).toHaveText(`Branch x${why}Compare with main`)
      s.expect(Locator.attr('data-receipt-run', 'remove')).toHaveText('Turn off 1 automation')
      // Reading the branch is not the clean-up running: the confirm button keeps its words, and the question stays open.
      s.click(Locator.inside(kept, Locator.attr('data-row-action', 'compare'))).expectExact(InspectLeftovers.make({ id: branch.id, thread: 't1' }))
      s.expect(Locator.attr('data-receipt-run', 'remove')).toHaveText('Turn off 1 automation')
      s.resolve(
        InspectLeftovers,
        PanelMessage.LoadedDetail({ id: branch.id, detail: { ...detail, commits: [commit('aaaaaaaaaaaa', 'no'), commit('bbbbbbbbbbbb', 'content')] } }),
      )
      // The answer is taller than the button that asked for it: it scrolls itself into view.
      s.resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.expect(kept).toHaveText(/1 commit not on main, as last fetched:feat: aaaaaaaaaaaaaaaaaaa · .* · \+3 −1 · only on this machine$/u)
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

  it.effect('scene: 202 selected copies get one review and bounded, individually checked removals', () =>
    Effect.gen(function* () {
      const copies = Array.from({ length: 202 }, (_, index) => leftover({ id: `artifact:${String(index)}`, kind: 'artifact', sizeBytes: 1024 }))
      const s = yield* opened([...copies, holdingWork])
      s.click(Locator.attr('data-group-header', 'safe'))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-bulk-action', 'remove'))
        .expect(Locator.attr('data-receipt-run', 'remove'))
        .toHaveText('Remove 202 copies')
        .click(Locator.attr('data-receipt-run', 'remove'))
      for (let offset = 0; offset < copies.length; offset += 50) {
        const ids = copies.slice(offset, offset + 50).map(item => item.id)
        const { token } = Actions.receiptOf({ action: 'remove', ids, items: copies })
        s.expect(Locator.attr('data-removal-progress', ''))
          .toHaveText(new RegExp(`${String(offset)} of 202`, 'u'))
          .expectExact(RunLeftovers.make({ action: 'remove', ids, token, thread: '' }))
          .resolve(RunLeftovers, PanelMessage.Ran({ results: ids.map(id => ({ id, done: true, message: 'Removed' })), freedBytes: ids.length * 1024 }))
      }
      s.expect(Locator.attr('data-leftovers-notice', ''))
        .toHaveText(/Removed 202.*202/u)
        .resolve(LoadLeftovers, loaded([holdingWork]))
    }),
  )

  it.effect('scene: Clean up reviews only safe rows and unreadable copies offer Rescan', () =>
    Effect.gen(function* () {
      const blocked = leftover({ id: 'workspace:broken', removable: false, blocker: 'Check the repository and choose Rescan.' })
      const s = yield* opened([safeCopy, blocked, holdingWork])
      s.click(Locator.attr('data-leftovers-action', 'clean-up'))
        .expect(Locator.attr('data-receipt-run', 'remove'))
        .toHaveText('Remove 1 copy')
        .click(Locator.attr('data-receipt-cancel', ''))
        .click(Locator.attr('data-select', blocked.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-bulk-action', 'remove'))
        .expect(Locator.attr('data-receipt-final', ''))
        .toBeAbsent()
        .click(Locator.attr('data-receipt-rescan', ''))
        .resolve(LoadLeftovers, loaded([]))
    }),
  )

  it.effect('scene: selecting a row shows the bar, and Remove opens a receipt that names what it will do', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-select', holdingWork.id))
        .resolve(url.writing, undefined)
        .expect(Locator.attr('data-selection-bar', ''))
        .toExist()
        .click(Locator.attr('data-bulk-action', 'remove'))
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
        // A modal question: it covers the page, and its answers stand outside the list that scrolls.
        .expect(Locator.inside(Locator.attr('role', 'alertdialog'), Locator.attr('data-receipt', 'remove')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-receipt-list', ''), Locator.attr('data-receipt-run', 'remove')))
        .toBeAbsent()
      s.click(Locator.attr('data-receipt-cancel', '')).expect(Locator.attr('data-receipt', 'remove')).toBeAbsent()
    }),
  )

  it.effect('scene: a receipt folds identical names into one ×N row, drops a fact nobody needs, and names the bytes it frees', () =>
    Effect.gen(function* () {
      const s = yield* opened(
        [1, 2, 3].map(index =>
          leftover({
            id: `artifact:system-prompt-${String(index)}`,
            kind: 'artifact',
            title: 'system-prompt.md',
            sizeBytes: 1024,
          }),
        ),
      )
      s.click(Locator.attr('data-leftovers-action', 'clean-up'))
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
      s.click(Locator.attr('data-select', safeCopy.id))
        .resolve(url.writing, undefined)
        .click(Locator.attr('data-bulk-action', 'remove'))
        .click(Locator.attr('data-receipt-run', 'remove'))
        .resolve(RunLeftovers, PanelMessage.Ran({ results: [{ id: safeCopy.id, done: true, message: 'removed' }], freedBytes: 300_000_000 }))
        .expect(Locator.attr('data-leftovers-notice', ''))
        .toHaveText('Removed 1 · Skipped 0 · Freed 286.1 MiB.')
        .resolve(LoadLeftovers, loaded(items.filter(item => item.id !== safeCopy.id)))
    }),
  )

  it.effect('scene: a receipt row whose size nothing measured says nothing about bytes, never `? freed`', () =>
    Effect.gen(function* () {
      const s = yield* opened([leftover({ id: 'workspace:t9', title: 'agent-unmeasured', path: '/dev/w/t9' })])
      s.click(Locator.attr('data-leftovers-action', 'clean-up')).expect(Locator.attr('data-receipt-name', '')).toHaveText('agent-unmeasured')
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
        .resolve(LoadLeftovers, PanelMessage.ReadFailed({ message: 'KernelClientError: server restarted' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText(/^Couldn’t read the leftovers\. Nothing was removed\.\s*KernelClientError: server restarted\./u)
      // Answered, if with a failure: nothing still says it is reading, and Retry reads again.
      failed.expect(Locator.text('Reading what the installation no longer needs…')).toBeAbsent()
      failed.expect(Locator.attr('data-leftover-skeleton')).toBeAbsent()
      failed.expect(Locator.attr('data-leftovers-search')).toBeAbsent()
      failed.expect(Locator.attr('data-leftovers-panel')).toHaveAttribute('aria-busy', 'false')
      failed
        .click(HtmlLocator.role('button', { name: 'Retry' }))
        .expect(Locator.attr('data-leftover-skeleton'))
        .toHaveCount(6)
      failed.expect(Locator.attr('data-leftovers-panel', '')).toHaveAttribute('aria-busy', 'true')
      failed.expect(Locator.attr('role', 'alert')).toBeAbsent()
      failed.resolve(LoadLeftovers, loaded(items))
      failed.expect(Locator.attr('data-leftovers-panel', '')).toHaveAttribute('aria-busy', 'false')
      // Beside the rows of an earlier read, a refresh that fails names what failed on its one line.
      const stale = yield* opened()
      stale
        .click(HtmlLocator.role('button', { name: 'Rescan' }))
        .resolve(LoadLeftovers, PanelMessage.ReadFailed({ message: 'server restarted' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('Leftovers could not be read (server restarted).')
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
        // One row's own verb waits in its drawer, not beside the button that confirms them all.
        .expect(Locator.attr('data-row-action', 'remove'))
        .toBeAbsent()
        .click(Locator.attr('data-leftover-title', safeCopy.id))
        .resolve(InspectLeftovers, PanelMessage.LoadedDetail({ id: safeCopy.id, detail: null }))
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
