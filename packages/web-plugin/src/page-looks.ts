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
  /** The button at the message box's start (`web.composerStart`): a round plus, or a bare paperclip. */
  { key: 'web.composerStart', attribute: 'data-composer-start', values: ['plus', 'clip'] },
  /** How the Settings dialog frames itself (`web.settingsFrame`): a centred dialog with its scope switch, or near the window's size with its nav alone. */
  { key: 'web.settingsFrame', attribute: 'data-settings-frame', values: ['dialog', 'wide'] },
  /** What Settings draws around a section (`web.settingsChrome`): its title bar, heading and search, or one crumb line. */
  { key: 'web.settingsChrome', attribute: 'data-settings-chrome', values: ['full', 'crumb'] },
  /** The day-and-time lines between a thread's messages (`web.timeDividers`). */
  { key: 'web.timeDividers', attribute: 'data-time-dividers', values: ['shown', 'hidden'] },
  /** The message box with the focus (`web.composerFocus`): the focus ring, or a lighter border alone. */
  { key: 'web.composerFocus', attribute: 'data-composer-focus', values: ['ring', 'quiet'] },
  /** The new-thread page's row under the message box (`web.startRow`): every chip at the start, or the folder at the start and the rest at the end. */
  { key: 'web.startRow', attribute: 'data-start-row', values: ['packed', 'spread'] },
  /** The model chip's name (`web.modelNames`): the whole id, or its last part alone. */
  { key: 'web.modelNames', attribute: 'data-model-names', values: ['full', 'short'] },
] as const

export type PageLook = (typeof pageLooks)[number]

/** The value `look` wears for a setting's value: the value itself when the look names it, else the look's first. */
export const lookValue = (look: PageLook, value: string | undefined): string => look.values.find(each => each === value) ?? look.values[0]

/** Wears each look's value, in the order of `pageLooks`. */
export const wearPageLooks = (values: ReadonlyArray<unknown>) =>
  Effect.sync(() => {
    const root = document.documentElement
    pageLooks.forEach((look, index) => {
      const value = values[index]
      root.setAttribute(look.attribute, lookValue(look, typeof value === 'string' ? value : undefined))
    })
  })
