import { Effect } from 'effect'

/**
 * The `web.*` settings that only change how the page looks, worn as one attribute each on the page's root, where the
 * views' own styles read them (`'[data-context-placement="card"] &'`). A value the setting does not name, unset
 * included, wears the first: today's look.
 */
export const pageLooks = [
  /** Where thread details show (`web.contextPlacement`): the docked column, or a card floating over the thread's top right. */
  { key: 'web.contextPlacement', attribute: 'data-context-placement', values: ['column', 'card'] },
  /** The lines under a reply (`web.replyMeta`): where and with which model it was answered, and its tool summary. */
  { key: 'web.replyMeta', attribute: 'data-reply-meta', values: ['shown', 'hidden'] },
  /** How a finished turn's work reads closed (`web.workSummary`): its call count on the head, or a line of what it did. */
  { key: 'web.workSummary', attribute: 'data-work-summary', values: ['counts', 'actions'] },
] as const

export type PageLook = (typeof pageLooks)[number]

/** The value `look` wears for a setting's value: the value itself when the look names it, else the look's first. */
export const lookValue = (look: PageLook, value: unknown): string =>
  typeof value === 'string' && (look.values as ReadonlyArray<string>).includes(value) ? value : look.values[0]

/** Wears each look's value, in the order of `pageLooks`. */
export const wearPageLooks = (values: ReadonlyArray<unknown>) =>
  Effect.sync(() => {
    const root = document.documentElement
    pageLooks.forEach((look, index) => root.setAttribute(look.attribute, lookValue(look, values[index])))
  })
