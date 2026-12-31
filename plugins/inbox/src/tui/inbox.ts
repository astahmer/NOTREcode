import { type ScreenRow, type ScreenRowsContext, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { InboxActions, type InboxItem, inboxList } from '../contracts.ts'

/**
 * The Inbox screen: what waits for the person, "needs you" first, as `inbox.list` answers it. Enter opens the row's
 * thread, `r` marks it read, and a row whose notice offers a one-press answer takes it on `a` (approve) or `d` (deny);
 * the first action that asks for a confirmation runs on `u`, after the second press. Keys come from the notice's own
 * action ids, so a plugin that publishes a notice (a sign-in request, a release) needs no code here.
 */

/** What a row's keys read: the item, the notice they answer, and the actions it offers now. */
const RowData = Schema.Struct({
  id: Schema.String,
  thread: Schema.NullOr(Schema.String),
  eventId: Schema.NullOr(Schema.String),
  oneClick: Schema.Array(Schema.String),
  confirmed: Schema.NullOr(Schema.String),
})
type RowData = typeof RowData.Type

const dataOf = (row: ScreenRow): RowData => ScreenSpecs.decode(RowData, row.data)

/**
 * The detail a row reads: who asks, the body, then the notice's subject while it waits on a decision -- the words the
 * person compares before answering (a sign-in's match code).
 */
const detailOf = (item: InboxItem, deciding: boolean): string =>
  [item.reason, item.body.replace(/\s+/gu, ' '), deciding ? item.notification?.subject.label : undefined]
    .filter(part => part !== undefined && part !== '')
    .join(' · ')

const rows = (output: Schema.Json, _also?: Schema.Json, context?: ScreenRowsContext): ReadonlyArray<ScreenRow> => {
  const now = context?.now ?? 0
  return ScreenSpecs.decode(inboxList.output, output).items.map(item => {
    const oneClick = InboxActions.oneClick(item, now).map(action => action.id)
    const [confirmed] = InboxActions.confirmed(item, now)
    return {
      key: item.id,
      label: `${item.needsYou ? '!' : ' '} ${item.title}`,
      detail: detailOf(item, oneClick.length > 0 || confirmed !== undefined),
      section: item.needsYou ? 'needs you' : 'unread',
      data: { id: item.id, thread: item.thread, eventId: item.notification?.eventId ?? null, oneClick, confirmed: confirmed?.id ?? null },
    }
  })
}

const offers = (action: string) => (row: ScreenRow) => dataOf(row).oneClick.includes(action)

/** One press of a notice's own action: the reference `inbox.act` re-checks against the notice it names. */
const act = (action: string) => (row: ScreenRow) => {
  const data = dataOf(row)
  return { id: data.id, eventId: data.eventId ?? '', action }
}

const inboxScreen: ScreenSpec = {
  id: 'inbox',
  title: 'Inbox',
  slash: 'inbox',
  load: { operation: 'inbox.list', input: () => ({ status: 'unread', limit: 50 }) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'inbox.list'),
  rows,
  open: row => dataOf(row).thread,
  empty: 'nothing waits for you: an approval, a failed run, a mention or a notification lands here',
  actions: [
    {
      key: 'r',
      label: 'Read',
      operation: 'inbox.markRead',
      input: row => ({ ids: [dataOf(row).id] }),
      confirm: false,
      after: 'reload',
    },
    {
      key: 'a',
      label: 'Approve',
      operation: 'inbox.act',
      input: act('approve'),
      confirm: false,
      human: true,
      after: 'reload',
      appliesTo: offers('approve'),
    },
    {
      key: 'd',
      label: 'Deny',
      operation: 'inbox.act',
      input: act('deny'),
      confirm: false,
      human: true,
      after: 'reload',
      appliesTo: offers('deny'),
    },
    {
      key: 'u',
      label: 'Run',
      operation: 'inbox.act',
      input: row => {
        const data = dataOf(row)
        return { id: data.id, eventId: data.eventId ?? '', action: data.confirmed ?? '', confirm: true }
      },
      confirm: true,
      human: true,
      after: 'reload',
      appliesTo: row => dataOf(row).confirmed !== null,
    },
  ],
}

export default inboxScreen
