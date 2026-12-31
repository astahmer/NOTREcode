/* oxlint-disable antislop/no-export-bag -- one state machine: `shared-panel.ts` runs these steps and is their only user, and a namespace class would only add a level between them. */
import type { SharedPanelEntry, SharedPanelFailure, SharedPanelRefused, SharedPanelsWatchElement } from '@notrecode/runtime-contracts/shared-panel-feed'
import { Equal, Predicate, type Schema } from 'effect'
import { isNotExposed } from './client.ts'
import { type ClientError, describeError } from './errors.ts'
import { passingDenials } from './passing-denials.ts'
import type { KeptChange, KeptPanel } from './shared-panel-kept.ts'

/** What one browser tab knows of a shared panel, and every step from one such state to the next, without any effect. */

/** Without `value` the key is removed. `base` is the revision of the key the change was made on, 0 for none. */
interface Change {
  readonly value?: Schema.Json
  readonly base: number
  /** It gives way when another client changed the key since `base`. */
  readonly held: boolean
  /** No person pressed for it: the page in this browser made it on its own, and it is recorded so. */
  readonly unpressed?: true
  /** Why this change was refused for good: shown until the key changes again or the server has a newer value. */
  readonly refused?: string
  /** The value it was made on, which a merge compares with the kept one. */
  readonly was?: Schema.Json
  /** Changes of one group are saved all together or not at all. */
  readonly group?: number
  /** How many times it was merged onto a newer value and sent again. */
  readonly tries?: number
}
type Changes = ReadonlyMap<string, Change>

export interface Call {
  readonly count: number
  readonly changes: Changes
  /** One change of a refused call, sent again without the others. */
  readonly single: boolean
  /** Nobody knows whether it was stored, so it goes out again with the same count. */
  readonly lost: boolean
  /** It holds a group: all of it is saved or none. */
  readonly together: boolean
  /** `PanelState.fulls` when it went out. */
  readonly fulls: number
}

export interface PanelState {
  readonly server: ReadonlyMap<string, SharedPanelEntry>
  /** Undefined until the first element came; null while nothing stands behind the id. */
  readonly panel: string | null | undefined
  /** The start of this person's own keys (`person/<id>/`), null when the kind keeps none per person (`sharedPanels.watch`). */
  readonly you: string | null
  readonly closed: string | null
  /** Shown here and never sent. */
  readonly local: Changes
  readonly sending: Call | undefined
  /** What a refused call held, to be sent one by one. */
  readonly singles: Changes
  /** Per key the newest change that was not sent yet. */
  readonly waiting: Changes
  /** Of the last call that went out. */
  readonly count: number
  readonly connected: boolean
  /** The entries are known as of this connection: read in full, or brought up to date from `since`. Before that a change is not known to be the newest. */
  readonly fresh: boolean
  /** How many times the entries were brought up to date: a full answer, or the first answer of a watch that resumed from `since`. */
  readonly fulls: number
  /** The newest revision the client holds once its last element was applied: a watch that starts again asks from here (`sinceOf`). */
  readonly upTo: number
  /** The server could not take a call now; the next one waits for the feed or for a while. */
  readonly paused: boolean
  /** The feed is known to bring nothing now. */
  readonly silent: boolean
  /** The first values took too long, so nothing is drawn as nothing. */
  readonly waited: boolean
  /** Undefined until it was asked. */
  readonly mayWrite: boolean | undefined
  readonly off: string | undefined
  /** What the server said when the feed failed, until it brings every entry again. */
  readonly unread: string | undefined
  /** The keys that start with it are changed from their revision (`sharePanel`'s `startsFrom`), null for none. */
  readonly startsFrom: string | null
  /** What the feed says of the values each person keeps: `shared` shows every vote to every reader; null when none is kept. */
  readonly personal: 'shared' | 'secret' | null
  /** The last group that was made. */
  readonly groups: number
  /** The change is still sent again by itself. */
  readonly failed: { readonly message: string } | undefined
  /** The values this person set that gave way to a newer one, by key (`undefined` removes it). Kept until Use mine or dismissal. */
  readonly gaveWay: GaveWay
  /** The words a person reads for a key in a notice, by key; a key with none reads as itself. */
  readonly labels: Labels
  /** This tab holds a copy of what waits: a reload sends it (`KeptPanel`). False until a copy was written. */
  readonly kept: boolean
  readonly views: number
  readonly ended: boolean
}

