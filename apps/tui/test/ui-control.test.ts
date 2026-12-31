import { assert, describe, it } from '@effect/vitest'
import type { Thread } from '@notrecode/threads/contracts'
import { conformanceChecks, type UiControllerFixture, type UiControllerSignals } from '@notrecode/ui-control'
import { Deferred, Effect, Fiber, Schema } from 'effect'
import { type TuiAction, TuiActions } from '../src/app/actions.ts'
import { step } from '../src/app/loop.ts'
import { type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { TuiControl, TuiItems } from '../src/app/ui-control.ts'

/**
 * The terminal as a controller: the same nine conformance checks the page passes, the same order (decode, authority,
 * `when`, Messages, one revision) and the same answers. A paired agent reaches the terminal through `tui.call`, a person
 * through a key, and both end in the update `step`.
 */

const human = { id: 'local', kind: 'human' as const, installation: null }

const thread = (id: string, title: string): Thread => ({
  id,
  title,
  project: null,
  createdBy: human,
  createdAt: 0,
  updatedAt: 0,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

/** The terminal, booted on a thread list: no overlay, the composer empty. */
const boot = (): Model => ({
  ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }),
  threads: [thread('t1', 'Fix the flaky watcher test'), thread('t2', 'Port the inbox to the TUI')],
  selected: 't1',
})

/** A controller over one terminal: `signals` turns one palette run into work `settled()` has to wait for. */
const controller = (options: { readonly model?: Model; readonly signals?: UiControllerSignals } = {}) =>
  Effect.sync(() => {
    let model = options.model ?? boot()
    return {
      model: () => model,
      dispatch: (messages: ReadonlyArray<Msg>) =>
        Effect.gen(function* () {
          for (const message of messages) {
            // The slow command's work: the screen's palette row is not applied until the gate opens.
            if (message._tag === 'PaletteRun' && message.key === 'screen:health' && options.signals !== undefined) {
              yield* Deferred.succeed(options.signals.started, undefined)
              yield* Deferred.await(options.signals.gate)
            }
            model = step(model, message, []).model
          }
        }),
    }
  }).pipe(
    Effect.flatMap(shell =>
      TuiControl.make({
        model: shell.model,
        commands: TuiControl.commands,
        dispatch: shell.dispatch,
      }),
    ),
  )

describe('the terminal as a frame', () => {
  it('names its place, its overlay, the keys and the rows an agent may address', () => {
    const frame = TuiControl.snapshot(boot(), 4)
    assert.equal(frame.surface, 'tui')
    assert.deepEqual(frame.place, { _tag: 'tui', screen: 'thread' })
    assert.deepEqual(frame.overlays, [])
    assert.equal(frame.focus, 'composer')
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}:${String(item.selected)}`),
      ['threads:t1:true', 'threads:t2:false'],
    )
    assert.equal(frame.composerLength, 0)
  })

  it('reports the composer by its length and never by its text', () => {
    const model = { ...boot(), composer: { text: 'check the watcher', caret: 18 } }
    const frame = TuiControl.snapshot(model, 0)
    assert.equal(frame.composerLength, 'check the watcher'.length)
    assert.notInclude(JSON.stringify(frame), 'check the watcher')
  })

  it("lists the parked call, the run holding it and the thread's cards, not the starters of a thread", () => {
    const model: Model = {
      ...boot(),
      overlay: { _tag: 'Palette', query: { text: '', caret: 0 }, index: 0 },
      run: { runId: 'run-1', state: 'running', step: 1 },
      pending: { runId: 'run-1', key: 'a7', reason: 'wants to run the tests', request: null },
      cards: {
        thread: 't1',
        views: [
          {
            id: 'reviews.review',
            plugin: 'reviews',
            title: 'Review',
            icon: null,
            needs: 'coder · round 1',
            summary: null,
            delta: null,
            deltaTip: null,
            deltaShort: null,
            facts: [],
            rows: [],
            actions: [],
            island: null,
            strip: 'always',
          },
        ],
      },
      // SAFETY: a paste block is its marker here; the frame reads the index, and nothing else touches this model.
      pastes: [{ marker: 'p1', text: 'one', expanded: false } as NonNullable<Model['pastes']>[number]],
    }
    const frame = TuiControl.snapshot(model, 1)
    assert.deepEqual(frame.overlays, [{ id: 'palette', kind: 'Palette' }])
    assert.deepEqual(
      frame.items.map(item => `${item.list}:${item.id}`),
      ['threads:t1', 'threads:t2', 'runs:run-1', 'approvals:a7', 'cards:reviews.review', 'pastes:0'],
    )
    assert.isTrue(frame.items.some(item => item.list === TuiItems.approvals))
  })
})

/**
 * The commands an agent may run are the actions `actions.ts` declares, not a second hand list beside them: `tui.tools`
 * and `commands()` read one registry, so an action added there is a command here and neither channel can miss a verb the
 * other offers.
 */
describe('the terminal commands are the actions it declares', () => {
  const dispatchActions = TuiActions.list.filter((action): action is TuiAction & { readonly kind: 'dispatch' } => action.kind === 'dispatch')
  const declared = TuiControl.commands().map(binding => binding.command)

  // The two dialog verbs are the terminal's own, beside the rows `actions.ts` names: a question a plugin asked is no
  // palette action, and answering one is still a command an agent may reach when the request allows it.
  const dialogVerbs = ['dialog.choose']

  it('offers one command per dispatch action, and no other command an agent may run', () => {
    assert.deepEqual(
      declared.filter(command => command.authority === 'any').map(command => command.id),
      [...dispatchActions.map(action => action.name), ...dialogVerbs],
    )
  })

  it('takes each command label and input from its action, so the tool and the command cannot drift', () => {
    assert.deepEqual(
      JSON.stringify(
        declared
          .filter(command => command.authority === 'any' && !dialogVerbs.includes(command.id))
          .map(command => [command.id, command.label, Schema.toJsonSchemaDocument(command.input).schema]),
      ),
      JSON.stringify(dispatchActions.map(action => [action.name, action.title, action.inputSchema])),
    )
  })

  it('keeps a read a query, so the frame is no command', () => {
    assert.isTrue(TuiActions.list.some(action => action.name === 'tui.frame.read' && action.kind === 'read'))
    assert.notInclude(
      declared.map(command => command.id),
      'tui.frame.read',
    )
  })

  it('keeps the rows a person answers off the action registry', () => {
    const human = declared.filter(command => command.authority === 'human').map(command => command.id)
    assert.deepEqual(human, ['tui.interrupt', 'tui.approve', 'dialog.answer'])
    assert.isFalse(
      TuiActions.list.some(action => human.includes(action.name)),
      `a human-only command is also an agent action: ${human.join(', ')}`,
    )
  })

  it.effect('sends the Messages the action sends, so the derived binding reaches the update', () =>
    Effect.gen(function* () {
      const sent: Array<Msg> = []
      let model = boot()
      const terminal = yield* TuiControl.make({
        model: () => model,
        commands: TuiControl.commands,
        dispatch: messages =>
          Effect.sync(() => {
            for (const message of messages) {
              sent.push(message)
              model = step(model, message, []).model
            }
          }),
      })
      yield* terminal.run('tui.thread.archive', { thread: 't2' }, { _tag: 'human' })
      assert.deepEqual(sent, [{ _tag: 'ThreadArchive', thread: 't2' }])
      // The action's own refusal stays the command's: the terminal answers before it dispatches.
      const refused = yield* terminal.run('tui.thread.restore', { thread: 'nope' }, { _tag: 'agent', name: 'paired' }).pipe(Effect.flip)
      assert.equal(refused.code, 'precondition')
      assert.match(refused.message, /unknown thread nope/u)
      assert.equal(sent.length, 1)
    }),
  )
})

describe('the terminal as a controller', () => {
  const fixture: UiControllerFixture = {
    name: 'tui',
    make: signals =>
      controller({
        signals,
        // Booted with an overlay open and a turn running: the palette is what the guarded command needs closed, and the
        // run is what a person may end.
        model: { ...boot(), overlay: { _tag: 'Palette', query: { text: '', caret: 0 }, index: 0 }, run: { runId: 'run-1', state: 'running', step: 1 } },
      }),
    // Choosing a thread: any caller, and the frame shows the new row selected.
    open: { id: 'tui.thread.select', input: { thread: 't2' }, decoded: { thread: 't2' }, rejected: { thread: 5 } },
    // Ending a turn: a person answers it, and the frame this boots on runs none, so the action itself refuses the id.
    human: { id: 'tui.interrupt', input: { runId: 'run-1' }, decoded: { runId: 'run-1' }, rejected: { runId: '' } },
    // Nothing is parked on this terminal, so approving applies to no frame it can reach.
    guarded: {
      id: 'tui.approve',
      input: { runId: 'run-1', approval: 'a7' },
      decoded: { runId: 'run-1', approval: 'a7' },
      rejected: { runId: 'run-1', approval: '' },
    },
    // A palette run: the row opens the health screen, which is work `settled()` must see finish.
    slow: { id: 'tui.palette.run', input: { action: 'screen:health' }, decoded: { action: 'screen:health' }, rejected: { action: '' } },
  }

  // One test per check: a controller that fails one names it, instead of hiding behind a list.
  for (const check of conformanceChecks(fixture)) it.effect(check.name, () => check.run)

  it.effect('drives the update a key press drives: typing lands in the composer and in no frame', () =>
    Effect.gen(function* () {
      const terminal = yield* controller()
      const typed = yield* terminal.run('tui.composer.type', { text: 'run the tests' }, { _tag: 'agent', name: 'paired' })
      yield* terminal.settled()
      assert.equal(typed.snapshot.composerLength, 'run the tests'.length)
      assert.notInclude(JSON.stringify(typed.snapshot), 'run the tests')
      assert.deepEqual(typed.record, {
        seq: 0,
        id: 'tui.composer.type',
        caller: { _tag: 'agent', name: 'paired' },
        input: { text: 'run the tests' },
        outcome: 'applied',
        revisionBefore: 0,
        revisionAfter: 1,
      })
    }),
  )

  it.effect('refuses an agent the decision a person makes, and records why', () =>
    Effect.gen(function* () {
      const terminal = yield* controller()
      const refused = yield* terminal.run('tui.interrupt', { runId: 'run-1' }, { _tag: 'agent', name: 'paired' }).pipe(Effect.flip)
      assert.equal(refused.code, 'authority')
      assert.match(refused.hint, /Ask the person to press/u)
      const records = yield* terminal.records()
      assert.deepEqual(
        records.map(record => `${record.seq}:${record.id}:${record.outcome}:${record.refused}`),
        ['0:tui.interrupt:refused:authority'],
      )
    }),
  )

  it.effect('refuses a palette row this terminal does not offer, naming the rows it does', () =>
    Effect.gen(function* () {
      const terminal = yield* controller()
      const refused = yield* terminal.run('tui.palette.run', { action: 'no-such-row' }, { _tag: 'human' }).pipe(Effect.flip)
      assert.equal(refused.code, 'precondition')
      assert.match(refused.message, /unknown palette row no-such-row/u)
    }),
  )

  it.effect('answers with a signal only after the frame the work reached', () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>()
      const gate = yield* Deferred.make<void>()
      let model = boot()
      const terminal = yield* TuiControl.make({
        model: () => model,
        commands: TuiControl.commands,
        dispatch: messages =>
          Effect.gen(function* () {
            for (const message of messages) {
              if (message._tag === 'ThreadSelect') {
                yield* Deferred.succeed(started, undefined)
                yield* Deferred.await(gate)
              }
              model = step(model, message, []).model
            }
          }),
      })
      const call = yield* terminal.run('tui.thread.select', { thread: 't2' }, { _tag: 'human' }).pipe(Effect.forkChild)
      yield* Deferred.await(started)
      let settledYet = false
      const settling = yield* terminal.settled().pipe(Effect.andThen(Effect.sync(() => (settledYet = true))), Effect.forkChild)
      yield* Effect.yieldNow
      assert.isFalse(settledYet, 'settled resolved while the update still ran')
      yield* Deferred.succeed(gate, undefined)
      const done = yield* Fiber.join(call)
      yield* Fiber.join(settling)
      assert.isTrue(settledYet)
      assert.equal(done.snapshot.revision, 1)
      assert.isTrue(done.snapshot.items.some(item => item.list === TuiItems.threads && item.id === 't2' && item.selected === true))
    }),
  )
})
