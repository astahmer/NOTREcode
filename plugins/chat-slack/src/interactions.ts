import { chatChannelCommandNames, chatCommandNames, type ChatButton, type ChatChannelCommandName, type ChatCommandName } from '@notrecode/chat-bridge/contracts'
import { Schema } from 'effect'

/**
 * Slack's interactivity (multiplayer M59, D144 PROPOSED): a button press arrives as a form field `payload` holding JSON
 * (https://api.slack.com/reference/interaction-payloads/block-actions), and a slash command as plain form fields
 * (https://api.slack.com/interactivity/slash-commands). Both are signed like an event, so they reach the same Request
 * URL and the same signature check; what tells them apart is their shape.
 */
const BlockActions = Schema.Struct({
  type: Schema.Literal('block_actions'),
  team: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
  user: Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String), team_id: Schema.optionalKey(Schema.String) }),
  channel: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
  container: Schema.optionalKey(
    Schema.Struct({
      channel_id: Schema.optionalKey(Schema.String),
      message_ts: Schema.optionalKey(Schema.String),
      thread_ts: Schema.optionalKey(Schema.String),
    }),
  ),
  message: Schema.optionalKey(Schema.Struct({ ts: Schema.String, thread_ts: Schema.optionalKey(Schema.String) })),
  response_url: Schema.String,
  trigger_id: Schema.optionalKey(Schema.String),
  actions: Schema.Array(Schema.Struct({ action_id: Schema.String, value: Schema.optionalKey(Schema.String), action_ts: Schema.optionalKey(Schema.String) })),
})
const decodeBlockActions = Schema.decodeUnknownOption(Schema.fromJsonString(BlockActions))

/** A press on one of the bridge's buttons, read from a verified `block_actions` payload. */
export interface SlackPress {
  readonly _tag: 'Press'
  readonly id: string
  readonly team: string | undefined
  readonly user: string
  /** The pressed button's id: the `value` the bridge set on it. */
  readonly button: string
  readonly channel: string
  /** The root of the thread the message sits in, or the message itself at the top level. */
  readonly root: string
  readonly responseUrl: string
}

/** A slash command, read from its verified form fields. `name` is undefined for a line that names no known command. */
export interface SlackCommand {
  readonly _tag: 'Command'
  readonly id: string
  /** The command as the Slack app named it (`/notre`), for the help line. */
  readonly command: string
  readonly team: string
  readonly user: string
  readonly userName: string
  readonly channel: string
  readonly name: ChatChannelCommandName | undefined
  /** The line's first word, lower-cased: a thread command's name typed in the channel is answered with where it works. */
  readonly word: string
  readonly value: string
  readonly responseUrl: string
}

export type SlackInteraction = SlackPress | SlackCommand | { readonly _tag: 'Other' }

/** Slack keeps a button's `value` to 2000 characters and its `action_id` to 255; the bridge's ids stay far under both. */
const maxValue = 2_000

/**
 * Slack refuses a whole message whose section text passes 3000 characters, so a question quoting a long call (an address,
 * a command) would not be posted at all. Past it the section is cut, never inside an escape such as `&amp;`; the plain
 * `text` beside the blocks keeps all of it.
 */
const maxSection = 3_000

const sectionText = (text: string) => {
  if (text.length <= maxSection) return text
  const cut = text.slice(0, maxSection - 1)
  const escape = cut.lastIndexOf('&')

  return `${escape > cut.lastIndexOf(';') ? cut.slice(0, escape) : cut}…`
}

/** Hosts a `response_url` may point at: Slack's own, over https. The configured API's origin is a local fixture's. */
const slackHooks = (host: string) => host === 'hooks.slack.com' || host.endsWith('.slack.com')