export type PanelError = SharedPanelRefused | SharedPanelFailure | ClientError

/** The person's own values that gave way, by key; `undefined` is a removal. Each is what the change was made as. */
type GaveWay = ReadonlyMap<string, Schema.Json | undefined>

export interface PanelNotice {
  readonly kind: 'off' | 'closed' | 'not-kept' | 'read-only' | 'failed' | 'offline' | 'gave-way'
  readonly text: string
}

/** The most changes the server takes in one call. */
const callSize = 500

const none: Changes = new Map()

export const emptyPanel: PanelState = {
  server: new Map(),
  panel: undefined,
  you: null,
  closed: null,
  local: none,
  sending: undefined,
  singles: none,
  waiting: none,
  count: 0,
  // Until the client says otherwise, so a first look does not flash "Not connected".
  connected: true,
  fresh: false,
  fulls: 0,
  upTo: 0,
  paused: false,
  silent: false,
  waited: false,
  mayWrite: undefined,
  off: undefined,
  unread: undefined,
  failed: undefined,
  startsFrom: null,
  personal: null,
  groups: 0,
  gaveWay: new Map(),
  labels: {},
  kept: false,
  views: 0,
  ended: false,
}

const heldBack = (changes: Changes): Changes => new Map([...changes].map(([key, change]) => [key, { ...change, held: true }]))
const revisionOf = (server: PanelState['server'], key: string) => server.get(key)?.revision ?? 0

/** A page writes its own value as `me/<name>`; it is kept under the person's key, which `you` names, and shown as `me/` again. */
const storedKey = (you: string | null, key: string) => (you !== null && key.startsWith('me/') ? `${you}${key.slice('me/'.length)}` : key)
const shownKey = (you: string | null, key: string) => (you !== null && key.startsWith(you) ? `me/${key.slice(you.length)}` : key)

/** From here on nobody knows whether what waits is the newest, so it gives way when somebody else was faster. */
const waitingHeldBack = (state: PanelState) => ({ singles: heldBack(state.singles), waiting: heldBack(state.waiting) })

/** Changes that the server does not have, or is not known to have. */
export const isPending = (state: PanelState) => state.sending !== undefined || state.singles.size > 0 || state.waiting.size > 0

const cannotWrite = (state: PanelState) => state.mayWrite === false || state.panel === null || state.closed !== null

/** Everything that was to be sent is only shown from now on. */
const keepHere = (state: PanelState): PanelState => ({
  ...state,
  local: new Map([...state.local, ...(state.sending?.changes ?? []), ...state.singles, ...state.waiting]),
  sending: undefined,
  singles: none,
  waiting: none,
})

/** A call on its way is left alone: its answer says what became of it. */
const settle = (state: PanelState): PanelState => {
  if (!cannotWrite(state)) return state
  return state.sending === undefined || state.sending.lost ? keepHere(state) : { ...keepHere({ ...state, sending: undefined }), sending: state.sending }
}

const store = (server: PanelState['server'], entries: ReadonlyArray<SharedPanelEntry>): PanelState['server'] => {
  const next = new Map(server)
  for (const entry of entries) {
    const known = next.get(entry.key)
    if (known === undefined || entry.revision > known.revision) next.set(entry.key, entry)
  }
  return next
}

/** A change nobody will send is shown until the server has something newer for its key. */
const dropPassed = (state: PanelState): PanelState => ({
  ...state,
  local: new Map([...state.local].filter(([key, change]) => revisionOf(state.server, key) <= change.base)),
})

/** Changes the server does not have, and that a closed tab would lose: the connection is gone, or this tab keeps no copy. */
export const isUnsaved = (state: PanelState) => isPending(state) && (!state.connected || !state.kept)

/** Whether a change made now may go out as a new one. */
export const isLive = (state: PanelState) => state.connected && state.fresh && !state.paused

/** Whether there is a call to send, and it may be sent. */
export const isReady = (state: PanelState) =>
  isLive(state) &&
  state.mayWrite !== undefined &&
  !cannotWrite(state) &&
  (state.sending === undefined ? state.singles.size > 0 || state.waiting.size > 0 : state.sending.lost)

