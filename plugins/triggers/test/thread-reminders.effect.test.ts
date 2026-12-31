// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, beforeEach, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { stackBanner, stackCard, stackRow } from '@notrecode/web-plugin/stack-card'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { Effect } from 'effect'
import { threadRemindersItem } from '../src/ui-metadata.ts'
import threadRemindersIsland, {
  CancelReminder,
  ReadRemindersAgain,
  SetReminder,
  StartThreadReminders,
  ThreadReminders,
  ThreadRemindersMessage,
  ThreadRemindersNoDeps,
  TurnRemindersOn,
} from '../src/ui/thread-reminders.ts'

/**
 * The thread's automations in the stack above the composer, the triggers plugin's slot item: it lists what is armed for
 * the slot's thread folded to one line, runs one now, cancels one and arms another wake-up itself; an empty answer draws
 * nothing.
 */

const part = Locator.attr('data-part', 'reminders')

type Scene = Effect.Success<ReturnType<typeof started>>
type Loaded = Parameters<typeof ThreadRemindersMessage.Loaded>[0]
type Armed = Pick<Loaded, 'reminders'> & Partial<Loaded>

/** The list as the thread's read answers it, after `asked` actions of the person. */
const answered = (s: Scene, threadId: string, list: Armed, asked = 0) =>
  s.subscription(Subscription.keyOf('triggers', [threadId, asked]), ThreadRemindersMessage.Loaded({ off: [], archived: false, ...list }))

const started = (threadId: string, panel = 'p1') =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(ThreadRemindersNoDeps, {})

    s.expectHas(StartThreadReminders.make()).resolve(StartThreadReminders, ThreadRemindersMessage.Started({ threadId, panel }))

    return s
  })

// The page and this browser keep a strip's fold: each test starts with neither.
beforeEach(() => {
  StripFold.forgetPage()
  globalThis.localStorage?.clear()
})

