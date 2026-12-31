import type { PageLookName } from '@notrecode/runtime-contracts/page-parts'

/** A four-point spark, the mark a finished turn's line and a running turn's line lead with. */
const sparkMask = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 1.5c.9 6.2 4.3 9.6 10.5 10.5-6.2.9-9.6 4.3-10.5 10.5-.9-6.2-4.3-9.6-10.5-10.5C7.7 11.1 11.1 7.7 12 1.5z'/%3E%3C/svg%3E") center / contain no-repeat`

/**
 * Each look's rules (`web.looks`), as plain CSS on the page's token names, matched only while the root names the look in
 * `data-page-looks`. They find the parts by the `data-part` and ids the page already draws, never by a generated class.
 */
export const pageLookRules = {
  // The field alone, boxed, with the row of controls under it instead of inside one card; Enter sends on a wide page.
  'flat-composer': [
    `[data-part='composer-card'] { background: transparent !important; border-color: transparent !important; box-shadow: none !important; outline: none !important; padding: 0 !important; }`,
    `[data-part='composer-card'] > [data-part='composer-resize'] { display: none; }`,
    `[data-part='composer-card'] > [data-composer-island] { background: var(--notre-color-bg-raised); border: 1px solid var(--notre-color-border); border-radius: var(--notre-radius-lg); }`,
    `[data-part='composer-card']:focus-within > [data-composer-island] { border-color: var(--notre-color-border-strong); }`,
    `[data-part='composer-card'] > [data-part='composer-bar'] { padding-inline: 0 !important; padding-top: 2px !important; padding-bottom: 0 !important; }`,
    // Enter sends on a wide page, so Send leaves the row; Stop stays while a turn runs.
    `@media (min-width: 768px) { [data-part='composer-bar'] [data-ui-item='core:send']:not(:has(#interrupt)) { display: none; } }`,
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) { padding-bottom: var(--notre-space-2) !important; } }`,
    // On a wide page the approval mode leads the row under the field, then the bar's own controls, the model last.
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) { flex-flow: row wrap !important; align-items: center; } }`,
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) > *, :has(> [data-part='meter-line']) > [data-ui-region] > [data-ui-item] > * { flex-basis: 100%; min-width: 0; } }`,
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) > [data-ui-region] > [data-ui-item] > [data-part='composer-card'] { display: contents !important; } }`,
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) > [data-ui-region] > [data-ui-item] > [data-part='composer-card'] > * { flex-basis: 100%; } }`,
    `@media (min-width: 768px) { [data-part='meter-line'] { flex: none !important; flex-basis: auto !important; order: 1; min-height: 32px !important; padding-block: 0 !important; padding-inline: 0 !important; align-items: center; } }`,
    // The bar lends its two ends to that row, as the desktop app reads it: the mode, then `+`, the model at the far end.
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) > [data-ui-region] > [data-ui-item] > [data-part='composer-card'] > [data-part='composer-bar'] { display: contents !important; } }`,
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) [data-part='composer-bar'] > div:first-child { order: 2; flex: none; margin-top: 0; } }`,
    `@media (min-width: 768px) { :has(> [data-part='meter-line']) [data-part='composer-bar'] > div:last-child { order: 3; flex: none; margin-top: 0; margin-left: auto; align-items: center; } }`,
    // The model's words share the mode's baseline: its own chip sits a pixel lower than the row's text.
    `@media (min-width: 768px) { [id^='model-chip'] [data-part='chip-name'] { translate: 0 -1px; } }`,
    `[data-approval-mode-chip] > [aria-hidden='true'], [data-approval-mode-chip] [aria-hidden='true']:last-child { display: none; }`,
    `[data-approval-mode-chip] { padding-inline: 0 !important; color: color-mix(in srgb, var(--notre-color-fg) 74%, transparent) !important; }`,
    // The mode's words even where the chip would fold to its mark (a phone, a tight pane): the row reads its mode.
    `[data-approval-mode-chip] { display: inline-flex !important; }`,
    `[data-approval-mode-chip] > :not([aria-hidden='true']) { display: inline-flex !important; }`,
    `[data-part='composer-bar'] #attach, [data-part='composer-bar'] [id^='attach'] { border-color: transparent !important; background: transparent !important; box-shadow: none !important; }`,
    // The row under the field at the small body size, every control on one centred line, the approval mode first on the
    // new-thread page too (where it sits in the bar, not beside the meter).
    `[data-approval-mode-chip], [id^='model-chip'] [data-part='chip-name'] { font-size: 13px !important; line-height: var(--notre-leading-none) !important; }`,
    `[data-part='composer-bar'], [data-part='composer-bar'] > div { align-items: center !important; flex-wrap: nowrap !important; }`,
    `[data-part='composer-bar'] :has(> [data-approval-mode-chip]) { order: -1; }`,
    // A phone shows the line under the card that holds the mode, under the field, as a wide page does.
    `@media (max-width: 767px) { [data-part='meter-line'] { display: flex !important; order: 1; padding-inline: 0 !important; min-height: 0 !important; } }`,
    // The share of the context as a ring in the accent ink while it is low; the warning and danger inks stay.
    `[data-context-meter][data-level='low'] > span { background-image: conic-gradient(var(--notre-color-accent) var(--context-fill), color-mix(in srgb, var(--notre-color-accent) 22%, transparent) 0) !important; }`,
    // On a phone Send and Stop sit inside the field, the accent square of the new-thread page.
    `@media (max-width: 767px) { [data-part='composer-card']:has(> [data-composer-island]) { position: relative; } }`,
    `@media (max-width: 767px) { [data-part='composer-card'] [data-composer-island] { min-height: 52px; padding-right: 52px !important; } }`,
    `@media (max-width: 767px) { [data-part='composer-card'] [data-ui-item='core:send'] { display: block !important; position: absolute; right: 5px; top: 5px; z-index: 1; } }`,
    `@media (max-width: 767px) { [data-part='composer-card'] [data-ui-item='core:send'] button { border-radius: 8px !important; border-color: transparent !important; background: color-mix(in srgb, var(--notre-color-accent) 55%, transparent) !important; color: #fff !important; } }`,
  ],
  // A tool row as its verb in bold, its path in a chip, the lines it added and removed, and a chevron; no glyph or time.
  'call-chips': [
    `[data-part='call-line'] > [data-part='call-icon'], [data-part='call-line'] > [data-part='call-kind'] + [aria-hidden='true'], [data-part='call-line'] > [data-part='tool-meta'] { display: none; }`,
    `[data-part='call-line'] { gap: var(--notre-space-0-75); }`,
    `[data-part='call-line'] > [data-part='call-kind'] { font-weight: 600; }`,
    `[data-part='call-line'], [data-part='tool-head'] { font-size: calc(var(--notre-text-base) + 1px) !important; }`,
    `[data-part='call-line'] > [data-part='call-text'] { padding: 0; background: transparent; color: var(--notre-color-fg-muted); font-family: var(--notre-font-mono, ui-monospace, monospace); font-size: 0.92em; }`,
    `[data-part='call-line'] > [data-part='call-counts'] { display: inline-flex; }`,
    // On a dark page the path or argument sits in a filled chip; a light page keeps it bare.
    `:is([data-part='call-line'] > [data-part='call-text'], [data-part='tool-head'] > [data-part='tool-args']):is([data-scheme='dark'] *) { padding: 1px 6px !important; border-radius: 4px; background: color-mix(in srgb, var(--notre-color-fg) 9%, transparent) !important; color: color-mix(in srgb, var(--notre-color-fg) 86%, transparent) !important; }`,
    `:is([data-part='call-text'], [data-part='tool-args']) * { font-size: inherit !important; font-family: inherit !important; }`,
    // The chevron is the row's `::before` moved last: its `::after` is the row's 44 px touch area on a phone, absolute.
    `[data-part='call-line']::before { content: '›'; order: 1; color: var(--notre-color-fg-subtle); }`,
    `[data-part='calls-body'] { padding-left: 0 !important; margin-left: 0 !important; border-left: 0 !important; }`,
    // A live call's row reads the same: no glyph or dot, its verb bold, its target in a chip, the chevron last. A call that
    // waits shows its name and target where it said its state: the card under it says that it waits.
    `[data-part='tool-head'] > [data-part='tool-icon'], [data-part='tool-head'] > [data-part='tool-sep'] { display: none; }`,
    `[data-part='tool-head'] { gap: var(--notre-space-0-75); margin-left: 0 !important; padding-inline: 0 !important; }`,
    `[data-part='tool-head'] > [data-part='tool-name'] { font-weight: 600; color: var(--notre-color-fg); }`,
    `[data-part='tool-head'] > [data-part='tool-args'] { padding: 0; background: transparent; color: var(--notre-color-fg-muted); font-family: var(--notre-font-mono, ui-monospace, monospace); font-size: 0.92em; }`,
    `[data-part='tool-head']::before { content: '›'; order: 1; color: var(--notre-color-fg-subtle); }`,
    `[data-part='tool-head'][data-status='approval'] > [data-part='tool-status'] { display: none; }`,
    `[data-part='tool-head'][data-status='approval'] > [hidden] { display: inline !important; }`,
    // On a phone a finished call's row keeps its 44 px touch area on its ::after, so the rows sit as close as on a wide page.
    `@media (max-width: 767px) { [data-part='call-line'] { min-height: 30px !important; } }`,
    `@media (max-width: 767px) { [data-part='tool-head'] { min-height: 44px; } }`,
  ],
  // One call's answers as a list, the yes first, each with its number key; Reject asks for its reason only once pressed,
  // and the card leaves out the line that says where the agent runs and the sentence that repeats the call.
  'approval-list': [
    `[id='approval-where'], [id^='approval-where--'], [id='approval-reason'], [id^='approval-reason--'] { display: none !important; }`,
    `[data-ask-choices][id^='approval-actions'] { display: flex !important; flex-direction: column-reverse !important; align-items: stretch !important; gap: var(--notre-space-0-5) !important; }`,
    `[data-ask-choices][id^='approval-actions'] > button { justify-content: flex-start !important; width: 100%; text-align: left; }`,
    `[data-ask-choices][id^='approval-actions'] > button[data-key]::before { content: attr(data-key) '.'; margin-right: var(--notre-space-1); color: var(--notre-color-fg-subtle); font-variant-numeric: tabular-nums; }`,
    `[data-ask-choices][id^='approval-actions'] > button { border-color: transparent !important; background: transparent !important; box-shadow: none !important; color: var(--notre-color-fg) !important; border-radius: 6px !important; }`,
    // The answer Enter would give wears a quiet tint, the yes until another answer has the focus.
    `[data-ask-choices][id^='approval-actions'] > button:is(:hover, :focus-visible), [data-ask-choices][id^='approval-actions']:not(:has(> button:focus-visible)) > button[id^='approve']:not([id^='approve-thread']) { background: color-mix(in srgb, var(--notre-color-fg) 8%, transparent) !important; }`,
    `[data-approval-card] { border-radius: 10px !important; }`,
    `[id^='approval-title'] > code { margin-left: var(--notre-space-1); }`,
    `[id^='approval-preview'] { border: 0 !important; border-radius: 0 !important; background: transparent !important; padding-inline: 0 !important; }`,
  ],
  // The message field and the person's own message with a softer corner and a dark fill instead of a drawn edge.
  'soft-corners': [
    `[data-composer-island] { border-radius: 10px !important; background: var(--notre-color-bg-raised) !important; }`,
    `[data-part='message-bubble'] { border-radius: 10px !important; border-color: transparent !important; }`,
  ],
  // The agent's words a step quieter than the person's, set tighter, with its tool rows on the same left edge.
  'quiet-prose': [
    `[data-turn='agent'] :is(p, li) { color: color-mix(in srgb, var(--notre-color-fg) 80%, var(--notre-color-bg)); line-height: 1.55 !important; }`,
    `[data-turn='agent'] :is(p, li) > code { background: transparent !important; border: 0 !important; padding: 0 !important; color: inherit !important; }`,
    `[data-part='call-line'] { padding-left: 0 !important; }`,
    // A light page sets the words at 14 px in near-black, with looser rows.
    `[data-turn='agent'] :is(p, li):is([data-scheme='light'] *) { font-size: 14px !important; line-height: 1.7 !important; color: color-mix(in srgb, var(--notre-color-fg) 92%, #000) !important; }`,
    `[data-part='call-line']:is([data-scheme='light'] *) { min-height: 30px; }`,
  ],
  // The new-thread page as a tall field with the send button inside, a short heading over it (`web.newThreadHeading`),
  // and no folder chip until a folder is chosen.
  'roomy-start': [
    `[data-thread-empty='true'] [data-composer-island] { min-height: 7.5rem; }`,
    `[data-thread-empty='true'] [data-ui-item='core:send'] { display: block !important; position: absolute; right: var(--notre-space-2); top: calc(7.5rem - 2.75rem); z-index: 1; }`,
    `[data-thread-empty='true'] [data-part='composer-card'] { position: relative; }`,
    `[data-start-where='folder'] { display: none !important; }`,
    // No `No folder` chip until a folder is chosen, and its empty slot takes no room before `This machine`.
    `[data-part='start-bar-row'] [data-project-chip=''] { display: none !important; }`,
    `[data-part='start-bar-row'] [data-ui-item='core:project']:has([data-project-chip='']) { display: none !important; }`,
    `@media (max-width: 767px) { [data-thread-empty='true'] [data-ui-item='core:send'] { top: calc(7.5rem - 44px - var(--notre-space-2)); } }`,
    `[data-thread-empty='true'] [data-ui-item='core:send'] button { border-radius: 8px !important; border-color: transparent !important; background: color-mix(in srgb, var(--notre-color-accent) 55%, transparent) !important; color: #fff !important; }`,
    // The folder and the machine as two bordered chips under the field, on the field's left edge.
    `[data-part='start-bar-row'] { justify-content: flex-start !important; padding-inline: 0 !important; gap: var(--notre-space-2) !important; margin-top: var(--notre-space-1); }`,
    `[data-part='start-bar-row'] [data-ui-item], [data-part='start-bar-row'] [data-part='start-bar'] { padding-inline: 0 !important; margin-inline: 0 !important; }`,
    `[data-part='start-bar-row'] :is([data-project-chip], [data-start-host]) { border: 1px solid var(--notre-color-border) !important; border-radius: 6px !important; padding: 0 var(--notre-space-2) !important; min-height: 30px; background: transparent !important; color: var(--notre-color-fg-muted) !important; font-size: 13px; }`,
    `[data-thread-empty='true'] [data-part='composer-card']::before { content: var(--notre-new-thread-heading, none); position: absolute; left: 0; right: 0; bottom: calc(100% + var(--notre-space-4)); font-size: var(--notre-text-heading); font-weight: var(--notre-weight-medium, 500); color: var(--notre-color-fg); text-align: center; }`,
  ],
  // The thread list under one heading that is its filter, each row with its project on a second line, the palette's
  // button as a search glass, and on a phone the drawer's heading clear of the top.
  'list-heading': [
    `#thread-list-toolbar > :not(#thread-filters, :has(#thread-filters)) { display: none !important; }`,
    `#thread-filter-row { display: none !important; }`,
    `#thread-list-toolbar { justify-content: space-between !important; border-bottom: 1px solid var(--notre-color-border); padding-block: var(--notre-space-1) !important; margin-bottom: var(--notre-space-1); }`,
    `#thread-list-toolbar::before { content: 'Threads'; order: -2; padding-left: var(--notre-space-2); font-size: var(--notre-text-sm); font-weight: var(--notre-weight-medium, 500); color: var(--notre-color-fg); }`,
    // The filter sits at the right end on every width, and the heading is the one rule under the sidebar's top bar.
    `#thread-list-toolbar > :has(#thread-filters) { order: 0 !important; margin-inline-start: auto !important; margin-inline-end: 0 !important; }`,
    `[data-wb-dock-top='left'] { border-bottom-color: transparent !important; }`,
    `#thread-filters { font-weight: 400 !important; font-size: var(--notre-text-sm) !important; color: var(--notre-color-fg-muted) !important; background: transparent !important; border-color: transparent !important; }`,
    // The whole list reads "All ⌄"; a narrowed list keeps its own name.
    `#thread-filters[data-filter=''] > span:first-child { font-size: 0 !important; }`,
    `#thread-filters[data-filter=''] > span:first-child::before { content: 'All'; font-size: var(--notre-text-sm); }`,
    `#thread-filters > span[aria-hidden='true'] { display: none !important; }`,
    `#thread-filters::after { content: '⌄'; margin-left: var(--notre-space-0-75); font-size: var(--notre-text-xs); color: var(--notre-color-fg-subtle); translate: 0 -2px; }`,
    `[data-part='row-title'] { color: var(--notre-color-fg) !important; }`,
    `[data-part='row-project'] { font-size: var(--notre-text-xs); color: var(--notre-color-fg-subtle); padding-left: 0 !important; }`,
    `[data-part='row-project'] > [aria-hidden='true'] { display: none; }`,
    // One left edge for the title, the folder and the waiting line, the dot in a fixed gutter before them.
    `[data-row-select] > span { position: relative; padding-left: 14px; }`,
    `[data-row-select] > span > span:has(> [data-part='row-title']) { position: relative; }`,
    `[data-row-select] [data-part='row-glyph'] { position: absolute; left: -14px; top: 50%; translate: 0 -50%; box-shadow: none !important; outline: none !important; }`,
    `[data-row-select] [data-part='row-glyph']::before, [data-row-select] [data-part='row-glyph']::after { box-shadow: none !important; }`,
    `[data-row-select] > span > span:has(> [data-part='row-detail']) > [aria-hidden='true'] { display: none; }`,
    // Two lines a row: what waits or runs moves to the right end of the folder's line.
    `[data-row-select] { width: 100%; }`,
    `[data-row-select] > span { display: block !important; width: 100%; }`,
    `[data-row-select] > span > span:has(> [data-part='row-detail']) { position: absolute; right: 0; bottom: 0; max-width: 55%; }`,
    `[data-part='row-detail'] { font-size: var(--notre-text-xs) !important; }`,
    // The open row as a flat tint the width of the list: no frame or corner.
    `li[data-thread] { border-radius: 0 !important; margin-inline: calc(-1 * var(--notre-space-2)); padding-inline: var(--notre-space-2) !important; }`,
    `li[data-thread][data-active='true'] { outline: none !important; box-shadow: none !important; background: color-mix(in srgb, var(--notre-color-fg) 6%, transparent) !important; }`,
    `#sidebar-palette > span { mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='M16 16l4 4'/%3E%3C/svg%3E") !important; -webkit-mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='7'/%3E%3Cpath d='M16 16l4 4'/%3E%3C/svg%3E") !important; }`,
  ],
  // A drawn line under the thread's header and a chevron after its title, as a title that opens a menu reads.
  'header-rule': [
    `[data-part='thread-header']:has(#thread-title > span:not(:empty)) { border-bottom: 1px solid var(--notre-color-border) !important; }`,
    `#thread-title > span { font-weight: 400 !important; color: var(--notre-color-fg-muted) !important; }`,
    `#thread-title:not(:has(> span:empty))::after { content: '⌄'; margin-left: var(--notre-space-0-75); color: var(--notre-color-fg-subtle); font-size: var(--notre-text-xs); }`,
  ],
  // The model chip as the model's name in words (`Opus 4.6`): no maker mark, account, effort or chevron, no box.
  'model-names': [
    `[id^='model-chip'] { background: transparent !important; border-color: transparent !important; }`,
    `[id^='model-chip'] > [data-maker], [id^='model-chip'] [data-part='chip-label'], [id^='model-chip'] [data-part='chip-short'], [id^='model-chip'] [data-part='chip-account'], [id^='model-chip'] [data-part='chip-effort'], [id^='model-chip'] i { display: none !important; }`,
    `[id^='model-chip'] [data-part='chip-name'] { display: block !important; color: color-mix(in srgb, var(--notre-color-fg) 74%, transparent); }`,
  ],
  // The line under a finished turn at the text's size, its leading mark in the accent ink.
  'turn-mark': [
    `[data-turn-summary] { position: relative; display: inline-block; font-size: var(--notre-text-base); color: var(--notre-color-fg-muted); }`,
    `[data-turn-summary]::first-letter { color: transparent; font-size: 1.2em; }`,
    `[data-turn-summary]::before { content: ''; position: absolute; left: 0; top: 50%; width: 1.05em; height: 1.05em; translate: 0 -50%; background: var(--notre-color-accent); mask: ${sparkMask}; -webkit-mask: ${sparkMask}; }`,
  ],
  // A running turn as one accent line at the end of the conversation (its mark, `Working…` and the time), the running
  // call a plain row above it; no group heading, status chevron, live dot or timer under the field.
  'live-line': [
    `[data-part='calls-head'][data-status='running'] { display: none !important; }`,
    `#thread-line > span[aria-hidden='true']:first-child, [data-part='line-working'] > [data-state='live'], [data-part='working-for'], [data-part='working-tool'] { display: none !important; }`,
    `[data-part='line-working'] { display: inline-flex !important; align-items: center; gap: var(--notre-space-1); color: var(--notre-color-accent) !important; }`,
    `[data-part='line-working'] > * { color: inherit !important; }`,
    `[data-part='line-working']::before { content: ''; flex: none; width: 1.05em; height: 1.05em; background: var(--notre-color-accent); mask: ${sparkMask}; -webkit-mask: ${sparkMask}; }`,
    `[data-part='line-working'] [data-shimmer], [data-part='line-working'] [data-shimmer] * { animation: none !important; background: none !important; color: var(--notre-color-accent) !important; -webkit-text-fill-color: var(--notre-color-accent) !important; font-weight: 400 !important; }`,
    `[data-part='working-clock']::before { content: '… '; white-space: pre; margin-left: calc(-1 * var(--notre-space-1)); }`,
    `[data-running-tool] { display: none !important; }`,
  ],
  // A conversation shorter than the pane reads from the top, under the header, instead of resting on the composer.
  'top-transcript': [`[data-part='thread-scroll'] > div { justify-content: flex-start !important; }`],
} as const satisfies Readonly<Record<PageLookName, ReadonlyArray<string>>>