/** Nobody looks, and nothing waits that could still be saved: with the plugin off it may never be. */
export const isIdle = (state: PanelState) => state.views === 0 && (!isPending(state) || state.off !== undefined)

export const changed = (state: PanelState, key: string, change: { readonly value?: Schema.Json; readonly held: boolean }, pressed: boolean): PanelState =>
  changedTogether(state, [[key, change]], pressed, false)

/** Several changes at once; with `together`, they are saved all or none. */
export const changedTogether = (
  state: PanelState,
  changes: ReadonlyArray<readonly [string, { readonly value?: Schema.Json; readonly held: boolean }]>,
  pressed: boolean,
  together: boolean,
): PanelState => {
  const named = changes.map(([key, change]) => [storedKey(state.you, key), change] as const)
  const keys = new Set(named.map(([key]) => key))
  const group = together ? state.groups + 1 : undefined
  const made = named.map(([key, change]): readonly [string, Change] => {
    const was = state.server.get(key)?.value
    return [
      key,
      {
        ...change,
        base: revisionOf(state.server, key),
        ...(was === undefined ? {} : { was }),
        ...(group === undefined ? {} : { group }),
        ...(pressed ? {} : { unpressed: true as const }),
      },
    ]
  })
  const others = (from: Changes) => new Map([...from].filter(([key]) => !keys.has(key)))
  return settle({
    ...state,
    groups: group ?? state.groups,
    // A new change on a key replaces what gave way on it; the others stay until the person uses or dismisses them.
    gaveWay: pressed ? new Map([...state.gaveWay].filter(([key]) => !keys.has(key))) : state.gaveWay,
    local: others(state.local),
    singles: others(state.singles),
    waiting: new Map([...others(state.waiting), ...made]),
  })
}

/**
 * Use mine: every value that gave way is set again as one group, from the revisions the server has now, so it saves over the
 * newer ones. `reachable` false (no connection, or the panel is not live) holds it back: it goes once the panel is reached,
 * and then only if nobody changed the keys meanwhile.
 */
export const useMine = (state: PanelState, reachable: boolean): PanelState => {
  if (state.gaveWay.size === 0) return state
  const changes = [...state.gaveWay].map(([key, value]) => [key, value === undefined ? { held: !reachable } : { value, held: !reachable }] as const)
  return { ...changedTogether(state, changes, true, true), gaveWay: new Map() }
}

/** Dismiss: the values that gave way are dropped and nothing is saved. */
export const dismissGaveWay = (state: PanelState): PanelState => (state.gaveWay.size === 0 ? state : { ...state, gaveWay: new Map() })

export const connection = (state: PanelState, connected: boolean): PanelState =>
  connected ? { ...state, connected } : { ...state, connected, fresh: false, silent: true, unread: undefined, ...waitingHeldBack(state) }

/**
 * What a watch that starts now asks from: the panel the client holds and the revision it applied last. Undefined while no
 * panel stands behind the id, when the feed answers in full.
 */
export const sinceOf = (state: PanelState): { readonly panel: string; readonly revision: number } | undefined =>
  typeof state.panel === 'string' ? { panel: state.panel, revision: state.upTo } : undefined

/**
 * Applies one element of the feed. A full answer replaces the entries; a partial one (after `since`, or a live change) only
 * adds what changed after it, so both end with the same entries. The first answer of a watch makes the entries known as of
 * this connection.
 */
export const received = (state: PanelState, element: SharedPanelsWatchElement): PanelState => {
  const server = store(element.all ? new Map() : state.server, element.entries)
  const next: PanelState = {
    ...state,
    server,
    panel: element.panel,
    you: element.you,
    closed: element.closed,
    upTo: element.upTo,
    personal: element.personal,
    // The first answer of a watch brings the entries up to date, in full or from `since`; a later element is one live change
    // and leaves the rest as it was, so `fulls` still tells whether a lost call's moment was read again.
    ...(element.all || !state.fresh ? { fresh: state.connected, fulls: state.fulls + 1, paused: false, silent: false, off: undefined, unread: undefined } : {}),
  }
  if (typeof state.panel !== 'string' || state.panel === element.panel) return settle(dropPassed(next))

  // The id stands for another panel now. What was made for the old one is not sent to the new one, and since the two
  // count their revisions apart, it is shown until the new one changes from here on.
  const kept = keepHere(next)
  const pending = new Set([...(state.sending?.changes.keys() ?? []), ...state.singles.keys(), ...state.waiting.keys()])
  const sentence = 'it was made for what was open here before. Make it again to save it here.'
  return {
    ...kept,
    local: new Map(
      [...kept.local].map(([key, change]) => [
        key,
        element.panel !== null && pending.has(key)
          ? { ...change, base: revisionOf(server, key), refused: sentence }
          : { ...change, base: revisionOf(server, key) },
      ]),
    ),
    failed: undefined,
  }
}