describe('the thread automations dock item', () => {
  it.effect('sits in the composer dock between the goal and the queue, and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(threadRemindersItem, {
        _tag: 'SlotItem',
        plugin: 'triggers',
        slot: 'thread.composer.dock',
        id: 'triggers.reminders',
        rank: 300,
        folds: true,
        title: 'Triggers',
        source: { _tag: 'Island', module: '@notrecode/triggers/ui/thread-reminders' },
      })
      assert.strictEqual(threadRemindersIsland.component, ThreadReminders)
      assert.strictEqual(threadRemindersIsland.events, IslandEvents)
    }),
  )

  it.effect('draws nothing while nothing is armed', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      answered(s, 't1', { reminders: [] })
      s.expect(part).toHaveAttribute('hidden')
    }),
  )

  it.effect('mounted again, it stays as the person left it in that thread, whatever is armed meanwhile', () =>
    Effect.gen(function* () {
      const armed = (id: string) => ({ id, title: id, nextAt: 1_800_000, nextText: 'in 30m', summary: 'after 30 minutes', fires: 0 })
      const toggle = Locator.attr('data-reminders-action', 'toggle')
      const s = yield* started('t1')
      answered(s, 't1', { reminders: [armed('w1')] })
      const untouched = yield* started('t1', 'p2')
      answered(untouched, 't1', { reminders: [armed('w1')] })
      s.click(toggle)
      const again = yield* started('t1')
      answered(again, 't1', { reminders: [armed('w1'), armed('w2')] })
      again.expect(toggle).toHaveAttribute('aria-expanded', 'true')
      const other = yield* started('t2')
      answered(other, 't2', { reminders: [armed('w3')] })
      other.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      const otherTab = yield* started('t1', 'p2')
      answered(otherTab, 't1', { reminders: [armed('w1')] })
      otherTab.expect(toggle).toHaveAttribute('aria-expanded', 'false')
      const newTab = yield* started('t1', 'p3')
      answered(newTab, 't1', { reminders: [armed('w1')] })
      newTab.expect(toggle).toHaveAttribute('aria-expanded', 'true')
    }),
  )

  it.effect('lists what each automation will do and when it next fires, runs one now, cancels one, and arms another reminder', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      answered(s, 't1', {
        reminders: [
          { id: 'w2', title: 'Weekday triage', nextAt: 7_200_000, nextText: 'in 2h', summary: 'cron 0 9 * * 1-5', fires: 3 },
          { id: 'w1', title: 'Check the deploy', nextAt: 1_800_000, nextText: 'in 30m', summary: 'after 30 minutes', fires: 0 },
          { id: 'w3', title: 'PR review', nextAt: null, nextText: null, summary: 'PR astahmer/notrecode#12', fires: 0 },
        ],
      })
      // Folded, it is one line: how many, and the one that fires next; a press unfolds each row with its actions.
      s.expect(Locator.attr('data-reminders-action', 'toggle')).toHaveText('Triggers3Check the deploynext in 30m')
      s.expect(part).toHaveAttribute('class', `${stackCard} ${stackBanner.card}`)
      s.expect(Locator.attr('data-reminder', 'w2')).toBeAbsent()
      // Its chevron sits in the Working row's 28 px fold box, so the stacked rows' chevrons and words share columns.
      s.expect(Locator.attr('data-part', 'reminders-fold')).toHaveAttribute('class', stackRow.toggle)
      s.click(Locator.attr('data-reminders-action', 'toggle'))
      s.expect(Locator.attr('data-reminders-action', 'toggle')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-part', 'reminders-next')).toBeAbsent()
      // Unfolded, they read in the order they fire, so the folded line's next one leads.
      assert.deepStrictEqual(
        Locator.all(s.root, Locator.attr('data-reminder')).map(node => node.attrs?.['data-reminder']),
        ['w1', 'w2', 'w3'],
      )
      s.expect(Locator.attr('data-reminder', 'w2')).toHaveText('Weekday triagein 2hran 3×Run now')
      s.expect(Locator.attr('data-reminder', 'w2')).toHaveAttribute('class', stackBanner.row)
      s.expect(Locator.attr('data-reminder-when', 'w3')).toHaveText('PR astahmer/notrecode#12')
      // Run now fires it once and keeps it armed; Cancel disarms it; both read the list again.
      s.click(Locator.attr('aria-label', 'Run now: Weekday triage'))
      s.expectHas(CancelReminder.make({ id: 'w2', now: true })).resolve(CancelReminder, ThreadRemindersMessage.Acted())
      answered(
        s,
        't1',
        {
          reminders: [
            { id: 'w1', title: 'Check the deploy', nextAt: 1_800_000, nextText: 'in 30m', summary: 'after 30 minutes', fires: 0 },
            { id: 'w2', title: 'Weekday triage', nextAt: 7_200_000, nextText: 'in 2h', summary: 'cron 0 9 * * 1-5', fires: 4 },
          ],
        },
        1,
      )
      s.click(Locator.attr('aria-label', 'Disable: Check the deploy'))
      s.expectHas(CancelReminder.make({ id: 'w1' })).resolve(CancelReminder, ThreadRemindersMessage.Acted())
      answered(
        s,
        't1',
        {
          reminders: [{ id: 'w2', title: 'Weekday triage', nextAt: 7_200_000, nextText: 'in 2h', summary: 'cron 0 9 * * 1-5', fires: 4 }],
        },
        2,
      )
      s.expect(Locator.attr('data-reminder', 'w1')).toBeAbsent()
      // Remind offers three delays; a pick arms `wake.me` and reads the list again.
      s.click(Locator.attr('data-reminders-action', 'remind')).click(Locator.attr('data-remind-after', '2h'))
      s.expectHas(SetReminder.make({ threadId: 't1', after: '2h' })).resolve(
        SetReminder,
        ThreadRemindersMessage.Failed({ message: 'The reminder was not set: the connection dropped; retry when the dot turns green' }),
      )
      s.expect(Locator.attr('role', 'alert')).toHaveText(/The reminder was not set/u)
      s.expect(Locator.attr('data-remind-after', '2h')).toBeAbsent()
      // The list read next says nothing about the refused reminder, so its reason stays.
      answered(s, 't1', { reminders: [] }, 2)
      s.expect(Locator.attr('role', 'alert')).toHaveText(/The reminder was not set/u)
    }),
  )

  describe('what archiving the thread turned off', () => {
    const off = (id: string, title: string) => ({ id, title, nextAt: null, nextText: null, summary: 'after 30 minutes', fires: 0 })
    const line = Locator.attr('data-reminders-action', 'toggle')
    const allOn = Locator.attr('data-reminders-action', 'all-on')

    it.effect('is offered back once the thread is restored: all at once, one by one, or dismissed', () =>
      Effect.gen(function* () {
        const s = yield* started('t1')
        const both = [off('w1', 'Check the deploy'), off('w2', 'Weekday triage')]
        answered(s, 't1', { reminders: [], off: both })
        s.expect(line).toHaveText('Triggers2 disabled since archived')
        s.expect(allOn).toHaveText('Enable all')
        s.click(allOn)
        s.expectHas(TurnRemindersOn.make({ ids: ['w1', 'w2'] })).resolve(
          TurnRemindersOn,
          ThreadRemindersMessage.Failed({ message: 'Could not turn it on: the connection dropped' }),
        )
        s.expect(Locator.attr('role', 'alert')).toHaveText(/Could not turn it on/u)

        s.click(line)
        s.expect(line).toHaveText('Triggers')
        s.expect(allOn).toHaveText('Enable all')
        s.expect(Locator.attr('data-reminder-off', 'w1')).toHaveText('Check the deploydisabled · after 30 minutesEnable')
        s.click(Locator.attr('aria-label', 'Enable: Check the deploy'))
        s.expectHas(TurnRemindersOn.make({ ids: ['w1'] })).resolve(TurnRemindersOn, ThreadRemindersMessage.Acted())
        answered(s, 't1', { reminders: [{ ...off('w1', 'Check the deploy'), nextAt: 1_800_000, nextText: 'in 30m' }], off: [off('w2', 'Weekday triage')] }, 1)
        // One left, open: its own row turns it on, and the line counts both.
        s.expect(line).toHaveText('Triggers1 enabled · 1 disabled')
        // Run now would stand where Turn on was just pressed, so a second click would fire it: it comes once the line was folded.
        const runNow = Locator.attr('aria-label', 'Run now: Check the deploy')
        s.expect(runNow).toBeAbsent()
        s.expect(allOn).toBeAbsent()
        s.click(line)
        s.expect(line).toHaveText(/^Triggers1 enabled · 1 disabled/u)
        s.expect(allOn).toHaveText('Enable')
        s.click(line)
        s.expect(runNow).toExist()
        s.click(Locator.attr('aria-label', 'Dismiss: Weekday triage'))
        s.expectHas(CancelReminder.make({ id: 'w2' })).resolve(CancelReminder, ThreadRemindersMessage.Acted())
        answered(s, 't1', { reminders: [] }, 2)
        s.expect(part).toHaveAttribute('hidden')
      }),
    )

    it.effect('is only told while the thread is archived, because nothing can be turned on yet', () =>
      Effect.gen(function* () {
        const s = yield* started('t1')
        answered(s, 't1', { reminders: [], off: [off('w1', 'Check the deploy')], archived: true })
        s.expect(line).toHaveText('Triggers1 disabled while archived')
        s.expect(allOn).toBeAbsent()
        s.click(line)
        s.expect(Locator.attr('data-reminder-off', 'w1')).toHaveText('Check the deploydisabled · after 30 minutes')
      }),
    )
  })

  it.effect('a list whose reads fail for a while keeps its rows under one quiet line, which goes when an answer comes', () =>
    Effect.gen(function* () {
      const armed = { reminders: [{ id: 'w1', title: 'Check in', nextAt: 1_800_000, nextText: 'in 30m', summary: 'after 30 minutes', fires: 0 }] }
      const s = yield* started('t1')
      answered(s, 't1', armed)
      const told = (state: 'none' | 'waits') => s.subscription(Subscription.keyOf('trouble', 't1'), ThreadRemindersMessage.TroubleChanged({ state }))
      const line = Locator.attr('data-stale-line', 'waits')
      told('waits')
      s.expect(line).toHaveText('Triggers may be out of date. Trying again.Retry')
      s.expect(Locator.attr('role', 'alert')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'reminders-count')).toHaveText('1')
      s.click(Locator.attr('aria-label', 'Retry: Triggers')).expectHas(ReadRemindersAgain.make({ threadId: 't1' }))
      s.resolve(ReadRemindersAgain, ThreadRemindersMessage.Asked())
      told('none')
      s.expect(line).toBeAbsent()
    }),
  )

  it.effect('a thread with nothing armed says nothing when its reads fail', () =>
    Effect.gen(function* () {
      const s = yield* started('t1')
      answered(s, 't1', { reminders: [] })
      s.subscription(Subscription.keyOf('trouble', 't1'), ThreadRemindersMessage.TroubleChanged({ state: 'waits' }))
      s.expect(Locator.attr('data-stale-line', 'waits')).toBeAbsent()
    }),
  )

  it.effect('two instances keep their own thread and their own open picker', () =>
    Effect.gen(function* () {
      const one = yield* started('t1')
      const two = yield* started('t2')
      answered(one, 't1', {
        reminders: [{ id: 'w1', title: 'Check in', nextAt: 1_800_000, nextText: 'in 30m', summary: 'after 30 minutes', fires: 0 }],
      })
      answered(two, 't2', {
        reminders: [{ id: 'w9', title: 'Hourly sweep', nextAt: 3_600_000, nextText: 'in 1h', summary: 'every 1 hour', fires: 1 }],
      })
      one.click(Locator.attr('data-reminders-action', 'toggle')).click(Locator.attr('data-reminders-action', 'remind'))
      two.click(Locator.attr('data-reminders-action', 'toggle'))
      one.expect(Locator.attr('data-remind-after', '30m')).toExist()
      two.expect(Locator.attr('data-remind-after', '30m')).toBeAbsent()
      two.expect(Locator.attr('data-reminders-action', 'remind')).toHaveAttribute('aria-expanded', 'false')
      two.click(Locator.attr('aria-label', 'Disable: Hourly sweep')).expectHas(CancelReminder.make({ id: 'w9' }))
      one.expect(Locator.attr('data-reminder', 'w1')).toExist()
      two.resolve(CancelReminder, ThreadRemindersMessage.Acted())
      answered(two, 't2', { reminders: [] }, 1)
      two.expect(Locator.attr('data-reminder', 'w9')).toBeAbsent()
      one.expect(Locator.attr('data-reminder', 'w1')).toExist()
    }),
  )
})
