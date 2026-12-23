/**
 * A message another agent sent with `agents_send`, as the mail plugin posts it into the recipient's thread
 * (`plugins/agent-mail/src/plugin.ts` `textOf`): the sender, the mail it answers, the body, and the line telling the model
 * how to answer, which a person reading the thread does not need.
 */

export interface MailText {
  /** Null for a reply an agent relayed by hand: it was never a mail of its own. */
  readonly id: string | null
  readonly from: string
  readonly replyTo: string | null
  readonly body: string
}

const mailPattern = /^Message (\S+) from (.+?)(?: \(reply to (\S+)\))?:\n\n([\s\S]*?)\n\nAnswer it with agents_send \{[^\n]*\}\.$/u

/**
 * A reply an agent relayed some other way when `agents_send` refused it (rate limit, hop bound), headed the way agents
 * write it: `[from thread <id>, re <mail>; <why>]`. The why is about delivery, not the message, so the card leaves it out.
 */
const relayedPattern = /^\[from thread ([^\s,;\]]+)(?:, re ([^\s,;\]]+))?(?:; [^\]\n]*)?\]\s*([\s\S]*)$/u

const parse = (text: string): MailText | null => {
  const match = mailPattern.exec(text)
  if (match !== null) return { id: match[1] ?? '', from: match[2] ?? '', replyTo: match[3] ?? null, body: match[4] ?? '' }
  const relayed = relayedPattern.exec(text)
  if (relayed === null) return null
  return { id: null, from: relayed[1] ?? '', replyTo: relayed[2] ?? null, body: relayed[3] ?? '' }
}

/** Two mails one card can stand for: one sender, one body (an agent answering N queued mails with the same words). */
const repeats = (left: MailText, right: MailText) => left.from === right.from && left.body === right.body

/** Past this many lines a mail's card shows its first ones, and "Show all N lines". */
const fold = 12

/**
 * A mail with only the first `fold` lines of its body, its head and its last line kept so it still parses as the same
 * mail, and how many lines the whole body has. Null for a text that is no mail, or one short enough to be drawn whole.
 */
const folded = (text: string): { readonly text: string; readonly lines: number } | null => {
  const mail = parse(text)
  if (mail === null) return null
  const lines = mail.body.split('\n')
  if (lines.length <= fold) return null
  // A relayed reply ends with its body; a mail's body follows its head and a blank line.
  const start = mail.id === null ? text.length - mail.body.length : text.indexOf('\n\n') + 2
  return { text: `${text.slice(0, start)}${lines.slice(0, fold).join('\n')}${text.slice(start + mail.body.length)}`, lines: lines.length }
}

export class MailTexts {
  static readonly fold = fold
  static readonly folded = folded
  static readonly parse = parse
  static readonly repeats = repeats
}