/** `mayWrite` false: the person may only read. */
export const rights = (state: PanelState, mayWrite: boolean): PanelState => settle({ ...state, mayWrite: state.mayWrite !== false && mayWrite })

export const waitedLong = (state: PanelState): PanelState => (state.panel === undefined ? { ...state, waited: true, silent: true } : state)

const offText = 'Changes here are not saved: the plugin that saves them is off. Enable it with `notre plugins enable shared-panels`.'

/**
 * The server tells only its owner that an operation is missing, so these words do not say why. They name no command: a view
 * draws a button for each one, and the server would refuse this person's press.
 */
const notServedText = 'Changes here are not saved: this server does not save them for you now. Ask its owner to turn on the plugin `shared-panels`.'

/** Why the plugin that keeps the panel, or the one that owns it, does not answer at all. */
const offOf = (error: PanelError): string | undefined => {
  if (error._tag === 'ResolutionError') return offText
  if (isNotExposed(error)) return notServedText
  return error._tag === 'SharedPanelRefused' && error.reason === 'unknown-kind' ? `${error.message} ${error.hint}` : undefined
}

/** A policy said no, which holds for the rest of the session. That the server does not serve the call may change: `offOf`. */
const isDenied = (error: PanelError) => error._tag === 'OperationDenied' && !passingDenials.has(error.by) && !isNotExposed(error)

/** The feed ended; what it brought stays on the screen. */
export const unfollowed = (state: PanelState, error: PanelError | undefined): PanelState => {
  const next = { ...state, fresh: false, silent: true, ...waitingHeldBack(state) }
  if (error === undefined) return next
  if (isDenied(error)) return rights(next, false)
  return { ...next, off: offOf(error) ?? state.off, unread: error._tag === 'Disconnected' ? undefined : describeError(error) }
}

/** How many waiting changes go in one call: at most `callSize`, cut between groups unless one group is larger. */
const cut = (source: ReadonlyArray<readonly [string, Change]>) => {
  if (source.length <= callSize) return source.length
  const groupAt = (index: number) => source[index]?.[1].group
  let size = callSize
  while (size > 0 && groupAt(size) !== undefined && groupAt(size) === groupAt(size - 1)) size -= 1
  return size === 0 ? callSize : size
}

/** The next call: a lost one first, unchanged, then the ones sent alone, then all that waits. */
export const take = (state: PanelState): readonly [Call | undefined, PanelState] => {
  if (!isReady(state)) return [undefined, state]
  if (state.sending !== undefined) {
    const again = { ...state.sending, lost: false, fulls: state.fulls }
    return [again, { ...state, sending: again }]
  }
  const single = state.singles.size > 0
  const source = [...(single ? state.singles : state.waiting)]
  const size = single ? 1 : cut(source)
  const count = state.count + 1
  const changes: Changes = new Map(source.slice(0, size))
  const together = [...changes.values()].some(change => change.group !== undefined)
  const call: Call = { count, changes, single, lost: false, together, fulls: state.fulls }
  const rest: Changes = new Map(source.slice(size))
  return [call, { ...state, count, sending: call, ...(single ? { singles: rest } : { waiting: rest }) }]
}

/** The changes of a call as the server takes them. */
export const wireChanges = (call: Call, startsFrom: string | null) =>
  [...call.changes].map(([key, { value, base, held, unpressed }]) => ({
    key,
    ...(value === undefined ? {} : { value }),
    ...(startsFrom !== null && key.startsWith(startsFrom) ? { from: base } : held ? { held: base } : {}),
    ...(unpressed === true ? { pressed: false as const } : {}),
  }))

/**
 * Puts this person's change on top of the value that was kept instead, or says that both changed the same: `undefined`.
 * `was` is what the change was made on.
 */
