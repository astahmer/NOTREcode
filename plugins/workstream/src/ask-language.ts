/** What a person says to agree or to thank. "go ahead" is not among them: it starts the work it answers. */
const agreeing = [
  'ah|oh|well|yes|yep|yeah|ok(?:ay)?|exactly|fine|done|sure|i think',
  'perfect|great|nice|cool|awesome|agreed',
  "(?:(?:it|that)(?:'?s| is) |(?:sounds|looks) )(?:fine|good|great|perfect)(?: (?:to|for|with) me)?",
  '(?:that )?works for me|makes sense|got it',
  "(?:that is|that'?s) (?:exactly )?what i wanted",
  '(?:thanks?|thank you|thx)(?: a lot| so much)?(?: for (?:checking|the update|your help))?',
  'that helps(?: a lot)?',
].join('|')
const agreement = new RegExp(`^(?:(?:${agreeing})[\\s,.!]+)*(?:${agreeing})[\\s,.!]*$`, 'iu')
const continuation = /^(?:megacook (?:this|that|it)|do (?:this|that|it)(?: for me)?(?: btw)?(?: if still needed)?)[.!]*$/iu
/** "like a browser plugin or so": an example of what the sentence before it said. A longer one can hold a request of its own. */
const example = /^(?:like (?:an?|when|whenever)|for example|e\.g\.|such as)\s.{1,120}$/iu
const request =
  /^(?:(?:can|could|would) (?:you|u|we) (?:please |just )?(?:add|remove|clean ?up|ship|make|fix|do|run|change|update|send|remind|create|move|delete|implement|drop|land|hide|rename|replace|turn)\b|would it be possible to\b|what about \w+ing\b|how about we\b)/iu
const question =
  /\?|^(?:why|where|when|who|whose|how (?:do|did|can|is|are|much|many)|what(?:'s|s| is| are| do| did| happens)|did (?:you|u)|is there|are there|wdyt)\b/iu
/** A question typed without its mark: "does this reset at midnight". Not "can you…" or "do the…", which ask for work. */
const inverted =
  /^(?:(?:so|and|but|ok) )?(?:(?:is|are|was|were|does|did|has|will|should) (?:i|you|u|we|they|it|this|that|these|those|the|my|our)|(?:do|have) (?:i|you|u|we|they))\b/iu
const pointer = /\b(?:this|that|it|these|those|here)\b/iu

const clipped = (text: string, room = 100) => (text.length <= room ? text : text.slice(0, room - 3).replace(/\s+\S*$/u, '') + '…')

/** What an ask's own words say about it: word lists and the question mark, English only, no model call. */
export class AskLanguage {
  /** "ah yes exactly": agreement alone asks for nothing. */
  static agrees = (text: string) => agreement.test(text)

  /** "megacook this.": a bare go-ahead for what was said before it. */
  static continues = (text: string) => continuation.test(text)

  /** Whether a sentence only gives an example of the one before it, and belongs to it. */
  static illustrates = (text: string) => example.test(text)

  /** Whether a sentence names its subject only by pointing at it ("is this fixed now?"): no other ask takes its subject from it. */
  static pointsBack = (text: string) => continuation.test(text) || (text.length < 45 && pointer.test(text))

  /** Whether the person waits for an answer; "can you add a filter?" waits for work instead. */
  static asksForAnswer = (text: string) => {
    const words = text.replace(/https?:\/\/\S+|`[^`]*`/gu, '').trim()
    return !request.test(words) && (question.test(words) || inverted.test(words))
  }

  /** What the message around the ask said, when its `reason:` holds that. */
  static context = (reason: string | null) => (reason?.startsWith('Context: ') ? reason.slice(9) : undefined)

  /**
   * An ask's title in its two parts: the person's words, and what they are about, which is not theirs. An added
   * `subject:` always shows; the message around the ask only where the words merely point at something.
   */
  static parts = (input: { readonly text: string; readonly subject: string | null; readonly reason: string | null }) => {
    const words = input.text.replace(/\s+/gu, ' ').trim()
    const about = input.subject ?? (AskLanguage.pointsBack(words) ? AskLanguage.context(input.reason) : undefined)
    if (!about) return { words: clipped(words), about: null }
    const kept = clipped(words, Math.max(45, 90 - about.length))
    return { words: kept, about: clipped(about.replace(/\s+/gu, ' ').trim(), 90 - kept.length) }
  }

  /** The two parts on one line, for a channel that prints text: "is this fixed now? · about: the save button". */
  static title = (input: { readonly text: string; readonly subject: string | null; readonly reason: string | null }) => {
    const { words, about } = AskLanguage.parts(input)
    return about === null ? words : `${words} · about: ${about}`
  }
}
