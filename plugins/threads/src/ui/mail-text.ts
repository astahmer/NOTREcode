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

/**
 * The answer line is read in both forms: the one stored messages keep (ends at the `}.`) and the one the mail plugin posts
 * now, which adds the sentence about `"wake": false`. Stored history is read as it was written; this is not a shim.
 */
const mailPattern =
  /^Message (\S+) from (.+?)(?: \(reply to (\S+)\))?:\n\n([\s\S]*?)\n\nAnswer it with agents_send \{[^\n]*\}\.(?: A thanks or a plain status goes with "wake": false\.)?$/u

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

export class MailTexts {
  static readonly parse = parse
  static readonly repeats = repeats
}