export type Merge = (change: {
  readonly key: string
  readonly mine: Schema.Json
  readonly was: Schema.Json | undefined
  readonly kept: Schema.Json
}) => Schema.Json | undefined

/** How many times a change is put on top of a newer value and sent again. */
const mergeTries = 3

interface Answer {
  readonly panel: string
  readonly changes: ReadonlyArray<{ readonly saved: boolean; readonly entry: SharedPanelEntry }>
}

/** Changes from a revision that were not saved, sent again: each one made anew on the kept value, or only held back by its group. */
const again = (state: PanelState, call: Call, answer: Answer, merge: Merge | undefined): Changes => {
  const { startsFrom } = state
  if (startsFrom === null) return none
  const next = new Map<string, Change>()
  const failed = new Set<number | string>()
  for (const { saved, entry } of answer.changes) {
    const mine = call.changes.get(entry.key)
    if (saved || mine === undefined || !entry.key.startsWith(startsFrom) || state.waiting.has(entry.key)) continue
    const tries = (mine.tries ?? 0) + 1
    // Its group gave way elsewhere: nobody changed this one, it goes again as it is.
    const merged =
      entry.revision === mine.base
        ? mine.value
        : mine.value === undefined || entry.value === undefined || merge === undefined || tries > mergeTries
          ? undefined
          : merge({ key: entry.key, mine: mine.value, was: mine.was, kept: entry.value })
    if (merged === undefined) failed.add(mine.group ?? entry.key)
    else {
      const was = entry.value
      next.set(entry.key, { ...mine, value: merged, base: entry.revision, tries, ...(was === undefined ? {} : { was }) })
    }
  }
  return new Map([...next].filter(([key, change]) => !failed.has(change.group ?? key)))
}

export const answered = (state: PanelState, call: Call, answer: Answer, merge?: Merge): PanelState => {
  // It was given up meanwhile, and the feed brings what it did.
  if (state.sending?.count !== call.count) return state
  const retried = again(state, call, answer, merge)
  // What gave way is kept with the person's value, so a change stale by hours is shown and can be used, never dropped quietly.
  // A call sent again is answered with what is there now, which somebody may have set since.
  const given = new Map<string, Schema.Json | undefined>()
  for (const { saved, entry } of answer.changes) {
    const mine = call.changes.get(entry.key)
    if (mine === undefined || state.waiting.has(entry.key) || retried.has(entry.key)) continue
    if (!saved || !Equal.equals(entry.value, mine.value)) given.set(entry.key, mine.value)
  }
  return settle(
    dropPassed({
      ...state,
      server:
        answer.panel === state.panel
          ? store(
              state.server,
              answer.changes.map(({ entry }) => entry),
            )
          : state.server,
      sending: undefined,
      waiting: new Map([...retried, ...state.waiting]),
      off: undefined,
      gaveWay: given.size === 0 ? state.gaveWay : new Map([...state.gaveWay, ...given]),
      failed: undefined,
    }),
  )
}

/** The call may have been stored or not: it goes out again, and then it must not undo what others set since. */
const lost = (state: PanelState, call: Call): PanelState => ({ ...state, sending: { ...call, lost: true, changes: heldBack(call.changes) } })

export const refused = (state: PanelState, call: Call, error: PanelError): PanelState => {
  if (state.sending?.count !== call.count) return state
  if (error._tag === 'Disconnected') {
    // Every entry may have been read again before this fiber got its turn; then that reading counts.
    return settle({ ...lost(state, call), fresh: state.fresh && state.fulls > call.fulls })
  }
  if (isDenied(error)) return rights(lost(state, call), false)
  if (error._tag === 'SharedPanelRefused') {
    if (error.reason === 'closed') return settle({ ...lost(state, call), closed: error.message })
    if (error.reason === 'unknown-panel') return settle({ ...lost(state, call), panel: null })
    if (error.reason === 'late') {
      // A later call of this client was stored already. Sending an older change again alone would store it over that.
      const changes = [...call.changes].filter(([key]) => !state.waiting.has(key))
      return dropPassed({
        ...state,
        sending: undefined,
        failed: undefined,
        local: new Map([...state.local, ...changes.map(([key, change]) => [key, { ...change, refused: error.message }] as const)]),
      })
    }
  }
  if (error._tag === 'InvalidInput' || (error._tag === 'SharedPanelRefused' && error.reason !== 'unknown-kind')) {
    // The same call would be refused for ever. One of its changes may be the reason, so each goes alone, once; a group
    // is never taken apart.
    if (call.changes.size > 1 && !call.together) {
      const singles = new Map([...call.changes].filter(([key]) => !state.waiting.has(key)))
      return { ...state, sending: undefined, singles, failed: undefined }
    }
    const message = error._tag === 'InvalidInput' ? describeError(error) : error.message
    return dropPassed({
      ...state,
      sending: undefined,
      failed: undefined,
      local: new Map([...state.local, ...[...call.changes].map(([key, change]) => [key, { ...change, refused: message }] as const)]),
    })
  }
  const off = offOf(error)
  return {
    ...lost(state, call),
    ...waitingHeldBack(state),
    paused: true,
    ...(off === undefined ? { failed: { message: describeError(error) } } : { off }),
  }
}

