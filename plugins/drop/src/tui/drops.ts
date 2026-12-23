import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * The Drops screen: what arrived for this participant and what it sent, from the two `drop.list` boxes, in one frame —
 * `received` above `sent`, each row naming what it is and who it came from or went to. Enter opens a text or a file,
 * `a` accepts a sealed secret into this installation's secret store, `d` declines a received row and `x` revokes a sent
 * one, each after a second press.
 *
 * A sealed secret never shows its value here, and cannot: `drop.list` carries metadata only and `drop.open` answers the
 * envelope, which the terminal would have to decrypt with a key it does not hold. So the row shows the alias the secret
 * is stored under (`secret:DROP_…`) and `a` writes it through `drop.accept`, which decrypts with the installation key and
 * answers only that reference. What a value would say, `notre secrets` says: it names the aliases, never the values.
 *
 * Both boxes are two reads: the load is the inbox, `also` is the outbox, so one key redraws both. The screen is as live
 * as the contract allows — a screen reads when it opens and again after a key, and has no subscription, so `drop.watch`
 * reaches the web panel and not this list.
 */

/** A drop's id encodes its base32 payload after `drp_`: the alias `a` stores it under is that, uppercased. */
const aliasOf = (id: string) => `DROP_${id.replace(/^drp_/u, '').toUpperCase()}`

/** The metadata `drop.list` answers: never the text, the bytes or the envelope. */
const Drop = Schema.Struct({
  id: Schema.String,
  from: Schema.String,
  to: Schema.String,
  kind: Schema.String,
  name: Schema.NullOr(Schema.String),
  size: Schema.Int,
  risky: Schema.Boolean,
  note: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  status: Schema.String,
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
  viewOnce: Schema.Boolean,
})

const Listed = Schema.Struct({ drops: Schema.Array(Drop) })

/** The envelope stays opaque here: the screen knows a secret arrived, never what it holds. */
const SealedEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  ephemeral: Schema.String,
  salt: Schema.String,
  nonce: Schema.String,
  ciphertext: Schema.String,
  header: Schema.String,
})

const Opened = Schema.Struct({
  drop: Drop,
  payload: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('text'), text: Schema.String }),
    Schema.Struct({
      kind: Schema.Literal('file'),
      artifact: Schema.String,
      name: Schema.String,
      mediaType: Schema.String,
      size: Schema.Int,
      risky: Schema.Boolean,
    }),
    Schema.Struct({ kind: Schema.Literal('secret'), envelope: SealedEnvelope }),
  ]),
})

const Accepted = Schema.Struct({
  drop: Drop,
  alias: Schema.String,
  reference: Schema.String,
  store: Schema.String,
  location: Schema.String,
})

const Changed = Schema.Struct({ drop: Drop })

/** The row an action works on: its drop and the box it was listed in, so a hint can say which way it went. */
const RowData = Schema.Struct({ id: Schema.String, box: Schema.Literals(['inbox', 'outbox']) })

const rowOf = (row: ScreenRow) => ScreenSpecs.decode(RowData, row.data)

/** A size as a person reads it: a text's bytes, a file's KiB. A secret has no size to show: it is sealed. */
const bytes = (size: number) => (size < 1_024 ? `${size} B` : size < 1_048_576 ? `${Math.round(size / 1_024)} KiB` : `${(size / 1_048_576).toFixed(1)} MiB`)

/** What a row is, in the words that fit one line: a text has no name, and a secret is named by its alias. */
const what = (drop: Schema.Schema.Type<typeof Drop>) => {
  if (drop.kind === 'file') return `file · ${drop.name ?? 'a file'}`
  if (drop.kind === 'secret') return `secret · secret:${aliasOf(drop.id)}`
  return `text${drop.note === null ? '' : ` · ${drop.note}`}`
}

/** The glyph says at a glance what the row waits for: a filled dot to act on, a cross once it is gone. */
const glyph = (status: string) => {
  if (status === 'accepted') return '✓'
  if (status === 'declined' || status === 'revoked') return '✗'
  return status === 'opened' ? '○' : '●'
}

/**
 * Newest first, then by id: two drops sent in the same millisecond are the ordinary case (a script, a test), and a frame
 * that put them in whatever order the store returned would be a different picture every run.
 */
const ordered = (drops: ReadonlyArray<Schema.Schema.Type<typeof Drop>>) =>
  [...drops].sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))

