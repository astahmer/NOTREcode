// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { decodeUiSnapshot, uiSnapshotFindings } from '@notrecode/ui-control'
import { Effect } from 'effect'
import { WebItems, type WebListProvider, WebOverlays, webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import { bootModel } from './fixtures/shell-root.ts'
import { showThread, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'

/**
 * The frame the web surface publishes (golden rule 12): the rows a driver addresses by id, the overlays it may close, and
 * the composer's length -- never its text. The shell's real model is what the builder reads, so a field it drops and the
 * contract wants fails here instead of in a driver.
 */

/** The shell with one thread tab focused, running `runId` with `approval` parked, its message box holding `draft`. */
const withThread = (
  options: { readonly draft: string; readonly busy: boolean; readonly approval: string | null } = { draft: '', busy: false, approval: null },
) => {
  const shell = bootModel()
  const panel = ThreadPanelPart.init().model
  const tab = {
    ...panel,
    threadView: { ...panel.threadView, threadId: 't1', title: 'Fix the watcher', draft: options.draft, busy: options.busy },
    runControl: {
      ...panel.runControl,
      runId: options.busy || options.approval !== null ? 'run-1' : '',
      pendingApproval: options.approval === null ? null : { key: options.approval },
    },
  }
  return { ...shell, currentPanel: 'p1', threads: { p1: tab } }
}

const place = webPlaceOf('http://127.0.0.1:7340/threads?thread=t1')

describe('the web surface as a snapshot', () => {
  it('publishes a frame the contract accepts, naming its place and the panel that holds the keyboard', async () => {
    const model = withThread()
    const frame = webUiSnapshot(model, place, 3)
    assert.deepEqual(uiSnapshotFindings(frame), [])
    await Effect.runPromise(decodeUiSnapshot(frame))
    assert.deepEqual(frame.place, { _tag: 'web', url: '/threads?thread=t1', route: '/threads' })
    assert.equal(frame.surface, 'web')
    assert.equal(frame.revision, 3)
    assert.equal(frame.focus, 'p1')
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}:${String(item.selected)}`),
      [
        'tabs:p1:true',
        'column:default:true',
        'turnScope:all:true',
        'turnScope:users:false',
        'turnScope:questions:false',
        'turnScope:errors:false',
        'turnScope:edits:false',
        'messages:list:false',
        'effort:default:true',
        'agent:default:true',
      ],
    )
  })

  it('reports the composer by its length and never by its text', () => {
    const frame = webUiSnapshot(withThread({ draft: 'deploy the staging branch', busy: false, approval: null }), place, 1)
    assert.equal(frame.composerLength, 'deploy the staging branch'.length)
    assert.notInclude(JSON.stringify(frame), 'deploy the staging branch')
  })

  it('lists the gate a person answers, the run that holds it, and the file the composer carries', async () => {
    const model = withThread({ draft: 'go on', busy: true, approval: 'a7' })
    const tab = model.threads.p1
    assert.isDefined(tab)
    const listed = { ...model, threads: { p1: { ...tab, threadView: { ...tab.threadView, pending: [{}, {}] } } } }
    const frame = webUiSnapshot(listed, place, 2)
    assert.deepEqual(uiSnapshotFindings(frame), [])
    await Effect.runPromise(decodeUiSnapshot(frame))
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}`),
      [
        'tabs:p1',
        `attachments:0`,
        `attachments:1`,
        'runs:run-1',
        'column:default',
        'turnScope:all',
        'turnScope:users',
        'turnScope:questions',
        'turnScope:errors',
        'turnScope:edits',
        'messages:list',
        'approvals:a7',
        'effort:default',
        'agent:default',
      ],
    )
  })

  it('names the overlays the page stacks', () => {
    const model = withThread()
    const open = { ...model, palette: { ...model.palette, open: true }, settings: { ...model.settings, isOpen: true } }
    assert.deepEqual(
      webUiSnapshot(open, place, 0).overlays.map(overlay => overlay.id),
      [WebOverlays.palette, WebOverlays.settings],
    )
  })

  it('lists no thread row before a thread exists', () => {
    const shell = bootModel()
    const panel = ThreadPanelPart.init().model
    const frame = webUiSnapshot(
      {
        ...shell,
        currentPanel: 'p1',
        threads: {
          p1: panel,
        },
      },
      place,
      0,
    )
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}`),
      ['tabs:p1', 'column:default', `${WebItems.folder}:none`, `${WebItems.where}:folder`, `${WebItems.host}:local`, 'effort:default', 'agent:default'],
    )
    assert.equal(frame.composerLength, 0)
  })

  it("adds a plugin's list after the shell's rows, under the list its provider names, and only that list", () => {
    const provider: WebListProvider = { plugin: 'demo', list: 'demo.picks', rows: () => [{ id: 'one', selected: true }, { id: 'two' }] }
    const frame = webUiSnapshot(withThread(), place, 0, [provider])
    assert.deepEqual(uiSnapshotFindings(frame), [])
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}`),
      [
        'tabs:p1',
        'column:default',
        'turnScope:all',
        'turnScope:users',
        'turnScope:questions',
        'turnScope:errors',
        'turnScope:edits',
        'messages:list',
        'demo.picks:one',
        'demo.picks:two',
      ],
    )
    assert.isTrue(frame.items.find(item => item.id === 'one')?.selected)
  })

  it('names no place of its own until the shell says where it is', () => {
    const shell = bootModel()
    const frame = webUiSnapshot({ ...shell, currentPanel: '' }, webPlaceOf('http://127.0.0.1:7340/'), 0)
    assert.equal(frame.focus, null)
    assert.deepEqual(frame.items, [])
    assert.deepEqual(frame.place, { _tag: 'web', url: '/', route: '/' })
  })

  it('reads the Effect UI shell root’s Model unchanged: its first Model, and one thread tab on it', async () => {
    const shell = makeShellUpdate({
      registry: createRegistry<ShellBodyRequirements>(),
      shellActions: makeShellActions(Effect.succeed(() => [])),
      dialogs: makeDialogHost(),
    }).init('').model
    const empty = webUiSnapshot(shell, place, 0)
    assert.deepEqual(uiSnapshotFindings(empty), [])
    await Effect.runPromise(decodeUiSnapshot(empty))
    assert.equal(empty.focus, null)
    assert.deepEqual(empty.overlays, [])
    const tab = showThread(ThreadPanelPart.init().model, { threadId: 't1', title: 'Fix the watcher', choice: undefined, runId: '' })
    const frame = webUiSnapshot({ ...shell, currentPanel: 'p1', threads: { p1: { ...tab, threadView: { ...tab.threadView, draft: 'go' } } } }, place, 1)
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}`),
      [
        'tabs:p1',
        'column:default',
        'turnScope:all',
        'turnScope:users',
        'turnScope:questions',
        'turnScope:errors',
        'turnScope:edits',
        'messages:list',
        'effort:default',
        'agent:default',
      ],
    )
    assert.equal(frame.composerLength, 2)
  })
})
