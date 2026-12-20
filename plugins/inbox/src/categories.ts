import { type AttentionKind, type NotificationCategory, type NotificationRoute, type NotificationSource, type NotificationChannel } from './contracts.ts'

/**
 * The seven categories an installation starts with: approvals, failures, mentions, replies in a discussion and plain
 * notifications interrupt a phone; a finished run stays on the desk; a program's own notification is desk-only unless its source is narrowed.
 * `terminal` precedes `notification` so a program's row takes the quieter route; first match wins.
 */
export const defaultCategories: ReadonlyArray<NotificationCategory> = [
  { id: 'approval', title: 'Approvals', kinds: ['needsApproval'], channels: ['desktop', 'push', 'inApp'], sound: 'Glass' },
  { id: 'failure', title: 'Failures', kinds: ['failed'], channels: ['desktop', 'push', 'inApp'], sound: 'Basso' },
  { id: 'mention', title: 'Mentions', kinds: ['mentioned'], channels: ['desktop', 'push', 'inApp'], sound: 'Ping' },
  { id: 'reply', title: 'Replies', kinds: ['replied'], channels: ['desktop', 'push', 'inApp'], sound: 'Ping' },
  { id: 'finished', title: 'Finished runs', kinds: ['finished'], channels: ['desktop', 'inApp'], sound: null },
  {
    id: 'terminal',
    title: 'Program notifications',
    kinds: ['notification'],
    sources: ['process', 'shell', 'agent'],
    channels: ['desktop', 'inApp'],
    sound: null,
  },
  { id: 'notification', title: 'Notifications', kinds: ['notification'], channels: ['desktop', 'push', 'inApp'], sound: 'default' },
]

/**
 * Config entries first, so a narrower rule wins over the default it overlaps; an entry whose id matches a default
 * replaces that default rather than adding a second copy of it.
 */
export const effectiveCategories = (configured: ReadonlyArray<NotificationCategory> = []): ReadonlyArray<NotificationCategory> => [
  ...configured,
  ...defaultCategories.filter(entry => !configured.some(configuredEntry => configuredEntry.id === entry.id)),
]

/**
 * First match wins: kinds must match, and `sources` (when present) must name the item's source kind. Nothing matches
 * means a silent in-app row named `other`, so a row is never lost to a missing category.
 */
export const routeFor = (input: {
  readonly categories: ReadonlyArray<NotificationCategory>
  readonly kind: AttentionKind
  readonly source: NotificationSource | null
}): NotificationRoute => {
  for (const category of input.categories) {
    if (!category.kinds.includes(input.kind)) continue
    if (category.sources !== undefined && (input.source === null || !category.sources.includes(input.source.kind))) continue
    return { category: category.id, channels: category.channels, sound: category.sound }
  }
  return { category: 'other', channels: ['inApp'] satisfies ReadonlyArray<NotificationChannel>, sound: null }
}
