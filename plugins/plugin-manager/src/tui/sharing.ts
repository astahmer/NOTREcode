import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Result, Schema } from 'effect'

/**
 * As much of `sharing.status` as the screen reads. Spelled here rather than imported from this plugin's contracts, whose
 * module loads the triggers contracts that every terminal test would then load too (as `./plugins.ts` does).
 */
const Status = Schema.Struct({
  on: Schema.Boolean,
  summary: Schema.String,
  mode: Schema.Literals(['solo', 'shared', 'team']),
  /** The profile by name (M61): `minimal` on a solo home that selected none; absent from an older server. */
  profile: Schema.optionalKey(Schema.NullOr(Schema.String)),
  holds: Schema.Array(Schema.Struct({ kind: Schema.String, id: Schema.String, label: Schema.String })),
  /** Each mode's set (M55); absent from a server older than M55, which then shows no set rows. */
  sets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        profile: Schema.Literals(['solo', 'team']),
        plugins: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, yours: Schema.optionalKey(Schema.Literals(['on', 'off'])) })),
      }),
    ),
  ),
})

/** Each set's section title and what a plugin in it does, in the words Settings › Sharing uses for the same two lists. */
const setWords = {
  solo: { section: 'solo (minimal) leaves off', plain: 'solo leaves it off' },
  team: { section: 'team turns on', plain: 'team turns it on' },
} as const

/** What a person's own switch keeps, said where the set would otherwise have decided. */
const yoursWords = { on: 'stays on: you switched it on', off: 'stays off: you switched it off' } as const

/**
 * The two sets as rows (M55), one per plugin under its set's section, after the offers: the list reads flat, so each
 * row's detail says which set it belongs to, or the person's own switch that overrides it. A set row offers no key.
 */
const setRows = (sets: NonNullable<(typeof Status.Type)['sets']>): ReadonlyArray<ScreenRow> =>
  sets.flatMap(set =>
    set.plugins.map(plugin => ({
      key: `set:${set.profile}:${plugin.id}`,
      label: plugin.name,
      detail: plugin.yours === undefined ? setWords[set.profile].plain : yoursWords[plugin.yours],
      section: setWords[set.profile].section,
      data: { set: set.profile, plugin: plugin.id },
    })),
  )

/** What a row offers: the first Share, the team profile, or back to solo. A hold row and the indicator offer nothing. */
const Offer = Schema.Struct({ offer: Schema.Literals(['share', 'team', 'solo']) })

const offers = (offer: (typeof Offer.Type)['offer']) => (row: ScreenRow) => {
  const decoded = Schema.decodeUnknownResult(Offer)(row.data)
  return Result.isSuccess(decoded) && decoded.success.offer === offer
}

/** The indicator in the words Settings › People & sharing uses: one glyph and one word, the sentence beside them. */
const labels = { solo: '○ Solo', shared: '● Shared', team: '● Team' } as const

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const status = ScreenSpecs.decode(Status, output)
  const sets = setRows(status.sets ?? [])
  // The profile by name beside the sentence (M61), unless it is the mode's own word (a team home on the team profile).
  const profile = status.profile === undefined || status.profile === null || status.profile === status.mode ? '' : ` · profile ${status.profile}`
  const state: ScreenRow = {
    key: 'state',
    label: labels[status.mode],
    detail: `${status.summary}${profile}`,
    section: 'this installation',
    data: { mode: status.mode },
  }
  if (!status.on)
    return [
      state,
      {
        key: 'share',
        label: 'Share',
        detail: 'Sign-in links, presence and comments for the people you invite',
        section: 'this installation',
        data: { offer: 'share' },
      },
      {
        key: 'team',
        label: 'Share with a team',
        detail: 'The team profile: members, invitations, comments, presence and multiplayer',
        section: 'this installation',
        data: { offer: 'team' },
      },
      ...sets,
    ]
  const team: ReadonlyArray<ScreenRow> =
    status.mode === 'team'
      ? []
      : [
          {
            key: 'team',
            label: 'Turn on the team profile',
            detail: 'Adds members, invitations and multiplayer to what is on',
            section: 'this installation',
            data: { offer: 'team' },
          },
        ]
  // Back to solo is offered only when nothing would be stranded: otherwise each hold is listed, as `sharing.stop` refuses.
  const solo: ReadonlyArray<ScreenRow> =
    status.holds.length > 0
      ? []
      : [
          {
            key: 'solo',
            label: 'Back to solo',
            detail: 'Unloads members, invitations, comments, presence and multiplayer. Threads, runs and accounts stay.',
            section: 'this installation',
            data: { offer: 'solo' },
          },
        ]
  const holds = status.holds.map(hold => ({
    key: `hold:${hold.kind}:${hold.id}`,
    label: hold.label,
    detail: 'Remove it before going back to solo',
    section: 'still shared',
    data: { hold: hold.kind },
  }))
  return [state, ...team, ...solo, ...holds, ...sets]
}

/**
 * Solo or shared, from a terminal (multiplayer M42): the indicator first, then `s` Share or `t` Share with a team on a
 * solo home, and `o` Back to solo on a shared one with nothing left that someone else would lose. Then the two sets
 * Settings › Sharing lists (M55), so the terminal says what each way changes before a key changes it.
 */
const sharingScreen: ScreenSpec = {
  id: 'sharing',
  title: 'Sharing',
  slash: 'sharing',
  load: { operation: 'sharing.status', input: () => ({}) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'sharing.status'),
  rows,
  actions: [
    { key: 's', label: 'Share', operation: 'sharing.start', input: () => ({}), confirm: true, after: 'reload', appliesTo: offers('share') },
    {
      key: 't',
      label: 'Share with a team',
      operation: 'sharing.start',
      input: () => ({ team: true }),
      confirm: true,
      after: 'reload',
      appliesTo: offers('team'),
    },
    { key: 'o', label: 'Back to solo', operation: 'sharing.stop', input: () => ({}), confirm: true, after: 'reload', appliesTo: offers('solo') },
  ],
}

export default sharingScreen
