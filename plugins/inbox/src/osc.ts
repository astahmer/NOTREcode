/**
 * Terminal notification escapes, as cmux, Ghostty, iTerm2, kitty and urxvt read them:
 *
 * 1. `OSC 9 ; <body> ST` (iTerm2). `9;4;…` (ConEmu progress) and other numeric ConEmu subcommands are not notifications.
 * 2. `OSC 777 ; notify ; <title> ; <body> ST` (urxvt, Ghostty).
 * 3. `OSC 99 ; <metadata> ; <payload> ST` (kitty): `p=title|body` picks the field, `d=0` says more chunks follow for the
 *    same `i=<id>`, `e=1` means base64.
 *
 * `OSC` is `ESC ]`; `ST` is `BEL` or `ESC \`. The scanner is incremental: a sequence split across chunks is held until its
 * terminator arrives, so a process writing one byte at a time still produces one notification. Every other byte,
 * other OSC sequences (window titles, hyperlinks) included, passes through unchanged.
 */

export interface TerminalNotification {
  /** Empty when the sequence carried no title (OSC 9). */
  readonly title: string
  readonly body: string
  /** Which escape carried it. */
  readonly code: 9 | 99 | 777
}

export interface ScanResult {
  /** The input without notification sequences. */
  readonly text: string
  readonly notifications: ReadonlyArray<TerminalNotification>
  /** For each notification, where its sequence ended in the scanned input: what tells it apart from an equal one later. */
  readonly ends: ReadonlyArray<number>
}

const esc = '\u001b'
const bel = '\u0007'
const oscStart = `${esc}]`
/** A sequence longer than this is not a notification anyone meant to send: it is passed through as text. */
const maxSequenceLength = 8_192

interface KittyDraft {
  title: string
  body: string
}

const decodeBase64 = (value: string): string => {
  try {
    return new TextDecoder().decode(Uint8Array.from(atob(value), char => char.charCodeAt(0)))
  } catch {
    return ''
  }
}

/** One stateful scanner per output stream (a process log, a command's stdout). */
export const makeOscScanner = () => {
  let pending = ''
  const kitty = new Map<string, KittyDraft>()

  /** Interprets one complete OSC payload (between `ESC ]` and the terminator). `undefined`: not a notification. */
  const interpret = (payload: string): TerminalNotification | 'consumed' | undefined => {
    const separator = payload.indexOf(';')
    const code = separator < 0 ? payload : payload.slice(0, separator)
    const rest = separator < 0 ? '' : payload.slice(separator + 1)
    if (code === '9') {
      if (/^\d+(?:;|$)/u.test(rest)) return undefined
      return rest.trim() === '' ? 'consumed' : { code: 9, title: '', body: rest }
    }
    if (code === '777') {
      const [kind, title = '', ...body] = rest.split(';')
      if (kind !== 'notify') return undefined
      return { code: 777, title, body: body.join(';') }
    }
    if (code === '99') {
      const split = rest.indexOf(';')
      const metadata = split < 0 ? rest : rest.slice(0, split)
      const raw = split < 0 ? '' : rest.slice(split + 1)
      const fields = new Map(
        metadata
          .split(':')
          .filter(entry => entry.includes('='))
          .map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)] as const),
      )
      const id = fields.get('i') ?? ''
      const field = fields.get('p') ?? 'title'
      if (field !== 'title' && field !== 'body') return 'consumed'
      const text = fields.get('e') === '1' ? decodeBase64(raw) : raw
      const draft = kitty.get(id) ?? { title: '', body: '' }
      draft[field] += text
      if (fields.get('d') === '0') {
        kitty.set(id, draft)
        return 'consumed'
      }
      kitty.delete(id)
      // kitty shows a title-only notification with the title as its text.
      return draft.title === '' && draft.body === '' ? 'consumed' : { code: 99, title: draft.title, body: draft.body }
    }
    return undefined
  }

  const push = (chunk: string): ScanResult => {
    const input = pending + chunk
    pending = ''
    const notifications: Array<TerminalNotification> = []
    const ends: Array<number> = []
    let text = ''
    let index = 0
    while (index < input.length) {
      const start = input.indexOf(oscStart, index)
      if (start < 0) {
        // A trailing lone ESC may be the first half of `ESC ]`.
        if (input.endsWith(esc)) {
          text += input.slice(index, -1)
          pending = esc
        } else text += input.slice(index)
        break
      }
      text += input.slice(index, start)
      const bodyStart = start + oscStart.length
      const belAt = input.indexOf(bel, bodyStart)
      const stAt = input.indexOf(`${esc}\\`, bodyStart)
      const terminators = [belAt, stAt].filter(at => at >= 0)
      if (terminators.length === 0) {
        if (input.length - start > maxSequenceLength) {
          text += input.slice(start)
        } else pending = input.slice(start)
        break
      }
      const end = Math.min(...terminators)
      const terminatorLength = end === belAt ? 1 : 2
      const raw = input.slice(start, end + terminatorLength)
      index = end + terminatorLength
      // The cap is a property of the sequence between `ESC ]` and its terminator, so it holds whether or not the
      // terminator arrived in this chunk: an oversized one is text however the writes were split.
      if (end - start > maxSequenceLength) {
        text += raw
        continue
      }
      const found = interpret(input.slice(bodyStart, end))
      if (found === undefined) text += raw
      else if (found !== 'consumed') {
        notifications.push(found)
        ends.push(index)
      }
    }
    return { text, notifications, ends }
  }

  return {
    push,
    /** An unterminated sequence still held back; it is text again if the stream ends here. */
    pending: () => pending,
    /** Ends the stream: returns what was held back as plain text. */
    flush: () => {
      // oxlint-disable-next-line antislop/no-passthrough-variable -- a snapshot: `pending` is cleared before returning it
      const rest = pending
      pending = ''
      return rest
    },
  }
}

/** One-shot scan of a complete text. An unterminated sequence at the end is dropped from `text` and reported as `pending`. */
export const scanOsc = (text: string): ScanResult & { readonly pending: string } => {
  const scanner = makeOscScanner()
  const result = scanner.push(text)
  return { ...result, pending: scanner.pending() }
}
