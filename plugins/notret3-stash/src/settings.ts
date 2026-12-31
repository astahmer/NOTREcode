import { Schema } from 'effect'

/** Stashed drafts one person may keep before the oldest is dropped as a new one is stashed (t3code bounds its stash). */
export const defaultMaxEntries = 20
/** Characters of draft text one stashed draft holds (the same bound as the composer draft kept for a person). */
export const defaultMaxTextCharacters = 200_000
/** Characters of attachment data URLs one stashed draft holds, the bound t3code puts on a stash entry. */
export const defaultMaxAttachmentCharacters = 2_700_000
/** Attachments one stashed draft holds (the composer's own attachment bound). */
export const defaultMaxAttachments = 16

/**
 * The plugin configuration (`plugins.builtin.notret3-stash.config`). Every field has a default, so enabling the
 * built-in needs nothing else.
 */
export const StashOptions = Schema.Struct({
  maxEntries: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    title: 'Stashed drafts kept',
    description: 'How many stashed drafts one person keeps. Stashing past it drops the oldest. Default 20.',
    default: defaultMaxEntries,
  }),
  maxTextCharacters: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000 }))).annotate({
    title: 'Longest stashed text',
    description: 'How many characters of draft text one stashed draft holds. Default 200,000.',
    default: defaultMaxTextCharacters,
  }),
  maxAttachmentCharacters: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50_000_000 }))).annotate({
    title: 'Attachment bytes kept per stash',
    description: 'How many characters of attachment data URLs one stashed draft holds. Default 2,700,000.',
    default: defaultMaxAttachmentCharacters,
  }),
  maxAttachments: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))).annotate({
    title: 'Attachments per stash',
    description: 'How many files one stashed draft holds. Default 16.',
    default: defaultMaxAttachments,
  }),
})
export type StashOptions = typeof StashOptions.Type

export const stashDefaults = {
  maxEntries: defaultMaxEntries,
  maxTextCharacters: defaultMaxTextCharacters,
  maxAttachmentCharacters: defaultMaxAttachmentCharacters,
  maxAttachments: defaultMaxAttachments,
} as const
