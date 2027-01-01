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
  /** The message box's inset (`web.composerPadding`): snug, or t3code's roomier two-line box. */
  { key: 'web.composerPadding', attribute: 'data-composer-padding', values: ['snug', 'roomy'] },
  /**
   * A phone's message box in an open thread (`web.phoneComposer`): words over their buttons, one line with send beside it,
   * or a short resting line that opens into the first when tapped.
   */
  { key: 'web.phoneComposer', attribute: 'data-phone-composer', values: ['stacked', 'inline', 'collapsed'] },
  /** Where the left sidebar draws its line (`web.sidebarLines`): over its foot, or at its edge beside the page. */
  { key: 'web.sidebarLines', attribute: 'data-sidebar-lines', values: ['foot', 'edge'] },
  /** A project without a picture (`web.projectBadge`): tinted initials, or a plain folder glyph. */
  { key: 'web.projectBadge', attribute: 'data-project-badge', values: ['initials', 'folder'] },
  /** A file a reply names (`web.pathLinks`): an inline code chip, or coloured text after a file icon. */
  { key: 'web.pathLinks', attribute: 'data-path-links', values: ['code', 'plain'] },
  /** The new-thread page's row under the message box (`web.startRow`): every chip at the start, or the folder at the start and the rest at the end. */
  { key: 'web.startRow', attribute: 'data-start-row', values: ['packed', 'spread'] },
  /** Where a new thread works, on the row under the message box (`web.startWorks`): the words "In the folder", or the checkout's branch at the start. */
  { key: 'web.startWorks', attribute: 'data-start-works', values: ['words', 'branch'] },
  /** The model chip's name (`web.modelNames`): the whole id, or its last part alone. */
  { key: 'web.modelNames', attribute: 'data-model-names', values: ['full', 'short'] },
  /** The sidebar's and the thread's top bars (`web.topBars`): 36–44 px with a line under the sidebar's, or 52 px with none. */
  { key: 'web.topBars', attribute: 'data-top-bars', values: ['ruled', 'open'] },
  /** Where a short thread sits (`web.threadStart`): at the foot by the message box, or under the header. */
  { key: 'web.threadStart', attribute: 'data-thread-start', values: ['bottom', 'top'] },
  /** A finished turn's "Worked for" row (`web.workRow`): the line alone, or with its end time and a line under it. */
  { key: 'web.workRow', attribute: 'data-work-row', values: ['plain', 'ruled'] },
  /** A setting's row in Settings (`web.settingsRows`): with where its value comes from and its Reset, or without. */
  { key: 'web.settingsRows', attribute: 'data-settings-rows', values: ['sourced', 'bare'] },
  /** How Settings draws a choice (`web.settingsControls`): a row of buttons, or a switch and a select. */
  { key: 'web.settingsControls', attribute: 'data-settings-controls', values: ['buttons', 'switches'] },
  /** The new-thread question's weight (`web.startHeading`): semibold, or regular with the project in bold. */
  { key: 'web.startHeading', attribute: 'data-start-heading', values: ['bold', 'regular'] },
  /** The terminal's frame (`web.terminalChrome`): a tab row, or a small floating cluster of buttons. */
  { key: 'web.terminalChrome', attribute: 'data-terminal-chrome', values: ['tabs', 'floating'] },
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
