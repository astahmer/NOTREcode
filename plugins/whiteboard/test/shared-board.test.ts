import { assert, describe, it } from '@effect/vitest'
import { EventBus, EventBuses } from '@notrecode/events-bus'
import { localParticipant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { SharedPanelRefused, sharedPanelsSet } from '@notrecode/runtime-contracts/shared-panel-feed'
import { sharedPanelsPlugin } from '@notrecode/shared-panels'
import { sharedPanelsGet } from '@notrecode/shared-panels/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { threadsArchive, threadsCreate, threadsDelete } from '@notrecode/threads/contracts'
import { Effect, Exit, type Schema } from 'effect'
import { whiteboardCreate, whiteboardDraw, whiteboardList, whiteboardOpen, whiteboardRead, whiteboardUpdate } from '../src/contracts.ts'
import { whiteboardPlugin } from '../src/index.ts'
import { drawingOrder } from '../src/order.ts'
import { database } from './harness.ts'

const inThread = withInvocation({ participant: localParticipant, scope: { project: 'p1', thread: 't1' }, correlationId: 'test' })

const start = (withPanels = true) =>
  Effect.gen(function* () {
    const bus = yield* EventBuses.inProcess()
    return yield* makeKernel(withPanels ? [sharedPanelsPlugin(), whiteboardPlugin()] : [whiteboardPlugin()]).pipe(Effect.provideService(EventBus, bus))
  })

/** A board made before boards were drawn together: two boxes and an arrow, and a background. */
const oldBoard = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const board = yield* kernel.invoke(whiteboardCreate, { title: 'Pipeline' }).pipe(inThread)
    const drawn = yield* kernel.invoke(whiteboardDraw, {
      boardId: board.id,
      shapes: [
        { kind: 'rectangle', id: 'start', text: 'Start' },
        { kind: 'rectangle', id: 'end', text: 'End' },
        { kind: 'arrow', from: 'start', to: 'end' },
      ],
    })
    return yield* kernel.invoke(whiteboardUpdate, { boardId: board.id, expectedRevision: drawn.board.revision, appState: { viewBackgroundColor: '#fdf6e3' } })
  })

const change = (kernel: KernelShape, boardId: string, key: string, value: Schema.Json, from: number) =>
  kernel
    .invoke(sharedPanelsSet, {
      thread: 't1',
      kind: 'whiteboard',
      id: boardId,
      changes: [{ key, value, from }],
      write: { client: 'laptop', count: from + 1 },
    })
    .pipe(withInvocation({ participant: localParticipant, scope: {}, correlationId: 'test' }))

const withoutPlace = (elements: ReadonlyArray<Record<string, Schema.Json>>) => elements.map(({ index: _index, ...rest }) => rest)