/** What to draw. Built from pairs, so a key named `__proto__` is a key like any other. */
export const shownValues = (state: PanelState) => {
  const values = new Map<string, Schema.Json>()
  const put = (key: string, value: Schema.Json | undefined) => (value === undefined ? values.delete(key) : values.set(key, value))
  for (const [key, entry] of state.server) put(shownKey(state.you, key), entry.value)
  for (const layer of [state.local, state.sending?.changes ?? none, state.singles, state.waiting]) {
    for (const [key, change] of layer) put(shownKey(state.you, key), change.value)
  }
  return {
    loaded: state.panel !== undefined || state.waited || state.off !== undefined,
    values: Object.fromEntries(values) satisfies Readonly<Record<string, Schema.Json>>,
  }
}

const sentence = (words: string) => (/[.!?…]$/u.test(words) ? words : `${words}.`)

/**
 * The line a kind of values each person keeps shows while everybody who reads the panel sees each vote (`shared`), null
 * otherwise. It stays up beside the notice: it says what the feed does, and a reader who may only read is told it too.
 */
export const ballotOf = (state: PanelState): string | null => (state.personal === 'shared' ? 'Everybody who can read this thread sees each vote.' : null)

/** The one thing to tell the person, the first that is true. */
export const noticeOf = (state: PanelState): PanelNotice | null => {
  if (state.off !== undefined) return { kind: 'off', text: state.off }
  if (Predicate.isNotNull(state.closed)) return { kind: 'closed', text: `${sentence(state.closed)} Changes here are not saved.` }
  if (state.panel === null) {
    return { kind: 'not-kept', text: 'Changes here are not saved: this thread does not know this panel. Open the thread again.' }
  }
  if (state.mayWrite === false) {
    return { kind: 'read-only', text: 'Changes here are not saved: you can read this thread, but not write in it.' }
  }
  if (state.failed !== undefined) return { kind: 'failed', text: `This change is not saved: ${state.failed.message}` }
  let refused: string | undefined
  for (const change of state.local.values()) if (change.refused !== undefined) refused = change.refused
  if (refused !== undefined) return { kind: 'failed', text: `This change is not saved: ${refused}` }
  if (state.silent && (isPending(state) || state.panel === undefined)) {
    if (state.unread !== undefined) {
      return { kind: 'failed', text: `Changes here are not saved now: ${sentence(state.unread)} This is tried again by itself; keep it open.` }
    }
    return state.kept
      ? { kind: 'offline', text: 'Not connected. Your changes are kept in this tab and saved when the connection is back.' }
      : { kind: 'offline', text: 'Not connected. Keep this open: your changes are saved when the connection is back.' }
  }
  return state.gaveWay.size > 0 ? { kind: 'gave-way', text: givenWayText(state.gaveWay, state.labels) } : null
}

const clip = (text: string) => (text.length > 80 ? `${text.slice(0, 79)}…` : text)

/** The words a person reads for a key in a notice, by key (`PanelOptions.labels`). */
export type Labels = Readonly<Record<string, string>>

/** The panel's labels from now on: a page or an option names them, and the notice reads them at once. */
export const labelled = (state: PanelState, labels: Labels): PanelState => ({ ...state, labels })

/** How a person's value reads in a notice: a switch as on or off, a text in quotes, a number as it is, anything else as changed. */
const valueWords = (value: Schema.Json | undefined): string => {
  if (typeof value === 'boolean') return value ? 'on' : 'off'
  if (typeof value === 'string') return clip(JSON.stringify(value))
  if (typeof value === 'number') return String(value)
  return 'changed'
}

