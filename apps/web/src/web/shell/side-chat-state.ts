import { Command, Component } from '@effect/ui'
import { Effect, Schema } from 'effect'
import { deviceStore } from '@notrecode/web-plugin/device-store'

/**
 * The side chats open beside their threads on this device, and the column's width. Kept per browser like the context
 * column (`context-column-state.ts`): a phone and a desk want different columns, and a tab's own params would share them.
 */

export const OpenSideChat = Schema.Struct({
  /** The thread it belongs to. */
  main: Schema.String,
  threadId: Schema.String,
  /** The last message it shares with its thread (its `forkedFrom`): what comes after is its own. */
  after: Schema.Number,
  /** When it was made, in epoch milliseconds: it knows its thread up to then. */
  at: Schema.Number,
  /** Its thread was in the middle of a step then, and that step is not in it. */
  leftOut: Schema.Boolean,
  title: Schema.String,
})
export type OpenSideChat = typeof OpenSideChat.Type

export const SideChatColumn = Schema.Struct({
  /** The width the person dragged it to, in px; `null` is the default. */
  width: Schema.NullOr(Schema.Number),
  /** The one shown beside each thread, the last opened first. */
  open: Schema.Array(OpenSideChat),
})
export type SideChatColumn = typeof SideChatColumn.Type

/** The plugin that owns side chats: turned off, none is drawn and what was open is kept for when it is on again. */
export const sideChatPlugin = 'side-chat'

/** What a side chat is called until its first message names it, and what its bar says before any other title. */
export const sideChatLabel = 'Side chat'

export const sideChatColumnKey = 'notrecode.side-chat-column'

export const sideChatColumnDefault: SideChatColumn = { width: null, open: [] }

/**
 * The default width and the least a drag leaves it; the thread beside it bounds the rest (its container query). By default
 * neither of the two is a narrow pane (28rem) in a 1280 px window, so both keep their one-line controls.
 */
export const sideChatWidth = { initial: 450, min: 320, max: 960 } as const

/** Threads remembered with their side chat open: past these the one opened longest ago is forgotten, not deleted. */
const keptOpen = 50

const store = deviceStore(sideChatColumnKey, SideChatColumn, sideChatColumnDefault)

const openOf = (state: SideChatColumn, main: string): OpenSideChat | undefined => state.open.find(entry => entry.main === main)

const opened = (state: SideChatColumn, entry: OpenSideChat): SideChatColumn => ({
  ...state,
  open: [entry, ...state.open.filter(other => other.main !== entry.main)].slice(0, keptOpen),
})

const closed = (state: SideChatColumn, main: string): SideChatColumn => ({ ...state, open: state.open.filter(entry => entry.main !== main) })

const renamed = (state: SideChatColumn, threadId: string, title: string): SideChatColumn => ({
  ...state,
  open: state.open.map(entry => (entry.threadId === threadId ? { ...entry, title } : entry)),
})

const resized = (state: SideChatColumn, width: number | null): SideChatColumn => ({
  ...state,
  width: width === null ? null : Math.min(sideChatWidth.max, Math.max(sideChatWidth.min, Math.round(width))),
})

const sideSuffix = '-side'

/** The key of the side chat's view beside the thread tab `panel`, among the live thread views. */
const keyOf = (panel: string): string => `${panel}${sideSuffix}`

const isSide = (key: string): boolean => key.endsWith(sideSuffix)

/** The tab a live thread view is drawn in: its own, or for a side chat its thread's. */
const panelOf = (key: string): string => (isSide(key) ? key.slice(0, -sideSuffix.length) : key)

/** The side chats' kept state on this device: read once at boot, then the next state after each press. */
export class SideChatColumnStore {
  static readonly read = (): SideChatColumn => store.read()
  static readonly openOf = openOf
  static readonly opened = opened
  static readonly closed = closed
  static readonly renamed = renamed
  static readonly resized = resized
  static readonly widthOf = (state: SideChatColumn): number => state.width ?? sideChatWidth.initial
}

/** Names the live view of a side chat after the tab it is drawn in. */
export class SideChatKey {
  static readonly of = keyOf
  static readonly is = isSide
  static readonly panel = panelOf
}

export const RememberSideChatColumn = Command.make('RememberSideChatColumn', { args: { state: SideChatColumn } }, ({ state }) =>
  Effect.sync(() => store.write(state)).pipe(Effect.as(Component.noop)),
)
