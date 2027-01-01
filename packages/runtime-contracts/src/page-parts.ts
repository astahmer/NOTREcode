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

/**
 * Ways the page can draw some of its parts instead of its own look (`web.looks`), for a pack that copies a calmer tool:
 * `flat-composer` (the field on its own, the controls in a row under it, no send button), `call-chips` (a tool row as
 * its verb, its path in a chip and the lines it added and removed), `model-names` (the model chip as the model's short
 * name only), `top-transcript` (a short conversation starts under the header instead of sitting on the composer), `turn-mark` (the
 * line under a finished turn at the text's size, its mark in the accent), `approval-list` (one call's answers stacked, the yes first, with
 * number keys, the reason field only after Reject), `soft-corners` (a softer, borderless message field and own message),
 * `quiet-prose` (the agent's words a step quieter and tighter), `roomy-start` (a tall new-thread field under a heading, no
 * folder chip until one is chosen), `list-heading` (the thread list under its filter as a heading, the project on a second
 * line), `header-rule` (a line under the thread header, a chevron after the title) and `live-line` (a running turn as one
 * accent line at the transcript's tail, its running call a plain row above it). `@notrecode/web-plugin/page-looks-css`
 * holds each look's rules.
 */
export const pageLookNames = [
  'flat-composer',
  'call-chips',
  'model-names',
  'top-transcript',
  'turn-mark',
  'approval-list',
  'soft-corners',
  'quiet-prose',
  'roomy-start',
  'list-heading',
  'header-rule',
  'live-line',
] as const

export type PageLookName = (typeof pageLookNames)[number]

export const PageLook = Schema.Literals(pageLookNames)