const rowsOf = (output: Schema.Json, box: 'inbox' | 'outbox', section: string): ReadonlyArray<ScreenRow> =>
  ordered(ScreenSpecs.decode(Listed, output).drops).map(drop => ({
    key: `${box}:${drop.id}`,
    label: `${glyph(drop.status)} ${what(drop)}`,
    detail: [
      box === 'inbox' ? `from ${drop.from}` : `to ${drop.to}`,
      drop.status,
      drop.kind === 'secret' ? null : bytes(drop.size),
      drop.viewOnce ? 'one-time' : null,
      drop.risky ? 'risky: never opens by itself' : null,
    ]
      .filter(part => part !== null)
      .join(' · '),
    section,
    data: { id: drop.id, box },
  }))

/** Received above sent; a drop a person sent themselves is in both, which is what the two boxes mean. */
const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => [
  ...rowsOf(output, 'inbox', 'received'),
  ...(also === undefined ? [] : rowsOf(also, 'outbox', 'sent')),
]

/** What Enter shows: the text itself, where a file's bytes are saved from, or a sealed secret's alias and nothing more. */
const openedText = (output: Schema.Json): string => {
  const opened = ScreenSpecs.decode(Opened, output)
  const payload = opened.payload
  if (payload.kind === 'text') return `${opened.drop.id} · text\n\n${payload.text}`
  if (payload.kind === 'file')
    return [
      `${payload.name} · ${bytes(payload.size)} · ${payload.mediaType}`,
      `save it with \`notre drop open ${opened.drop.id} --save <dir>\`: a terminal writes no file itself.`,
      payload.risky ? 'A file: this type never opens by itself. Check where it came from, then open it there.' : null,
    ]
      .filter(line => line !== null)
      .join('\n\n')
  return [
    `sealed secret · secret:${aliasOf(opened.drop.id)}`,
    `nothing is shown here: a secret stays sealed, and \`a\` stores it in this installation as secret:${aliasOf(opened.drop.id)}.`,
    opened.drop.viewOnce ? 'A one-time drop is gone from the list after this open, so accept it with `a` first next time.' : null,
  ]
    .filter(line => line !== null)
    .join('\n\n')
}

/**
 * A store location is a machine path, and the last segments are the part a person reads: what names the store, not the
 * root this installation happens to live under. A frame that pasted the whole path would wrap it mid-name and print
 * one person's home in every screenshot.
 */
const where = (location: string) => {
  const parts = location.split('/')
  return parts.length <= 4 ? location : `…/${parts.slice(-2).join('/')}`
}

const acceptedText = (output: Schema.Json): string => {
  const accepted = ScreenSpecs.decode(Accepted, output)
  return `${accepted.reference} · ${accepted.store} · ${where(accepted.location)}`
}

const changedText = (output: Schema.Json): string => {
  const changed = ScreenSpecs.decode(Changed, output)
  return `${changed.drop.id} · ${changed.drop.status}`
}

/** Received and sent drops in one list: Enter opens, a accepts a secret, d declines, x revokes a sent one. */
const dropsScreen: ScreenSpec = {
  id: 'drops',
  title: 'Drops',
  slash: 'drops',
  load: { operation: 'drop.list', input: () => ({ box: 'inbox', limit: 50 }) },
  also: { operation: 'drop.list', input: () => ({ box: 'outbox', limit: 50 }) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'drop.list'),
  rows,
  actions: [
    {
      key: 'return',
      label: 'Open',
      operation: 'drop.open',
      input: row => ({ id: rowOf(row).id }),
      confirm: false,
      after: 'result',
      format: openedText,
    },
    {
      key: 'a',
      label: 'Accept into the secret store',
      operation: 'drop.accept',
      input: row => ({ id: rowOf(row).id, alias: aliasOf(rowOf(row).id), confirm: true }),
      confirm: true,
      after: 'result',
      format: acceptedText,
    },
    {
      key: 'd',
      label: 'Decline',
      operation: 'drop.decline',
      input: row => ({ id: rowOf(row).id, confirm: true }),
      confirm: true,
      after: 'result',
      format: changedText,
    },
    {
      key: 'x',
      label: 'Revoke',
      operation: 'drop.revoke',
      input: row => ({ id: rowOf(row).id, confirm: true }),
      confirm: true,
      after: 'result',
      format: changedText,
    },
  ],
}

export default dropsScreen
