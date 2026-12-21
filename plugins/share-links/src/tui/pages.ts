import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Schema } from 'effect'
import { ShareLink, type ShareLinkScope } from '../contracts.ts'

/**
 * The terminal's Public pages screen (multiplayer M64, VISION §6 item 32): every public page the caller published (all of
 * them for the owner), with Reset and Revoke as Share › Publish and Settings › Multiplayer offer them. Reset asks first
 * and names the expiry the new link gets, the Public page expiry (`share-links.defaultExpiryDays`), exactly as Settings
 * asks; the answer shows the new link once, and the old one answers the same 404 as an unknown link.
 */

/** `shareLinks.list`: the active links, newest first, each the caller's own unless it is the owner. */
const Listed = Schema.Array(ShareLink)

/** `config.get {key: 'share-links.defaultExpiryDays'}`: the Public page expiry Reset uses, with where it came from. */
const ExpirySetting = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })) })

/** `shareLinks.reset`: the same page with a new token, shown once. */
const ResetAnswer = Schema.Struct({ share: ShareLink, token: Schema.String, path: Schema.String })

/** What a row's keys read: the link and the expiry its Reset would give. */
const RowData = Schema.Struct({ id: Schema.String, label: Schema.String, expiry: Schema.NullOr(Schema.String) })

const dataOf = (row: ScreenRow) => ScreenSpecs.decode(RowData, row.data)

/** A timestamp the way `notre share-links list` prints it: ISO 8601, to the minute. */
const at = (when: number) => new Date(when).toISOString().replace(/:\d\d\.\d+Z$/u, 'Z')

/** What a page publishes, in the words Share › Publish uses. */
const scopeLabel = (scope: ShareLinkScope, mode: ShareLink['mode']) => {
  switch (scope.kind) {
    case 'whole':
      return mode === 'live' ? 'Whole thread, live' : 'Whole thread'
    case 'range':
      return `Messages ${String(scope.fromSeq)}–${String(scope.toSeq)}`
    case 'summary':
      return 'Summary'
  }
}

/**
 * The Public page expiry in words, as Settings › Multiplayer's Reset asks with it: left unset it is 7 days, and 0 means a
 * reset link never expires. `null` when `config.get` did not answer: the question then names the setting, not a guess.
 */
export const expiryOf = (also: Schema.Json | undefined): string | null => {
  if (also === undefined) return null
  const setting = ScreenSpecs.decode(ExpirySetting, also).settings.find(each => each.key === 'share-links.defaultExpiryDays')
  const days = typeof setting?.value === 'number' ? setting.value : 7
  if (days === 0) return 'never'
  return days === 1 ? '1 day' : `${String(days)} days`
}

/** One row per active page: what it publishes and from which thread, then its views, its end and who made it. */
const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const expiry = expiryOf(also)
  return ScreenSpecs.decode(Listed, output).map(link => {
    const label = scopeLabel(link.scope, link.mode)
    return {
      key: link.id,
      label: `● ${label} · ${link.thread}`,
      detail: [
        link.id,
        TextKit.plural({ count: link.views, one: 'view' }),
        link.expiresAt === null ? 'never expires' : `ends ${at(link.expiresAt)}`,
        link.protected ? 'passphrase' : null,
        `by ${link.createdBy.id}`,
      ]
        .filter(part => part !== null)
        .join(' · '),
      data: { id: link.id, label: label.toLowerCase(), expiry },
    }
  })
}

/** Reset's answer: the new link, shown once, when it ends and that the old one is gone, as `notre share-links reset` says. */
const resetText = (output: Schema.Json): string => {
  const answer = ScreenSpecs.decode(ResetAnswer, output)
  return [
    answer.path,
    `expires: ${answer.share.expiresAt === null ? 'never' : at(answer.share.expiresAt)}`,
    'the old link no longer opens; this one is shown once: copy it now.',
  ].join('\n')
}

const screen: ScreenSpec = {
  id: 'pages',
  title: 'Public pages',
  slash: 'pages',
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'shareLinks.list'),
  load: { operation: 'shareLinks.list', input: () => ({}) },
  // Only the question's wording reads it: a caller `config.get` is not exposed to still lists and resets its pages, and the
  // question then names the setting the server applies.
  also: { operation: 'config.get', input: () => ({ key: 'share-links.defaultExpiryDays' }), optional: true },
  empty: 'no public page yet: Share › Publish in a thread, or `notre share-links create <thread>`',
  rows,
  actions: [
    {
      key: 'r',
      label: 'Reset link',
      operation: 'shareLinks.reset',
      // No expiry of its own: the server gives the new link the Public page expiry, the one the question names.
      input: row => ({ id: dataOf(row).id, confirm: true }),
      confirm: true,
      ask: row => {
        const { label, expiry } = dataOf(row)
        const ends =
          expiry === null ? 'gets the Public page expiry' : `${expiry === 'never' ? 'never expires' : `expires after ${expiry}`} (Public page expiry)`
        return `Reset the ${label} page: the new link ${ends}, the current one stops working`
      },
      after: 'result',
      format: resetText,
    },
    {
      key: 'x',
      label: 'Revoke',
      operation: 'shareLinks.revoke',
      input: row => ({ id: dataOf(row).id, confirm: true }),
      confirm: true,
      ask: row => `Revoke the ${dataOf(row).label} page: it stops opening for everyone, for good`,
      after: 'reload',
    },
  ],
}

export default screen
