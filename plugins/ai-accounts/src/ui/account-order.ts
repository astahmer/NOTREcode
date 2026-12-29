import { DragPreviews, type DropEdge } from '@notrecode/web-plugin/drag-preview'
import type { QuotaWindow } from '../contracts.ts'
import { QuotaSummary } from '../quota-summary.ts'

/** How the bar and the cards order an account: by most quota left first, or by the person's own order. */
type Sort = 'most-left' | 'mine'

type Group = 'usable' | 'unread' | 'spent' | 'out'

export interface OrderAccount {
  readonly id: string
  readonly enabled: boolean
  readonly exhausted: boolean
  readonly signedOut: boolean
  readonly windows: ReadonlyArray<QuotaWindow>
}

interface OrderPrefs {
  readonly order: ReadonlyArray<string>
  readonly pinned: ReadonlyArray<string>
  readonly sort?: Sort | undefined
}

interface Placement {
  readonly pinned: boolean
  readonly group: Group
}

const groupRank = { usable: 0, spent: 1, unread: 2, out: 3 } satisfies Record<Group, number>

const bindingWindow = (account: OrderAccount, now: number) => QuotaSummary.bindingWindow(account.windows, now)

const leftOf = (account: OrderAccount, now: number) => {
  const window = bindingWindow(account, now)
  return window === undefined ? 0 : QuotaSummary.percentLeft(window)
}

const resetOf = (account: OrderAccount, now: number) => bindingWindow(account, now)?.resetsAt ?? Number.POSITIVE_INFINITY

const compareNumber = (left: number, right: number) => (left < right ? -1 : left > right ? 1 : 0)

const groupOf = (account: OrderAccount, now: number): Group => {
  if (!account.enabled || account.signedOut) return 'out'
  const window = bindingWindow(account, now)
  const words = QuotaSummary.segment(account, now).words
  if (account.exhausted || words === 'limit' || (window !== undefined && QuotaSummary.isSpent(window, now))) return 'spent'
  return window === undefined ? 'unread' : 'usable'
}

const compareWithin = (a: OrderAccount, b: OrderAccount, group: Group, now: number) => {
  if (group === 'usable') {
    return compareNumber(leftOf(b, now), leftOf(a, now)) || compareNumber(resetOf(a, now), resetOf(b, now))
  }
  if (group === 'spent') return compareNumber(resetOf(a, now), resetOf(b, now))
  if (group === 'out') return compareNumber(Number(!a.enabled), Number(!b.enabled))
  return 0
}

const compareMostLeft = (a: OrderAccount, b: OrderAccount, now: number) => {
  const left = groupOf(a, now)
  const right = groupOf(b, now)
  if (left !== right) return groupRank[left] - groupRank[right]
  return compareWithin(a, b, left, now) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

const compareMine = (a: OrderAccount, b: OrderAccount, now: number, order: ReadonlyArray<string>) => {
  const at = order.indexOf(a.id)
  const other = order.indexOf(b.id)
  if (at !== -1 || other !== -1) {
    if (at === -1) return 1
    if (other === -1) return -1
    return compareNumber(at, other)
  }
  return compareMostLeft(a, b, now)
}

const sorted = <A extends OrderAccount>(options: {
  readonly accounts: ReadonlyArray<A>
  readonly prefs: OrderPrefs
  readonly now: number
}): ReadonlyArray<A> => {
  const { accounts, prefs, now } = options
  const pinned = new Set(prefs.pinned)
  const mine = prefs.sort === 'mine'
  return accounts.toSorted((a, b) => {
    const aPinned = pinned.has(a.id)
    const bPinned = pinned.has(b.id)
    if (aPinned !== bPinned) return aPinned ? -1 : 1
    if (!mine) return compareMostLeft(a, b, now)
    if (aPinned) return compareMine(a, b, now, prefs.order)
    const left = groupOf(a, now)
    const right = groupOf(b, now)
    if (left !== right) return groupRank[left] - groupRank[right]
    return left === 'usable' ? compareMine(a, b, now, prefs.order) : compareMostLeft(a, b, now)
  })
}

const canMove = (a: Placement, b: Placement): boolean => (a.pinned && b.pinned) || (!a.pinned && !b.pinned && a.group === 'usable' && b.group === 'usable')

const moved = <P extends OrderPrefs>(options: {
  readonly accounts: ReadonlyArray<OrderAccount>
  readonly prefs: P
  readonly now: number
  readonly shown: ReadonlyArray<string>
  readonly account: string
  readonly target: string
  readonly edge: DropEdge
}): P => {
  const { accounts, prefs, now, shown, account, target, edge } = options
  const byId = new Map(accounts.map(each => [each.id, each] as const))
  const dragged = byId.get(account)
  const over = byId.get(target)
  if (dragged === undefined || over === undefined) return prefs
  const place = (each: OrderAccount): Placement => ({ pinned: prefs.pinned.includes(each.id), group: groupOf(each, now) })
  if (!canMove(place(dragged), place(over))) return prefs
  const existing = new Set(byId.keys())
  const displayed = shown.filter(id => existing.has(id))
  const shownIds = new Set(displayed)
  for (const each of accounts.toSorted((a, b) => compareMostLeft(a, b, now))) {
    if (!shownIds.has(each.id)) displayed.push(each.id)
  }
  const base = prefs.sort === 'mine' ? [...prefs.order.filter(id => existing.has(id)), ...displayed.filter(id => !prefs.order.includes(id))] : displayed
  const order = DragPreviews.placed({ order: base, dragged: account, target, edge })
  if (order.every((id, index) => id === base[index])) return prefs
  return { ...prefs, order: [...order], sort: 'mine' }
}

export const AccountOrder = { groupOf, sorted, canMove, moved }