/** Names the keys that gave way and shows the person's own values beside the newer ones, which the panel shows. */
const givenWayText = (given: GaveWay, labels: Labels): string => {
  const keys = [...given.keys()]
  const label = (key: string) => (Object.hasOwn(labels, key) ? labels[key] : undefined) ?? key
  const values = [...given].map(([key, value]) => `${label(key)} ${valueWords(value)}`)
  const names = keys.length === 1 ? `${label(keys[0] ?? '')} was` : `${keys.map(label).join(', ')} were`
  return `Not saved: ${names} changed elsewhere meanwhile, and the newer value is shown. Your ${keys.length === 1 ? 'value' : 'values'}: ${values.join(', ')}.`
}

const keptChanges = (changes: Changes): ReadonlyArray<KeptChange> =>
  [...changes].map(([key, { value, base, was, group, unpressed, tries }]) => ({
    key,
    base,
    ...(value === undefined ? {} : { value }),
    ...(was === undefined ? {} : { was }),
    ...(group === undefined ? {} : { group }),
    ...(unpressed === undefined ? {} : { unpressed }),
    ...(tries === undefined ? {} : { tries }),
  }))

/** What to keep of this state, undefined for nothing: `local` is only shown, and a panel nobody may write keeps nothing. */
export const keptOf = (state: PanelState, writer: string): KeptPanel | undefined => {
  if (!isPending(state) || cannotWrite(state)) return undefined
  const { sending } = state
  return {
    writer,
    count: state.count,
    groups: state.groups,
    sending: sending === undefined ? null : { count: sending.count, single: sending.single, together: sending.together, changes: keptChanges(sending.changes) },
    singles: keptChanges(state.singles),
    waiting: keptChanges(state.waiting),
  }
}

/** Every change made before a reload is held: like after a lost connection, nobody knows whether it is still the newest. */
const restoredChanges = (changes: ReadonlyArray<KeptChange>): Changes => new Map(changes.map(({ key, ...change }) => [key, { ...change, held: true }]))

const notNewer = (state: PanelState, changes: Changes): Changes => new Map([...changes].filter(([key]) => !state.waiting.has(key)))

/**
 * A new session's state with what the tab kept: the call that was out goes again as a lost one, with its count. A change
 * made while the entry was read stays on top of a kept one of its key.
 */
export const restored = (state: PanelState, kept: KeptPanel): PanelState => ({
  ...state,
  count: kept.count,
  groups: kept.groups + state.groups,
  sending:
    kept.sending === null
      ? undefined
      : {
          count: kept.sending.count,
          changes: restoredChanges(kept.sending.changes),
          single: kept.sending.single,
          together: kept.sending.together,
          lost: true,
          fulls: 0,
        },
  singles: notNewer(state, restoredChanges(kept.singles)),
  waiting: new Map([
    ...notNewer(state, restoredChanges(kept.waiting)),
    ...[...state.waiting].map(([key, change]) => [key, change.group === undefined ? change : { ...change, group: change.group + kept.groups }] as const),
  ]),
  kept: true,
})

/**
 * This session's state with what another page of the tab left once that page is gone, sent by this session's writer.
 * Every change is held, so the server keeps a newer value and skips one it holds already (the other page saved it). A
 * change made here since stays on top of a left one of its key.
 */
export const inherited = (state: PanelState, left: KeptPanel): PanelState => {
  const taken = new Set([...state.waiting.keys(), ...state.singles.keys(), ...(state.sending?.changes.keys() ?? [])])
  const shift = state.groups
  // A call that went together stays together: its changes get a group of their own.
  const together = left.sending?.together === true ? shift + left.groups + 1 : undefined
  const shifted = (change: KeptChange): KeptChange => (change.group === undefined ? change : { ...change, group: change.group + shift })
  const changes = [
    ...(left.sending?.changes ?? []).map(change => (together === undefined ? shifted(change) : { ...change, group: together })),
    ...left.singles.map(shifted),
    ...left.waiting.map(shifted),
  ].filter(change => !taken.has(change.key))

  return {
    ...state,
    groups: together ?? shift + left.groups,
    waiting: new Map([...state.waiting, ...restoredChanges(changes)]),
  }
}