describe('an old board drawn together', () => {
  it.effect('lists the current panel revision and live shapes alongside an uncopied board', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const original = yield* oldBoard(kernel)
      const boardId = original.id
      const local = yield* kernel.invoke(whiteboardCreate, { title: 'Local' }).pipe(inThread)
      yield* kernel.invoke(whiteboardOpen, { boardId })
      yield* kernel.invoke(whiteboardDraw, { boardId, shapes: [{ kind: 'rectangle', id: 'extra' }] })
      const { board } = yield* kernel.invoke(whiteboardRead, { boardId })
      assert.strictEqual(board.elementCount, original.elementCount + 1)

      const { boards } = yield* kernel.invoke(whiteboardList, { thread: 't1' })
      assert.deepStrictEqual(
        boards.find(each => each.id === boardId),
        board,
      )
      assert.deepStrictEqual(
        boards.find(each => each.id === local.id),
        local,
      )
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('is copied once when it is opened, reads the same after, and is closed to changes until then', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const board = yield* oldBoard(kernel)
      const before = yield* kernel.invoke(whiteboardRead, { boardId: board.id })

      const early = yield* Effect.flip(change(kernel, board.id, 'shape:start', { id: 'start' }, 0))
      assert.instanceOf(early, SharedPanelRefused)
      assert.strictEqual(early.reason, 'closed')

      // Two people open it at the same moment: one copy is made, and both draw on it.
      const [one, two] = yield* Effect.all([kernel.invoke(whiteboardOpen, { boardId: board.id }), kernel.invoke(whiteboardOpen, { boardId: board.id })], {
        concurrency: 'unbounded',
      })
      assert.deepStrictEqual([one.shared, two.shared, one.thread, one.notice], [true, true, 't1', null])

      const after = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      assert.deepStrictEqual(withoutPlace(after.scene.elements), withoutPlace(before.scene.elements))
      assert.deepStrictEqual(after.scene.appState, { viewBackgroundColor: '#fdf6e3' })
      assert.deepStrictEqual(after.texts, before.texts)
      const places = after.scene.elements.map(element => String(element['index']))
      assert.deepStrictEqual(places, places.toSorted(), 'each shape got a place, in the order the board drew them')

      // A shape changed from the revision it was copied at is taken, and what is read follows it.
      const first = after.scene.elements.find(element => element['id'] === 'start') ?? {}
      const moved = yield* change(kernel, board.id, 'shape:start', { ...first, x: 400 }, 1)
      assert.isTrue(moved.changes[0]?.saved)
      const read = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      assert.strictEqual(read.scene.elements.find(element => element['id'] === 'start')?.['x'], 400)

      // Copied again, nothing changes.
      assert.isTrue((yield* kernel.invoke(whiteboardOpen, { boardId: board.id })).shared)
      assert.strictEqual((yield* kernel.invoke(whiteboardRead, { boardId: board.id })).scene.elements.length, before.scene.elements.length)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('opens to look at only while drawing together cannot work, and its drawing stays where it was', () =>
    Effect.gen(function* () {
      const alone = yield* start(false)
      const board = yield* oldBoard(alone)
      const opened = yield* alone.invoke(whiteboardOpen, { boardId: board.id })
      assert.isFalse(opened.shared)
      assert.include(opened.notice ?? '', 'notre plugins enable shared-panels')

      const kernel = yield* start()
      const pictured = yield* oldBoard(kernel)
      yield* kernel.invoke(whiteboardUpdate, {
        boardId: pictured.id,
        expectedRevision: pictured.revision,
        files: { f1: { id: 'f1', mimeType: 'image/png', dataURL: 'data:image/png;base64,iVBORw0KGgo=' } },
      })
      const withPicture = yield* kernel.invoke(whiteboardOpen, { boardId: pictured.id })
      assert.isFalse(withPicture.shared)
      assert.include(withPicture.notice ?? '', 'notre plugins enable artifacts')
      assert.deepStrictEqual(Object.keys((yield* kernel.invoke(whiteboardRead, { boardId: pictured.id })).scene.files), ['f1'])

      // Not copied, it is still drawn on as before.
      const drawn = yield* Effect.exit(kernel.invoke(whiteboardDraw, { boardId: pictured.id, shapes: [{ kind: 'text', text: 'note' }] }))
      assert.isTrue(Exit.isSuccess(drawn))
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('stands for nothing under another owner than its own', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const board = yield* oldBoard(kernel)
      yield* kernel.invoke(whiteboardOpen, { boardId: board.id })
      const elsewhere = yield* Effect.flip(
        kernel
          .invoke(sharedPanelsSet, {
            project: 'p1',
            kind: 'whiteboard',
            id: board.id,
            changes: [{ key: 'view:background', value: '#000000' }],
            write: { client: 'laptop', count: 1 },
          })
          .pipe(withInvocation({ participant: localParticipant, scope: {}, correlationId: 'test' })),
      )
      assert.instanceOf(elsewhere, SharedPanelRefused)
      assert.strictEqual(elsewhere.reason, 'unknown-panel')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('a board whose thread is deleted for good', () => {
  it.effect('stays, with its drawing, and belongs to the installation from then on', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess()
      const kernel = yield* makeKernel([threadsPlugin, sharedPanelsPlugin(), whiteboardPlugin()]).pipe(Effect.provideService(EventBus, bus))
      const person = withInvocation({ participant: localParticipant, scope: {}, correlationId: 'test' })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Gone' }).pipe(person)
      const board = yield* kernel
        .invoke(whiteboardCreate, { title: 'Pipeline', thread: thread.id, shapes: [{ kind: 'rectangle', id: 'start', text: 'Start' }] })
        .pipe(person)
      assert.strictEqual((yield* kernel.invoke(whiteboardOpen, { boardId: board.id }).pipe(person)).thread, thread.id)
      const before = yield* kernel.invoke(whiteboardRead, { boardId: board.id })

      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(person)
      yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true }).pipe(person)

      const after = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      assert.deepStrictEqual([after.board.thread, after.board.project], [null, null])
      assert.deepStrictEqual(after.scene.elements, before.scene.elements)
      const opened = yield* kernel.invoke(whiteboardOpen, { boardId: board.id }).pipe(person)
      assert.deepStrictEqual([opened.shared, opened.thread, opened.project], [true, undefined, undefined])
      const panels = yield* kernel.invoke(sharedPanelsGet, { kind: 'whiteboard', panel: board.id }).pipe(person)
      const shapes = before.scene.elements.map(each => `shape:${String(each['id'])}`)
      assert.deepStrictEqual(Object.keys(panels.panels[0]?.values ?? {}).toSorted(), shapes.toSorted())
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('is named by the preview of the deletion, which changes nothing', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess()
      const kernel = yield* makeKernel([threadsPlugin, sharedPanelsPlugin(), whiteboardPlugin()]).pipe(Effect.provideService(EventBus, bus))
      const person = withInvocation({ participant: localParticipant, scope: {}, correlationId: 'test' })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Gone' }).pipe(person)
      yield* kernel.invoke(whiteboardCreate, { title: 'Pipeline', thread: thread.id, shapes: [{ kind: 'rectangle', id: 'start', text: 'Start' }] }).pipe(person)
      yield* kernel.invoke(threadsArchive, { thread: thread.id }).pipe(person)

      const preview = yield* kernel.invoke(threadsDelete, { threads: [thread.id] }).pipe(person)
      assert.deepStrictEqual(preview.purged, [])
      assert.deepStrictEqual(preview.preview?.[0]?.moves, ['The whiteboard “Pipeline” stays and moves to the installation, for whoever manages it.'])
      assert.strictEqual((yield* kernel.invoke(whiteboardList, {}).pipe(person)).boards[0]?.thread, thread.id, 'still in its thread')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('whose thread is gone already moves to the installation when it is copied, and is drawn on there', () =>
    Effect.gen(function* () {
      const bus = yield* EventBuses.inProcess()
      const kernel = yield* makeKernel([threadsPlugin, sharedPanelsPlugin(), whiteboardPlugin()]).pipe(Effect.provideService(EventBus, bus))
      const person = withInvocation({ participant: localParticipant, scope: {}, correlationId: 'test' })
      const board = yield* kernel
        .invoke(whiteboardCreate, { title: 'Pipeline', thread: 'a-thread-already-gone', shapes: [{ kind: 'rectangle', id: 'start', text: 'Start' }] })
        .pipe(person)

      const opened = yield* kernel.invoke(whiteboardOpen, { boardId: board.id }).pipe(person)
      assert.deepStrictEqual([opened.shared, opened.notice, opened.thread, opened.project], [true, null, undefined, undefined])
      const read = yield* kernel.invoke(whiteboardRead, { boardId: board.id }).pipe(person)
      assert.deepStrictEqual([read.board.thread, read.board.project], [null, null])
      const panels = yield* kernel.invoke(sharedPanelsGet, { kind: 'whiteboard', panel: board.id }).pipe(person)
      // The rectangle's own text is a bound label element with a generated id, so the panel holds it beside the rectangle.
      const keys = Object.keys(panels.panels[0]?.values ?? {})
      assert.include(keys, 'shape:start', 'the rectangle is copied into the installation')
      assert.strictEqual(keys.length, 2, 'the rectangle and its label, and nothing else')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})

describe('an agent on a board drawn together', () => {
  const opened = (kernel: KernelShape) =>
    Effect.gen(function* () {
      const board = yield* oldBoard(kernel)
      yield* kernel.invoke(whiteboardOpen, { boardId: board.id })
      return yield* kernel.invoke(whiteboardRead, { boardId: board.id })
    })
  const shape = (read: { readonly scene: { readonly elements: ReadonlyArray<Record<string, Schema.Json>> } }, id: string) =>
    read.scene.elements.find(element => element['id'] === id) ?? {}

  it.effect('replays the original draw before checking its now stale revision, even after another draw', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const { board } = yield* opened(kernel)
      const input = { boardId: board.id, shapes: [{ kind: 'text', text: 'Once' }] } as const
      const request = { ...input, expectedRevision: board.revision, idempotencyKey: 'first' }
      const first = yield* kernel.invoke(whiteboardDraw, request)
      const second = yield* kernel.invoke(whiteboardDraw, input)
      const third = yield* kernel.invoke(whiteboardDraw, input)
      assert.notDeepEqual(second.ids, third.ids)
      assert.deepStrictEqual(yield* kernel.invoke(whiteboardDraw, request), first)
      const after = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      assert.strictEqual(after.board.revision, third.board.revision)
      assert.strictEqual(after.board.elementCount, board.elementCount + 3)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('saves one drawing for concurrent calls with the same key', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const { board } = yield* opened(kernel)
      const draw = () => kernel.invoke(whiteboardDraw, { boardId: board.id, idempotencyKey: 'retry', shapes: [{ kind: 'rectangle' }] })
      const [first, retry] = yield* Effect.all([draw(), draw()], { concurrency: 'unbounded' })
      assert.deepStrictEqual(retry, first)
      const after = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      assert.strictEqual(after.board.elementCount, board.elementCount + 1)
      assert.strictEqual(after.board.revision, first.board.revision)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('keeps a draw answer across the first open and scopes it to its board', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const board = yield* oldBoard(kernel)
      const draw = (boardId: string) => kernel.invoke(whiteboardDraw, { boardId, idempotencyKey: 'same', shapes: [{ kind: 'text', text: 'Once' }] })
      const first = yield* draw(board.id)
      assert.deepStrictEqual(yield* draw(board.id), first)
      yield* kernel.invoke(whiteboardOpen, { boardId: board.id })
      assert.deepStrictEqual(yield* draw(board.id), first)
      const other = yield* opened(kernel)
      assert.strictEqual((yield* draw(other.board.id)).board.id, other.board.id)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it('repairs a whole tie in id order inside the gap without mutating the panel', () => {
    const shapes = ['c', 'a', 'b'].map(id => ({ id, index: 'a0', version: 7 }))
    const next = { id: 'next', index: 'a1', version: 3 }
    const { elements, repairsFor } = drawingOrder([next, ...shapes])
    assert.deepStrictEqual(
      elements.map(shape => shape['id']),
      ['a', 'b', 'c', 'next'],
    )
    const places = elements.map(shape => String(shape['index']))
    assert.deepStrictEqual(places, [...new Set(places)].toSorted())
    assert.strictEqual(elements.at(-1), next)
    assert.deepStrictEqual(
      shapes.map(shape => shape.index),
      ['a0', 'a0', 'a0'],
    )
    assert.deepStrictEqual(repairsFor([{ index: 'a2' }]), [])
    assert.deepStrictEqual(repairsFor([{ index: 'a0V' }]), elements.slice(0, 3))
  })

  it.effect('pins both tied neighbours with the insertion, keeping their versions and concurrent edits', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const before = yield* opened(kernel)
      const boardId = before.board.id
      yield* kernel.invoke(whiteboardUpdate, {
        boardId,
        expectedRevision: before.board.revision,
        elements: ['right', 'left'].map(id => ({ id, type: 'rectangle', index: 'b00' })),
      })
      const tied = yield* kernel.invoke(whiteboardRead, { boardId })
      const pair = tied.scene.elements.slice(-2)
      assert.deepStrictEqual(
        pair.map(element => element['id']),
        ['left', 'right'],
      )
      const places = pair.map(element => String(element['index']))
      assert.deepStrictEqual(places, ['b01', 'b02'])
      yield* kernel.invoke(whiteboardUpdate, { boardId, expectedRevision: tied.board.revision, elements: [{ id: 'right', type: 'rectangle', x: 42 }] })
      yield* kernel.invoke(whiteboardUpdate, { boardId, expectedRevision: tied.board.revision, elements: [{ id: 'middle', type: 'rectangle', index: 'b01V' }] })
      const after = yield* kernel.invoke(whiteboardRead, { boardId })
      assert.deepStrictEqual(
        after.scene.elements.slice(-3).map(element => element['id']),
        ['left', 'middle', 'right'],
      )
      assert.strictEqual(shape(after, 'right')['x'], 42)
      assert.strictEqual(shape(after, 'left')['version'], shape(tied, 'left')['version'])
      assert.strictEqual(shape(after, 'right')['index'], places[1])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('draws after the last shape, ties its arrow to the shape it starts on, and reports the revision of the panel', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const before = yield* opened(kernel)
      assert.isAbove(before.board.revision, 0, 'the copy gives each key a revision of its own; the board has the newest')

      const drawn = yield* kernel.invoke(whiteboardDraw, {
        boardId: before.board.id,
        expectedRevision: before.board.revision,
        shapes: [
          { kind: 'rectangle', id: 'review', text: 'Review' },
          { kind: 'arrow', from: 'start', to: 'review' },
        ],
      })
      const after = yield* kernel.invoke(whiteboardRead, { boardId: before.board.id })
      assert.strictEqual(after.board.revision, drawn.board.revision)
      assert.isAbove(drawn.board.revision, before.board.revision)
      assert.include(after.texts, 'Review')

      const places = before.scene.elements.map(element => String(element['index']))
      assert.isTrue(String(shape(after, 'review')['index']) > (places.toSorted().at(-1) ?? ''), 'the new shape is placed after the last one')
      const tied = shape(after, 'start')
      const arrow = drawn.ids[1] ?? ''
      assert.deepInclude(tied['boundElements'], { id: arrow, type: 'arrow' })
      assert.isAbove(Number(tied['version']), Number(shape(before, 'start')['version']), 'the editor draws the tied shape anew')

      const stale = yield* Effect.flip(
        kernel.invoke(whiteboardDraw, { boardId: before.board.id, expectedRevision: before.board.revision, shapes: [{ kind: 'text', text: 'late' }] }),
      )
      assert.strictEqual(stale._tag, 'StaleBoardRevision')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('refuses the id of a removed shape, as one in use', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const before = yield* opened(kernel)
      yield* kernel.invoke(whiteboardUpdate, { boardId: before.board.id, expectedRevision: before.board.revision, remove: ['end'] })
      const refused = yield* Effect.flip(kernel.invoke(whiteboardDraw, { boardId: before.board.id, shapes: [{ kind: 'rectangle', id: 'end' }] }))
      assert.strictEqual(refused._tag, 'BoardInputInvalid')
      assert.include(refused.message, 'was removed')
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('changes and removes only the shapes it names, and is refused whole when one of them changed since', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const before = yield* opened(kernel)
      const moved = yield* kernel.invoke(whiteboardUpdate, {
        boardId: before.board.id,
        expectedRevision: before.board.revision,
        elements: [{ ...shape(before, 'start'), x: 640 }],
        remove: ['end'],
      })
      const after = yield* kernel.invoke(whiteboardRead, { boardId: before.board.id })
      assert.strictEqual(after.board.revision, moved.revision)
      assert.strictEqual(shape(after, 'start')['x'], 640)
      assert.isTrue(shape(after, 'end')['isDeleted'])
      assert.strictEqual(after.scene.elements.length, before.scene.elements.length, 'a removed shape stays, marked removed')

      // A person moves the removed box back (its change was the last of the call, so it has the board's revision); an
      // agent that read it before cannot write over that.
      yield* change(kernel, before.board.id, 'shape:end', { ...shape(after, 'end'), isDeleted: false, x: 10 }, after.board.revision)
      const refused = yield* Effect.flip(
        kernel.invoke(whiteboardUpdate, {
          boardId: before.board.id,
          expectedRevision: after.board.revision,
          elements: [
            { ...shape(after, 'end'), x: 900 },
            { id: 'review', index: 'a9', type: 'rectangle' },
          ],
        }),
      )
      assert.strictEqual(refused._tag, 'StaleBoardRevision')
      assert.include(refused.message, 'end ("End")')
      const kept = yield* kernel.invoke(whiteboardRead, { boardId: before.board.id })
      assert.strictEqual(shape(kept, 'end')['x'], 10)
      assert.isUndefined(
        kept.scene.elements.find(element => element['id'] === 'review'),
        'nothing of the refused call was saved',
      )

      // A rename keeps the drawing where it is.
      const renamed = yield* kernel.invoke(whiteboardUpdate, { boardId: before.board.id, expectedRevision: kept.board.revision, title: 'Release' })
      assert.deepStrictEqual([renamed.title, renamed.revision], ['Release', kept.board.revision])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  it.effect('on a board nobody opened to draw together, changes and removes only the shapes it names too', () =>
    Effect.gen(function* () {
      const kernel = yield* start()
      const board = yield* oldBoard(kernel)
      const before = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      yield* kernel.invoke(whiteboardUpdate, {
        boardId: board.id,
        expectedRevision: board.revision,
        elements: [{ ...shape(before, 'start'), x: 5 }],
        remove: ['end'],
      })
      const after = yield* kernel.invoke(whiteboardRead, { boardId: board.id })
      assert.deepStrictEqual(
        [shape(after, 'start')['x'], shape(after, 'end')['isDeleted'], after.scene.elements.length],
        [5, true, before.scene.elements.length],
      )
      assert.deepStrictEqual(after.scene.appState, before.scene.appState)
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
