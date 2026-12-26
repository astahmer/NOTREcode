import { type Component, UiSchema } from '@effect/ui'
import { type Effect, Schema } from 'effect'
import type { KernelClient } from './client.ts'
import { PaletteCommand } from './palette-command.ts'

/**
 * A thread shown beside the one it belongs to (the side chat's column): the page draws the column and both threads, the
 * plugin that owns such threads says which one to open, takes one away and draws the end of the column's header. It
 * exports them as `./side-thread`; the page loads the module with the first use and names no plugin
 * (`apps/web/src/web/side-threads.gen.ts`).
 */

export interface SideThread {
  /** The thread it belongs to. */
  readonly main: string
  readonly threadId: string
  /** The last message it shares with its thread: what comes after is its own. */
  readonly after: number
  /** When it was made, in epoch milliseconds: it knows its thread up to then. */
  readonly at: number
  /** Its thread was in the middle of a step then, and that step is not in it. */
  readonly leftOut: boolean
  readonly title: string
}

export const SideThreadBarProps = Schema.Struct({
  /** The thread the side thread belongs to. */
  main: Schema.String,
  side: Schema.String,
  title: Schema.String,
  /** Whether the messages it shares with its thread are drawn above its own. */
  shared: Schema.Boolean,
  /** On a phone the header starts with the way back, so the bar draws no Close and keeps its width for the title. */
  phone: Schema.Boolean,
  /** Tells the ids of two bars on one page apart. */
  scope: Schema.String,
})
export type SideThreadBarProps = typeof SideThreadBarProps.Type

/** A press in the bar is a page command, the one an agent or the palette runs. */
export const SideThreadBarEvents = UiSchema.TaggedEnum({ Ran: { command: PaletteCommand } })

type Client = KernelClient['Service']

/** What a plugin's `./side-thread` module exports as its default. */
export interface SideThreads {
  /** The side thread to show beside `main`, or null when there is none to show and the person was told why. */
  readonly open: (options: {
    readonly client: Client
    readonly main: string
    /** The side thread asked for; `''` for the latest one. */
    readonly side: string
    readonly fresh: boolean
  }) => Effect.Effect<SideThread | null>
  /** Takes one away with an Undo that opens it again; answers whether it went. */
  readonly discard: (options: { readonly client: Client; readonly main: string; readonly side: string }) => Effect.Effect<boolean>
  /** The side thread's title as stored now: no thread list holds it, so the page asks once it was named by its first message. */
  readonly titleOf: (options: { readonly client: Client; readonly threadId: string }) => Effect.Effect<string>
  readonly Bar: Component.Mountable<SideThreadBarProps, typeof SideThreadBarEvents.Type, KernelClient, never>
}