export class SlackInteractions {
  /** Whether a verified body is a form (interactivity or a slash command) rather than an Events API JSON delivery. */
  static readonly isForm = (headers: Readonly<Record<string, string>>, body: string) =>
    (headers['content-type'] ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded') || /^[a-z_]+=/u.test(body)

  /** One verified form body, read as the bridge needs it; anything else (a view submission, a shortcut) is `Other`. */
  static readonly read = (body: string): SlackInteraction => {
    const form = new URLSearchParams(body)
    const payload = form.get('payload')
    if (payload !== null) {
      const decoded = decodeBlockActions(payload)
      if (decoded._tag === 'None') return { _tag: 'Other' }
      const actions = decoded.value
      const action = actions.actions[0]
      const channel = actions.channel?.id ?? actions.container?.channel_id
      const ts = actions.message?.ts ?? actions.container?.message_ts
      if (action === undefined || action.value === undefined || channel === undefined || ts === undefined) return { _tag: 'Other' }
      return {
        _tag: 'Press',
        id: actions.trigger_id ?? `${channel}/${ts}/${action.action_ts ?? action.action_id}`,
        team: actions.team?.id ?? actions.user.team_id,
        user: actions.user.id,
        button: action.value,
        channel,
        root: actions.message?.thread_ts ?? actions.container?.thread_ts ?? ts,
        responseUrl: actions.response_url,
      }
    }
    const command = form.get('command')
    const user = form.get('user_id')
    const channel = form.get('channel_id')
    const responseUrl = form.get('response_url')
    if (command === null || user === null || channel === null || responseUrl === null) return { _tag: 'Other' }
    const line = (form.get('text') ?? '').trim()
    const space = line.search(/\s/u)
    const word = (space === -1 ? line : line.slice(0, space)).toLowerCase()
    const name = chatChannelCommandNames.find(each => each === word)

    return {
      _tag: 'Command',
      id: form.get('trigger_id') ?? `${channel}/${user}/${line}`,
      command,
      team: form.get('team_id') ?? '',
      user,
      userName: form.get('user_name') ?? user,
      channel,
      name,
      word,
      value: space === -1 ? '' : line.slice(space + 1).trim(),
      responseUrl,
    }
  }

  /** What `/notre` alone, or with a word it does not know, answers: the three it does, and the thread's own. */
  static readonly help = (command: string, bot = 'notre') =>
    [
      `\`${command} bridge [title]\` opens a NOTREcode thread mirrored into a new thread here.`,
      `\`${command} status\` says whether the bridge listens here, who may start a turn, and which agent profile answers.`,
      `\`${command} profile [id]\` shows or sets the agent profile this channel’s new threads run as.`,
      `In a mirrored thread, reply \`@${bot} model <id>\`, \`@${bot} effort <level>\` or \`@${bot} profile <id>\` to change what its next turns use.`,
    ].join('\n')

  /**
   * A thread command (M66): Slack runs no app slash command inside a thread, so a mirrored thread's model, effort and
   * profile are set by a reply that starts with the bot's mention, read here from the message's plain text
   * (`@U0BOT model x`, or `@notrebot model x` when Slack labelled the mention). A model, effort or profile id is one
   * word, so a sentence that starts with the same word (`@notre profile the slow endpoint`) is a message, not a
   * command swallowed with a private refusal. Anything else is a message.
   */
  static readonly threadCommand = (text: string, bot: { readonly id: string; readonly name: string }) => {
    const match = /^@(\S+)\s+(\S+)(?:\s+(\S+))?$/u.exec(text.trim())
    if (match === null || (match[1] !== bot.id && match[1] !== bot.name)) return undefined
    const name = chatCommandNames.find(each => each === match[2]?.toLowerCase())
    return name === undefined ? undefined : { name, value: (match[3] ?? '').trim() }
  }

  /** What a bare thread command answers: how to give it its value. */
  static readonly threadUsage = (name: ChatCommandName, bot: string) =>
    `Reply \`@${bot} ${name} <${name === 'effort' ? 'level' : 'id'}>\` in this thread to change what its next turns use; only a listed prompter may.`

  /** `/notre model` typed in a channel: Slack runs app commands only there, so the line says where it works instead. */
  static readonly threadHint = (command: string, name: ChatCommandName, bot: string) =>
    `\`${command} ${name}\` changes one mirrored thread, and Slack runs no app command inside a thread: reply \`@${bot} ${name} <value>\` in the mirrored thread instead.`

  /** The first word of a channel command that names no channel command, when it is a thread command's. */
  static readonly threadWord = (command: SlackCommand) => (command.name === undefined ? chatCommandNames.find(each => each === command.word) : undefined)

  /**
   * A message's Block Kit body with its buttons: the text as a section, the buttons under it. The plain `text` stays
   * beside it as the notification's and screen reader's fallback. Each button carries its bridge id as `value`, which a
   * press hands back; it is a reference, never a grant.
   */
  static readonly blocks = (text: string, buttons: ReadonlyArray<ChatButton>) => [
    { type: 'section', text: { type: 'mrkdwn', text: sectionText(text) } },
    {
      type: 'actions',
      elements: buttons.map((button, index) => ({
        type: 'button',
        action_id: `notre-${index}`,
        text: { type: 'plain_text', text: button.label },
        value: button.id.slice(0, maxValue),
        ...(button.style === 'danger' ? { style: 'danger' } : { style: 'primary' }),
      })),
    },
  ]

  /**
   * Whether a `response_url` is one the adapter answers: Slack's hooks over https, or the configured API's own origin (a
   * local fixture). A signed payload names it, but checking keeps the answer from ever going anywhere else.
   */
  static readonly answerable = (responseUrl: string, apiOrigin: string) => {
    const url = URL.parse(responseUrl)
    if (url === null) return false
    if (url.origin === apiOrigin) return true

    return url.protocol === 'https:' && slackHooks(url.hostname)
  }
}
