import { Schema } from 'effect'

/**
 * The Events API deliveries the bridge reads (https://api.slack.com/apis/events-api): the one-time `url_verification`
 * handshake when the Request URL is saved, and `event_callback` wrapping one event. Anything else decodes as `Other`
 * and is acknowledged without effect, so a subscription added later never makes Slack retry.
 */
const UrlVerification = Schema.Struct({ type: Schema.Literal('url_verification'), challenge: Schema.String })

/** The `message` subtypes that are still a person's own words, beside a plain post with no subtype. */
const personSubtypes: ReadonlySet<string> = new Set(['thread_broadcast', 'file_share'])

/** A `message` event: a person's post, or a bot's, an edit, a join notice, told apart by `subtype` and `bot_id`. */
export const SlackMessageEvent = Schema.Struct({
  type: Schema.Literal('message'),
  channel: Schema.String,
  ts: Schema.String,
  thread_ts: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  subtype: Schema.optionalKey(Schema.String),
  bot_id: Schema.optionalKey(Schema.String),
})
export type SlackMessageEvent = typeof SlackMessageEvent.Type

const EventCallback = Schema.Struct({
  type: Schema.Literal('event_callback'),
  team_id: Schema.String,
  event_id: Schema.optionalKey(Schema.String),
  event: Schema.Unknown,
})

const decodeHandshake = Schema.decodeUnknownOption(Schema.fromJsonString(UrlVerification))
const decodeCallback = Schema.decodeUnknownOption(Schema.fromJsonString(EventCallback))
const decodeMessage = Schema.decodeUnknownOption(SlackMessageEvent)

export type SlackDelivery =
  | { readonly _tag: 'Handshake'; readonly challenge: string }
  | { readonly _tag: 'Message'; readonly team: string; readonly event: SlackMessageEvent }
  | { readonly _tag: 'Other' }

/**
 * Reading Slack's deliveries and markup, and naming its places: what the adapter does to a body Slack signed and to
 * a line the bridge posts.
 */
export class SlackEvents {
  /** One verified delivery body, read as the bridge needs it. */
  static readonly readDelivery = (body: string): SlackDelivery => {
    const handshake = decodeHandshake(body)
    if (handshake._tag === 'Some') return { _tag: 'Handshake', challenge: handshake.value.challenge }
    const callback = decodeCallback(body)
    if (callback._tag === 'None') return { _tag: 'Other' }
    const event = decodeMessage(callback.value.event)
    return event._tag === 'Some' ? { _tag: 'Message', team: callback.value.team_id, event: event.value } : { _tag: 'Other' }
  }

  /**
   * Whether a message is a person typing: not a bot (the bridge's own posts come back as events too), not an edit, a
   * deletion or a join notice. A reply also sent to the channel (`thread_broadcast`) is still the person's post, and so
   * is one carrying a file (`file_share`): its text is what they said, as Discord's text beside an attachment is, and the
   * bridge drops it when there is no text.
   */
  static readonly isPersonPost = (message: {
    readonly user?: string | undefined
    readonly subtype?: string | undefined
    readonly bot_id?: string | undefined
  }) => message.user !== undefined && message.bot_id === undefined && (message.subtype === undefined || personSubtypes.has(message.subtype))

  /** Where a Slack message sits, as the bridge names places: `<channel>/<root ts>` inside a thread, the channel id for a top-level post. */
  static readonly placeOf = (message: { readonly channel: string; readonly ts: string; readonly thread_ts?: string | undefined }) =>
    message.thread_ts === undefined || message.thread_ts === message.ts ? message.channel : `${message.channel}/${message.thread_ts}`

  /** A message's id, unique across the workspace: its channel and its timestamp, which Slack keeps unique per channel. */
  static readonly messageIdOf = (channel: string, ts: string) => `${channel}/${ts}`

  /** A place or message id split back into its channel and, inside a thread, the thread's root timestamp. */
  static readonly splitPlace = (place: string): { readonly channel: string; readonly ts: string | undefined } => {
    const slash = place.indexOf('/')
    return slash === -1 ? { channel: place, ts: undefined } : { channel: place.slice(0, slash), ts: place.slice(slash + 1) }
  }

  /**
   * Slack's message markup as plain text for the thread (https://api.slack.com/reference/surfaces/formatting): mentions
   * and channel links read as `@U…` and `#name`, a user group as its `@handle`, a date as its fallback text, a labelled
   * link as `label (address)`, and the three escaped characters come back. The agent reads what the person meant, not Slack's angle brackets.
   */
  static readonly plainText = (text: string) =>
    text
      .replace(/<([^<>]+)>/gu, (_, inner: string) => {
        const [target = '', label] = inner.split('|', 2)
        if (target.startsWith('@')) return label === undefined ? target : `@${label}`
        if (target.startsWith('#')) return label === undefined ? target : `#${label}`
        if (target.startsWith('!')) {
          // `<!here>` and `<!channel>` read as @here; a user group's label is already its `@handle`, and a date's is
          // the text Slack shows for it.
          const special = target.slice(1).split('^')[0] ?? ''
          if (special === 'date') return label ?? ''
          return label?.startsWith('@') === true ? label : `@${label ?? special}`
        }
        return label === undefined || label === target ? target : `${label} (${target})`
      })
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&')

  /**
   * The bridge's line as Slack markup: `&`, `<` and `>` escaped, so nothing a thread says becomes `<!channel>` or a
   * mention that pings; and the bridge's `**label**` bold as Slack's single-asterisk bold.
   */
  static readonly slackText = (text: string) =>
    text
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/\*\*([^*\n]+)\*\*/gu, '*$1*')
}
