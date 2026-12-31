import type { PagePartName } from '@notrecode/runtime-contracts/page-parts'

/**
 * Where each fixed part of the page is (`web.hiddenParts`): the elements a part's rule hides, found by an id or a `data-*`
 * attribute the page already draws, never by a generated class. A wrapper that would keep an empty box is found by the
 * part it holds (`:has`).
 */
export const hiddenPartElements = {
  'activity-rail': ['[data-wb-rail]'],
  'history-buttons': ['#history-back', '#history-forward', '#history-menu'],
  'sidebar-header': ['[data-wb-dock-header]'],
  'thread-list-tools': ['#thread-list-toolbar', '#thread-filter-row'],
  'thread-row-marks': ["[data-part='row-glyph'][data-state='idle']", "[data-part='creator-face']", "[data-part='row-project-icon']", "[data-part='row-model']"],
  tabs: ['[data-wb-center] div:has(> [data-wb-strip])'],
  'thread-launchers': ['[data-thread-launcher]', '[data-side-chat-toggle]'],
  'route-chip': ['[data-route-chip]', 'span:has(> [data-route-sheet-trigger])'],
  share: ['[data-share-entry]'],
  'turn-rail': ["div:has(> [data-part='turn-rail'])"],
  'column-handle': ['div:has(> #column-handle)'],
  'context-column': ["[data-part='context-host']"],
  'date-dividers': ["[data-part='divider']"],
  'answer-receipts': ["[data-part='answer-receipt']"],
  'composer-extras': ['[data-thread-agent]', '#status-button', '#quota-toggle', "[data-part='thread-meter']"],
  'status-bar': ['#page-statusbar'],
  'thread-search': ['[data-list-bar] > div:has(> [data-page-search])'],
  'list-sections': ['li[data-section] > button[aria-controls]'],
  'row-actions': ['[data-row-done]', '[data-row-actions]'],
  'archived-link': ['#thread-archived'],
  'message-actions': ["[data-part='message-actions']"],
  'run-outcome': ['#run-decided'],
  'work-fold': ["[data-part='fold'][aria-expanded='true']", "[data-part='fold-collapse']", "[data-part='fold-guide']"],
  'composer-more': ["[data-ui-item='core:more']"],
  'folder-chip': ["[data-ui-item='core:folder']"],
} as const satisfies Readonly<Record<PagePartName, ReadonlyArray<string>>>

/**
 * The parts' rules, as plain CSS on the page's token names: one rule per part, matched only while the root names that part
 * in `data-hidden-parts`. Hiding the search leaves the bar under the list without its rule. Hiding the tabs gives a wide page's thread header its title back, since no tab names the thread
 * any more (a phone's header names it already).
 */
export const hiddenPartsCss = [
  ...Object.entries(hiddenPartElements).map(
    ([part, elements]) => `:root[data-hidden-parts~='${part}'] :is(${elements.join(', ')}) { display: none !important; }`,
  ),
  // Without its search the bar under the list draws no rule of its own: a phone keeps one line above its tab bar.
  `:root[data-hidden-parts~='thread-search'] [data-list-bar] { border-top-width: 0 !important; margin-top: 0 !important; padding-top: 0 !important; }`,
  `@media (min-width: 768px) {
  :root[data-hidden-parts~='tabs'] [data-part='thread-header'] h1 {
    position: static; width: auto; height: auto; overflow: hidden; clip-path: none; white-space: nowrap;
    padding-inline: var(--notre-space-1-5); font-weight: var(--notre-weight-medium);
  }
}`,
].join('\n')
