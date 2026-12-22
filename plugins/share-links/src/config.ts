import { settingKindKey } from '@notrecode/runtime-contracts/setting-keys'
import { Schema } from 'effect'

/**
 * The share-links settings, apart from its operations: the runtime's built-in entry names this schema in a boot that
 * leaves the plugin off, so it must not evaluate the contracts with it (M55, the solo boot closure).
 */

/** Who may publish a public page here: everyone who can read the thread, only the installation owner, or nobody. */
export const SharePublicPages = Schema.Literals(['everyone', 'admins', 'off'])
export type SharePublicPages = typeof SharePublicPages.Type

/** `plugins.builtin.share-links.config`. Every bound has a default, so the plugin works with `{}`. */
export const ShareLinksOptions = Schema.Struct({
  /** PBKDF2-SHA256 rounds for a new passphrase hash; an existing hash keeps verifying under its own cost. Default 600 000. */
  passphraseIterations: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 10_000_000 }))).annotate({
    description: 'PBKDF2-SHA256 rounds for a new passphrase hash; an existing hash keeps verifying under its own cost. Default 600 000.',
  }),
  /** Newest messages a page shows (live and snapshot alike). Default 200. */
  maxMessages: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
    description: 'Newest messages a page shows (live and snapshot alike). Default 200.',
  }),
  /** Characters shown per message before it is clipped. Default 8 000. */
  maxChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 1_000_000 }))).annotate({
    description: 'Characters shown per message before it is clipped. Default 8 000.',
  }),
  /** Page opens one viewer address may make a minute. Default 120. */
  viewsPerMinute: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))).annotate({
    description: 'Page opens one viewer address may make a minute. Default 120.',
  }),
  /** Wrong passphrases one link accepts per 15 minutes before it answers 429. Default 5. */
  wrongPassphrasesPer15Minutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))).annotate({
    description: 'Wrong passphrases one link accepts per 15 minutes before it answers 429. Default 5.',
  }),
  /** Who may publish a public page: `everyone` who can read the thread (default), `admins` (the installation owner) or `off`. */
  publicPages: Schema.optionalKey(SharePublicPages).annotate({
    description: 'Who may publish a public page: everyone who can read the thread (default), admins (the installation owner only) or off.',
  }),
  /** Days a new link lasts when its creator picks no expiry. Default 7; 0 means no expiry by default (and anyone may pick none). */
  defaultExpiryDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 365 }))).annotate({
    description: 'Days a new link lasts when its creator picks no expiry. Default 7; 0 means no expiry by default.',
  }),
  /** The model `shareLinks.summarize` drafts with; omitted, the cheapest available model. */
  summaryModel: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))).annotate({
    description: 'The model shareLinks.summarize drafts with; omitted, the cheapest available model.',
    [settingKindKey]: 'model',
  }),
})
export type ShareLinksOptions = typeof ShareLinksOptions.Type
