import { redactText } from '@notrecode/runtime-contracts/text'
import type { MessagePart } from '@notrecode/threads/contracts'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The share page: plain server-rendered HTML, one function per page kind. Pure, so the projector, the redaction and the
 * escaping are unit-tested without a database. The page never carries a `<script>`: a thread title, a message or a tool
 * name is text in the document, and the CSP the route sends forbids one anyway.
 */

/** One rendered message: who wrote it, when, and its text lines. Built from `Message`s, never from the page's own HTML. */
export const ShareEntry = Schema.Struct({
  /** The message's seq, for a range and the per-message Hide; absent on a summary and on links made before ranges. */
  seq: Schema.optionalKey(Schema.Int),
  author: Schema.String,
  at: Schema.Int,
  /** Text already redacted and clipped by the caller (`project`). */
  lines: Schema.Array(Schema.String),
})
export type ShareEntry = typeof ShareEntry.Type

/** A snapshot keeps exactly this, so decoding a stored snapshot is one Schema, not hand-checked fields. */
export const ShareEntries = Schema.Array(ShareEntry)

type ShareInclude = 'text' | 'text-and-tool-names'

/** The two part kinds a page may read; every other kind is matched by `_tag` alone and dropped. */
type ProjectablePart = MessagePart

interface ProjectableMessage {
  readonly seq?: number
  readonly author: { readonly id: string }
  readonly at: number
  readonly parts: ReadonlyArray<ProjectablePart>
}

const escapePattern = /[&<>"']/g
const escapeReplacements = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;'],
  ["'", '&#39;'],
])

/** Every interpolated string goes through this: `& < > " '`. */
const escapeHtml = (value: string): string => value.replace(escapePattern, character => escapeReplacements.get(character) ?? character)

/** Home directories are the same as a credential on a public page: `~` is the whole story. */
const homePathPattern = /(\/Users|\/home)\/[^/\s]+/g

/** `redactText`'s credential shapes, then home paths. Best effort: the README tells the user to review before sharing. */
const redact = (text: string): string => redactText(text).text.replace(homePathPattern, '~')

/** One replacement in a redacted line: offsets into the redacted text. */
export interface RedactionMark {
  readonly start: number
  readonly end: number
  readonly kind: 'secret' | 'path'
}

/** One line after redaction: its text, what was replaced, and where. */
export interface RedactedLine {
  readonly text: string
  readonly secrets: number
  readonly paths: number
  readonly marks: ReadonlyArray<RedactionMark>
}

/** `redactText` writes one of these per credential it replaced. */
const secretMarkPattern = /\[REDACTED(?::[a-z-]+)?\]/g

/**
 * `redact`, also reporting what it replaced and where (the Publish tab's highlights and "N secrets, M paths hidden"). The
 * counts are `redactText`'s own and the home paths replaced; the marks are offsets into the returned text.
 */
const redactCounted = (text: string): RedactedLine => {
  const first = redactText(text)
  const marks: Array<RedactionMark> = []
  let paths = 0
  let shift = 0
  const out = first.text.replace(homePathPattern, (match: string, _prefix: string, offset: number) => {
    marks.push({ start: offset + shift, end: offset + shift + 1, kind: 'path' })
    shift += 1 - match.length
    paths++
    return '~'
  })
  for (const found of out.matchAll(secretMarkPattern)) marks.push({ start: found.index, end: found.index + found[0].length, kind: 'secret' })
  marks.sort((left, right) => left.start - right.start)
  return { text: out, secrets: first.count, paths, marks }
}

/** A clipped line keeps only the marks it still holds whole. */
const clipCounted = (line: RedactedLine, maxChars: number): RedactedLine => {
  const text = TextKit.clip({ text: line.text, max: maxChars })
  return { ...line, text, marks: line.marks.filter(mark => mark.end <= text.length) }
}

/** What redaction replaced across a page: totals and, per entry and line, the marks. */
export interface RedactionReport {
  readonly secrets: number
  readonly paths: number
  readonly spans: ReadonlyArray<RedactionMark & { readonly entry: number; readonly line: number }>
}

/** A page's entries as served, and the redaction report the Publish tab shows for them. */
export interface RedactedPage {
  readonly entries: ReadonlyArray<ShareEntry>
  readonly report: RedactionReport
}

/**
 * Keeps only what a public page may show: `Text` lines, and for `text-and-tool-names` one `used tool <name>` line per
 * tool call. Tool input, tool output, attachments and extension parts are dropped, never redacted and kept.
 */
const projectCounted = (messages: ReadonlyArray<ProjectableMessage>, include: ShareInclude, maxChars: number): RedactedPage => {
  let secrets = 0
  let paths = 0
  const spans: Array<RedactionReport['spans'][number]> = []
  const entries = messages.map((message, entry) => {
    const lines: Array<string> = []
    const push = (raw: string) => {
      const line = clipCounted(redactCounted(raw), maxChars)
      secrets += line.secrets
      paths += line.paths
      for (const mark of line.marks) spans.push({ ...mark, entry, line: lines.length })
      lines.push(line.text)
    }
    for (const part of message.parts) {
      if (part._tag === 'Text') {
        if (part.text.trim().length > 0) push(part.text)
        continue
      }
      if (include === 'text-and-tool-names' && part._tag === 'ToolCall') push(`used tool ${part.tool}`)
    }
    return message.seq === undefined
      ? { author: message.author.id, at: message.at, lines }
      : { seq: message.seq, author: message.author.id, at: message.at, lines }
  })
  return { entries, report: { secrets, paths, spans } }
}

