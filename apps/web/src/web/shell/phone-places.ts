import { PanelBadge } from '@notrecode/runtime-contracts/ui'
import { Option, Schema } from 'effect'

/**
 * The phone's bottom bar (`web.phoneBar`): which places it holds and how they mark the current place and their counts.
 * The page reads the setting live and resolves it into what it draws without knowing a plugin's kind beyond its id.
 */

/** One place of the bar: `new`, `search`, `inbox` (the notifications), or any panel kind id. */
const PhonePlace = Schema.String.check(Schema.isMinLength(1))

/** The tones a bar's declared count may draw: the panel badge's three, plus full red `attention` for a count that needs you. */
const PhoneBadgeTone = Schema.Literals(['accent', 'danger', 'success', 'attention'])
type PhoneBadgeTone = typeof PhoneBadgeTone.Type

/** A count the bar declares itself: a panel kind's declared badge, with an optional bar-only tone. */
const PhoneBarBadge = Schema.Struct({ ...PanelBadge.fields, tone: Schema.optionalKey(PhoneBadgeTone) })
type PhoneBarBadge = typeof PhoneBarBadge.Type

export const PhoneBar = Schema.Struct({
  places: Schema.Array(PhonePlace).check(Schema.isMinLength(2), Schema.isMaxLength(5)),
  /** Place → the kind whose declared badge the place shows, or a badge this bar declares itself. */
  badges: Schema.optionalKey(Schema.Record(PhonePlace, Schema.Union([Schema.String, PhoneBarBadge]))),
  /** Place → the icon it draws (`plus`, `grid`… from the page's icon set); absent keeps the place's own icon. */
  icons: Schema.optionalKey(Schema.Record(PhonePlace, Schema.String)),
  /** Place → extra panel kinds that keep the place marked current (a thread keeps Threads current). */
  current: Schema.optionalKey(Schema.Record(PhonePlace, Schema.Array(Schema.String))),
  /** What hides the bar: under the keyboard (the default), or on scrolling a thread too. */
  hides: Schema.optionalKey(Schema.Literals(['keyboard', 'scroll'])),
})
export type PhoneBar = typeof PhoneBar.Type

/** `web.phoneBar` decoded; absent or invalid is `None` (the declared bar). */
export const decodePhoneBar = (value: unknown): Option.Option<PhoneBar> => Schema.decodeUnknownOption(PhoneBar)(value)

type PhonePlaceType = 'new' | 'search' | 'inbox' | 'panel'

/** One place as the bar draws it: its setting word, what it opens, its DOM id, badge and current kinds. */
export interface PhonePlaceView {
  /** The setting's word for it, deduped after aliasing (`inbox` stays `inbox`); `badges` and `current` key on it. */
  readonly place: string
  readonly type: PhonePlaceType
  /** The panel kind opened and titled: the contributed kind for the inbox alias; absent for the other built-ins. */
  readonly panel: string | undefined
  /** The item id the declared bar gives this place. */
  readonly id: string
  /** The badge key it reads: `badges[place]` (a kind id, or `phone:<place>` for one the bar declares), else a panel place's own kind. */
  readonly badge: string | undefined
  /** Extra kinds (`current[place]`) that mark the place current beside its own kind. */
  readonly current: ReadonlyArray<string>
  /** The tone a declared badge draws instead of its read tone (`attention` for a count that needs you). */
  readonly tone?: PhoneBadgeTone
  /** The icon the place draws (`icons[place]`), a name from the page's icon set; absent keeps the place's own icon. */
  readonly icon?: string
}

/** Reserve the place during startup. The shell resolves a pending press once panel contributions arrive. */
const pendingInbox = 'core:inbox'

/** The count key of a badge the bar declares itself: kept apart from every panel kind id. */
const phoneBadgeKey = (place: string) => `phone:${place}`

