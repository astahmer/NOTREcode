import { Schema } from 'effect'

/**
 * The fixed parts of the web page a setting can leave out (`web.hiddenParts`): the shell's own chrome and the thread
 * view's furniture that no slot lists, so `web.regions` cannot hide them. A pack that copies a calmer tool names the parts
 * that tool does not have; the page draws everything else as before. Each name is one part a person can point at, and
 * `@notrecode/web-plugin/hidden-parts` holds the one rule that hides it.
 */
export const pagePartNames = [
  'activity-rail',
  'history-buttons',
  'sidebar-header',
  'thread-list-tools',
  'thread-row-marks',
  'tabs',
  'thread-launchers',
  'route-chip',
  'share',
  'turn-rail',
  'column-handle',
  'context-column',
  'date-dividers',
  'answer-receipts',
  'composer-extras',
  'status-bar',
  'thread-search',
  'list-sections',
  'row-actions',
  'archived-link',
  'message-actions',
  'run-outcome',
  'work-fold',
  'composer-more',
  'folder-chip',
] as const

export type PagePartName = (typeof pagePartNames)[number]

export const PagePart = Schema.Literals(pagePartNames)