const project = (messages: ReadonlyArray<ProjectableMessage>, include: ShareInclude, maxChars: number): ReadonlyArray<ShareEntry> =>
  projectCounted(messages, include, maxChars).entries

/**
 * A summary page's one entry: the creator's edited text, redacted here on the server whatever the browser sent, one
 * line per paragraph.
 */
const summaryCounted = (text: string, at: number, maxChars: number): RedactedPage => {
  const paragraphs = text
    .split(/\n\s*\n/)
    .map(paragraph => paragraph.trim())
    .filter(paragraph => paragraph.length > 0)
  const message: ProjectableMessage = { author: { id: 'AI summary' }, at, parts: paragraphs.map(paragraph => ({ _tag: 'Text', text: paragraph }) as const) }
  return projectCounted([message], 'text', maxChars)
}

const timeOf = (at: number): string => new Date(at).toISOString().replace('T', ' ').slice(0, 16)

const style = `
:root { color-scheme: light dark; }
body { margin: 0 auto; max-width: 44rem; padding: 2rem 1rem 4rem; font: 16px/1.6 system-ui, sans-serif; }
h1 { font-size: 1.35rem; margin: 0 0 .25rem; }
p.meta { margin: 0 0 2rem; opacity: .7; font-size: .875rem; }
ol { list-style: none; margin: 0; padding: 0; }
li { padding: 1rem 0; border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); }
li header { font-size: .8125rem; opacity: .7; margin-bottom: .375rem; }
li p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
form { display: flex; gap: .5rem; flex-wrap: wrap; margin: 1.5rem 0; }
input { flex: 1 1 12rem; min-height: 44px; padding: 0 .625rem; font: inherit; }
button { min-height: 44px; padding: 0 1rem; font: inherit; }
p.error { color: #b3261e; margin: 0 0 1rem; }
`.trim()

const document_ = (options: { readonly title: string; readonly body: string }): string =>
  `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">
<title>${escapeHtml(options.title)}</title>
<style>${style}</style>
</head>
<body>
${options.body}
</body>
</html>`

/** The one page every unavailable link gets: unknown, expired and revoked read alike, so the page cannot be probed. */
const notFoundPage = (): string =>
  document_({
    title: 'This link is not available',
    body: '<h1>This link is not available</h1>\n<p class="meta">Ask the person who shared it for a new link.</p>',
  })

/** The passphrase form; `formAction` is the link's own path, so a grant cookie stays scoped to it. */
const passphrasePage = (options: { readonly title: string; readonly formAction: string; readonly error: string | null }): string => {
  const error = options.error === null ? '' : `<p class="error">${escapeHtml(options.error)}</p>\n`
  return document_({
    title: `${options.title} · passphrase`,
    body: `<h1>${escapeHtml(options.title)}</h1>
<p class="meta">This link is protected: enter its passphrase.</p>
${error}<form method="post" action="${escapeHtml(options.formAction)}">
<input type="password" name="passphrase" autocomplete="off" required aria-label="Passphrase">
<button type="submit">Open</button>
</form>`,
  })
}

const rateLimitedPage = (options: { readonly retryAfterSeconds: number }): string =>
  document_({
    title: 'Too many requests',
    body: `<h1>Too many requests</h1>\n<p class="meta">Try again in ${escapeHtml(String(options.retryAfterSeconds))} seconds.</p>`,
  })

/**
 * The thread page. `live` adds the meta refresh that keeps the page current; `token` goes into the refresh URL only (never
 * a script), and `needPassphrase` is only ever false on the page that rendered the messages.
 */
const render = (options: {
  readonly title: string
  readonly entries: ReadonlyArray<ShareEntry>
  readonly live: boolean
  readonly token: string
  /** The meta line under the title; default `Shared read-only`. A summary page names its editor here. */
  readonly label?: string | null | undefined
}): string => {
  const refresh = options.live ? `\n<meta http-equiv="refresh" content="30; url=/share/${encodeURIComponent(options.token)}?refresh=1">` : ''
  const items =
    options.entries.length === 0
      ? '<p class="meta">No messages yet.</p>'
      : `<ol>
${options.entries
  .map(
    entry => `  <li>
    <header>${escapeHtml(entry.author)} · ${escapeHtml(timeOf(entry.at))}</header>
${entry.lines.map(line => `    <p>${escapeHtml(line)}</p>`).join('\n')}
  </li>`,
  )
  .join('\n')}
</ol>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive, nosnippet">${refresh}
<title>${escapeHtml(options.title)}</title>
<style>${style}</style>
</head>
<body>
<h1>${escapeHtml(options.title)}</h1>
<p class="meta">${escapeHtml(options.label ?? 'Shared read-only')}</p>
${items}
</body>
</html>`
}

/**
 * The share page's pure helpers, one namespace so a caller reads `SharePage.render` rather than a bag of top-level
 * functions: the projector, redaction and escaping are all page concerns.
 */
export class SharePage {
  static readonly escapeHtml = escapeHtml
  static readonly redact = redact
  static readonly project = project
  static readonly projectCounted = projectCounted
  static readonly summaryCounted = summaryCounted
  static readonly redactCounted = redactCounted
  static readonly notFoundPage = notFoundPage
  static readonly passphrasePage = passphrasePage
  static readonly rateLimitedPage = rateLimitedPage
  static readonly render = render
  static readonly entries = ShareEntries
}
