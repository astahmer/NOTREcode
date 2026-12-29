/* oxlint-disable antislop/no-export-bag -- one state machine: `shared-panel.ts` runs these steps and is their only user, and a namespace class would only add a level between them. */
import type { SharedPanelEntry, SharedPanelFailure, SharedPanelRefused, SharedPanelsWatchElement } from '@notrecode/runtime-contracts/shared-panel-feed'
import { Equal, Predicate, type Schema } from 'effect'
import { isNotExposed } from './client.ts'
import { type ClientError, describeError } from './errors.ts'
import { passingDenials } from './passing-denials.ts'

/** What one browser tab knows of a shared panel, and every step from one such state to the next, without any effect. */

/** Without `value` the key is removed. `base` is the revision of the key the change was made on, 0 for none. */
interface Change {
  readonly value?: Schema.Json
  readonly base: number
  /** It gives way when another client changed the key since `base`. */
  readonly held: boolean
  /** Why this change was refused for good: shown until the key changes again or the server has a newer value. */
  readonly refused?: string
}
type Changes = ReadonlyMap<string, Change>

export interface Call {
  readonly count: number
  readonly changes: Changes
  /** One change of a refused call, sent again without the others. */
  readonly single: boolean
  /** Nobody knows whether it was stored, so it goes out again with the same count. */
  readonly lost: boolean
  /** `PanelState.fulls` when it went out. */
  readonly fulls: number
}

export interface PanelState {
  readonly server: ReadonlyMap<string, SharedPanelEntry>
  /** Undefined until the first element came; null while nothing stands behind the id. */
  readonly panel: string | null | undefined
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
  /** Every entry was read since the connection was last made. Before that a change is not known to be the newest. */
  readonly fresh: boolean
  /** How many times every entry was read. */
  readonly fulls: number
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
  /** The change is still sent again by itself. */
  readonly failed: { readonly message: string } | undefined
  readonly gaveWay: boolean
  readonly views: number
  readonly ended: boolean
}

export type PanelError = SharedPanelRefused | SharedPanelFailure | ClientError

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
  paused: false,
  silent: false,
  waited: false,
  mayWrite: undefined,
  off: undefined,
  unread: undefined,
  failed: undefined,
  gaveWay: false,
  views: 0,
  ended: false,
}

const without = (changes: Changes, key: string): Changes => new Map([...changes].filter(([each]) => each !== key))
const heldBack = (changes: Changes): Changes => new Map([...changes].map(([key, change]) => [key, { ...change, held: true }]))
const revisionOf = (server: PanelState['server'], key: string) => server.get(key)?.revision ?? 0

/** From here on nobody knows whether what waits is the newest, so it gives way when somebody else was faster. */
const waitingHeldBack = (state: PanelState) => ({ singles: heldBack(state.singles), waiting: heldBack(state.waiting) })

/** Changes that the server does not have, or is not known to have. */
const isPending = (state: PanelState) => state.sending !== undefined || state.singles.size > 0 || state.waiting.size > 0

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
  settle({
    ...state,
    gaveWay: pressed ? false : state.gaveWay,
    local: without(state.local, key),
    singles: without(state.singles, key),
    waiting: new Map([...without(state.waiting, key), [key, { ...change, base: revisionOf(state.server, key) }]]),
  })

export const connection = (state: PanelState, connected: boolean): PanelState =>
  connected ? { ...state, connected } : { ...state, connected, fresh: false, silent: true, unread: undefined, ...waitingHeldBack(state) }

export const received = (state: PanelState, element: SharedPanelsWatchElement): PanelState => {
  const server = store(element.all ? new Map() : state.server, element.entries)
  const next: PanelState = {
    ...state,
    server,
    panel: element.panel,
    closed: element.closed,
    ...(element.all ? { fresh: state.connected, fulls: state.fulls + 1, paused: false, silent: false, off: undefined, unread: undefined } : {}),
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

const offText = 'Changes here are not saved: the plugin that saves them is off. Turn it on with `notre plugins enable shared-panels`.'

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

/** The next call: a lost one first, unchanged, then the ones sent alone, then all that waits. */
export const take = (state: PanelState): readonly [Call | undefined, PanelState] => {
  if (!isReady(state)) return [undefined, state]
  if (state.sending !== undefined) {
    const again = { ...state.sending, lost: false, fulls: state.fulls }
    return [again, { ...state, sending: again }]
  }
  const single = state.singles.size > 0
  const source = [...(single ? state.singles : state.waiting)]
  const size = single ? 1 : callSize
  const count = state.count + 1
  const call: Call = { count, changes: new Map(source.slice(0, size)), single, lost: false, fulls: state.fulls }
  const rest: Changes = new Map(source.slice(size))
  return [call, { ...state, count, sending: call, ...(single ? { singles: rest } : { waiting: rest }) }]
}

/** The changes of a call as the server takes them. */
export const wireChanges = (call: Call) =>
  [...call.changes].map(([key, { value, base, held }]) => ({ key, ...(value === undefined ? {} : { value }), ...(held ? { held: base } : {}) }))

interface Answer {
  readonly panel: string
  readonly changes: ReadonlyArray<{ readonly saved: boolean; readonly entry: SharedPanelEntry }>
}

export const answered = (state: PanelState, call: Call, answer: Answer): PanelState => {
  // It was given up meanwhile, and the feed brings what it did.
  if (state.sending?.count !== call.count) return state
  const gaveWay = answer.changes.some(
    // A call sent again is answered with what is there now, which somebody may have set since.
    ({ saved, entry }) => (!saved || !Equal.equals(entry.value, call.changes.get(entry.key)?.value)) && !state.waiting.has(entry.key),
  )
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
      off: undefined,
      gaveWay: state.gaveWay || gaveWay,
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
    // The same call would be refused for ever. One of its changes may be the reason, so each goes alone, once.
    if (call.changes.size > 1) {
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
  for (const [key, entry] of state.server) put(key, entry.value)
  for (const layer of [state.local, state.sending?.changes ?? none, state.singles, state.waiting]) {
    for (const [key, change] of layer) put(key, change.value)
  }
  return {
    loaded: state.panel !== undefined || state.waited || state.off !== undefined,
    values: Object.fromEntries(values) satisfies Readonly<Record<string, Schema.Json>>,
  }
}

const sentence = (words: string) => (/[.!?…]$/u.test(words) ? words : `${words}.`)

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
    return { kind: 'offline', text: 'Not connected. Keep this open: your changes are saved when the connection is back.' }
  }
  return state.gaveWay ? { kind: 'gave-way', text: 'This was changed elsewhere meanwhile. The newer value is shown.' } : null
}