/** A selector list split at its own commas only: `:is(p, li)` and `:not(a, b)` stay one selector. */
const topLevelSelectors = (list: string): ReadonlyArray<string> => {
  const parts: Array<string> = []
  let depth = 0
  let start = 0
  for (const [at, char] of [...list].entries()) {
    if (char === '(') depth += 1
    else if (char === ')') depth -= 1
    else if (char === ',' && depth === 0) {
      parts.push(list.slice(start, at))
      start = at + 1
    }
  }
  return [...parts, list.slice(start)].map(each => each.trim())
}

/** One rule list per look, each selector under `:root[data-page-looks~='look']` (a `@media` rule keeps its query outside). */
export const pageLooksCss = Object.entries(pageLookRules)
  .flatMap(([look, rules]) =>
    rules.map(rule => {
      const scope = `:root[data-page-looks~='${look}']`
      const media = /^(@media[^{]+)\{(.*)\}$/su.exec(rule)
      const scoped = (body: string) => body.replace(/^([^{]+)\{/u, (_, selectors: string) => `${topLevelSelectors(selectors).map(each => `${scope} ${each}`).join(', ')} {`)
      return media === null ? scoped(rule) : `${media[1]}{ ${scoped(media[2]?.trim() ?? '')} }`
    }),
  )
  .join('\n')