const viewOf = (
  word: string,
  options: { readonly known: (kind: string) => boolean; readonly inbox?: string | undefined; readonly guest: boolean; readonly bar: PhoneBar },
): PhonePlaceView | undefined => {
  const configured = options.bar.badges?.[word]
  const tone = configured !== undefined && typeof configured !== 'string' ? configured.tone : undefined
  const icon = options.bar.icons?.[word]
  const extra = {
    place: word,
    badge: configured === undefined ? undefined : typeof configured === 'string' ? configured : phoneBadgeKey(word),
    current: options.bar.current?.[word] ?? [],
    ...(tone === undefined ? {} : { tone }),
    ...(icon === undefined ? {} : { icon }),
  }
  if (word === 'new') return options.guest ? undefined : { ...extra, type: 'new', panel: undefined, id: 'phone-nav-new' }
  if (word === 'search') return { ...extra, type: 'search', panel: undefined, id: 'phone-nav-search' }
  if (word === 'inbox') {
    const inboxKind = options.inbox
    if (inboxKind === undefined || options.guest || !options.known(inboxKind)) return undefined
    return { ...extra, badge: extra.badge ?? inboxKind, type: 'inbox', panel: inboxKind, id: 'phone-nav-inbox' }
  }
  if (!options.known(word)) return undefined
  return { ...extra, badge: extra.badge ?? word, type: 'panel', panel: word, id: `phone-nav-${word}` }
}

const dedupeKey = (view: PhonePlaceView): string => (view.type === 'new' || view.type === 'search' ? `builtin:${view.place}` : `panel:${view.panel ?? ''}`)

/**
 * The bar's places as the view draws them: a configured bar's places in order (unknown kinds left out, `inbox` as the
 * notifications kind, `new` and `inbox` left out for a guest, duplicates after aliasing keeping the first). None when the
 * setting is unset or fewer than two places survive: the page then draws the bar its plugins declare (`shell.phone-bar`).
 */
export const resolvePhonePlaces = (
  bar: PhoneBar | undefined,
  options: { readonly known: (kind: string) => boolean; readonly inbox?: string | undefined; readonly guest: boolean },
): ReadonlyArray<PhonePlaceView> => {
  if (bar === undefined) return []
  const resolved: Array<PhonePlaceView> = []
  const seen = new Set<string>()
  for (const word of bar.places) {
    const view = viewOf(word, { ...options, bar })
    if (view === undefined) continue
    const key = dedupeKey(view)
    if (seen.has(key)) continue
    seen.add(key)
    resolved.push(view)
  }
  return resolved.length < 2 ? [] : resolved
}

/** A declared badge as the shared count reader reads it: its bar-only `attention` tone is the place's, never a count tone. */
const readBadgeOf = (badge: PhoneBarBadge): PanelBadge => {
  const { tone, ...rest } = badge
  if (tone === undefined || tone === 'attention') return rest
  return { ...rest, tone }
}

/** The bar's own declared badges, keyed `phone:<place>`, for the resolved places that show one. */
const phoneBadgeSources = (
  bar: PhoneBar | undefined,
  places: ReadonlyArray<PhonePlaceView>,
): ReadonlyArray<{ readonly kind: string; readonly badge: PanelBadge }> => {
  if (bar === undefined) return []

  return places.flatMap(place => {
    const configured = bar.badges?.[place.place]
    return typeof configured !== 'string' && configured !== undefined && place.badge === phoneBadgeKey(place.place)
      ? [{ kind: place.badge, badge: readBadgeOf(configured) }]
      : []
  })
}

export class PhonePlaces {
  static readonly pendingInbox = pendingInbox

  static readonly inbox = (kinds: ReadonlyArray<{ readonly id: string; readonly inbox?: boolean }>, loaded: boolean) =>
    kinds.find(kind => kind.inbox === true)?.id ?? (loaded ? undefined : pendingInbox)

  static readonly badgeSources = phoneBadgeSources
}
