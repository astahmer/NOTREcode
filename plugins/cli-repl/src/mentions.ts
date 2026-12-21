import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import type { AttachmentInput, MessagePart } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Option, Path } from 'effect'
import { Base64 } from 'effect/encoding'
import type { MentionCandidate } from './line-editor.ts'

/** Larger text files are named, not inlined: the agent can read them with its own tools. */
const maxInlineBytes = 256 * 1024
/** Images and other binary files travel as attachments up to the artifact store's default limit. */
const maxAttachBytes = 20 * 1024 * 1024

const mentionPattern = /(?:^|\s)@([^\s@]+)/gu

/** Extensions sent as files (stored as artifacts) rather than inlined as text. */
const binaryExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf'])

const isBinaryName = (name: string) => binaryExtensions.has(name.slice(name.lastIndexOf('.') + 1).toLowerCase())

/**
 * The path a mention names: `@file:src/main.ts`, the token a web or TUI composer inserts, is the file `@src/main.ts`
 * is, and `token` escapes a space and a `%`. Any other `<kind>:` token (`thread:`, `agent:`, `backlog:`, `skill:`…)
 * names no path: the loop or its plugin resolves it.
 */
const mentionKindPrefix = /^([a-z][a-z0-9-]{0,23}):/u

const mentionedFile = (raw: string): string | undefined => {
  const kind = mentionKindPrefix.exec(raw)?.[1]
  if (kind !== undefined && kind !== 'file') return undefined
  const file = /^file:(.+)$/u.exec(raw)?.[1]
  return (file ?? raw).replaceAll('%20', ' ').replaceAll('%25', '%')
}

type Found =
  | { readonly _tag: 'NotAFile'; readonly name: string }
  | { readonly _tag: 'TooLarge'; readonly name: string }
  | { readonly _tag: 'Text'; readonly name: string; readonly content: string }
  | { readonly _tag: 'File'; readonly name: string; readonly attachment: AttachmentInput }

/**
 * One file as the CLI sends it: base64 read here, so it works against a remote server too. Text files under 256 KiB
 * are inlined as text (no artifact store needed); images and PDFs, and `--attach` of anything, are attachments.
 */
const readFile = Effect.fn('file read')(function* (options: { readonly name: string; readonly project: string; readonly forceAttachment: boolean }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const name = options.name
  const file = path.resolve(options.project, name)
  const info = yield* fs.stat(file).pipe(Effect.option)
  if (Option.isNone(info) || info.value.type !== 'File') return { _tag: 'NotAFile', name } satisfies Found
  const size = Number(info.value.size)
  if (options.forceAttachment || isBinaryName(name)) {
    if (size > maxAttachBytes) return { _tag: 'TooLarge', name } satisfies Found
    const bytes = yield* fs.readFile(file).pipe(Effect.option)
    if (Option.isNone(bytes)) return { _tag: 'NotAFile', name } satisfies Found
    return { _tag: 'File', name, attachment: { base64: Base64.encode(bytes.value), name: path.basename(file) } } satisfies Found
  }
  if (size > maxInlineBytes) return { _tag: 'TooLarge', name } satisfies Found
  const content = yield* fs.readFileString(file).pipe(Effect.option)

  return Option.isNone(content) ? ({ _tag: 'NotAFile', name } satisfies Found) : ({ _tag: 'Text', name, content: content.value } satisfies Found)
})

/**
 * `@path` mentions (pi style) and `--attach` files. A mentioned text file is inlined as a text part after the prompt,
 * so the turn sees it without a tool call; a mentioned image or PDF, and every `--attach` file, is sent as an
 * attachment the artifact store keeps and vision models see. Anything else (an email, a missing path) stays text.
 */
export const expandMentions = Effect.fn('expand mentions')(function* (options: {
  readonly text: string
  readonly project: string
  readonly attach?: ReadonlyArray<string>
}) {
  const named = [...options.text.matchAll(mentionPattern)].flatMap(match => {
    const name = match[1] === undefined ? undefined : mentionedFile(match[1])
    return name === undefined ? [] : [name]
  })
  const names = [...new Set(named)]
  const forced = new Set(options.attach ?? [])
  const mentioned = yield* Effect.forEach(names, name => readFile({ name, project: options.project, forceAttachment: false }), { concurrency: 8 })
  const explicit = yield* Effect.forEach([...forced], name => readFile({ name, project: options.project, forceAttachment: true }), { concurrency: 8 })

  const missing = explicit.flatMap(entry => (entry._tag === 'NotAFile' ? [entry.name] : []))
  const found: ReadonlyArray<Found> = [...mentioned, ...explicit]
  const inlined = found.flatMap(entry => (entry._tag === 'Text' ? [entry] : []))
  const files = found.flatMap(entry => (entry._tag === 'File' ? [entry] : []))
  const parts: ReadonlyArray<MessagePart> = [
    ...(options.text.trim() === '' && files.length > 0 ? [] : [{ _tag: 'Text' as const, text: options.text }]),
    ...inlined.map((entry): MessagePart => ({ _tag: 'Text', text: `<file path="${entry.name}">\n${entry.content}\n</file>` })),
  ]
  return {
    parts,
    attachments: files.map(entry => entry.attachment),
    attached: [...inlined, ...files].map(entry => entry.name),
    skipped: found.flatMap(entry => (entry._tag === 'TooLarge' ? [entry.name] : [])),
    missing,
  }
})

/** How many rows one source reads for a Tab: a menu, not a listing, and one read per Tab. */
export const mentionLimit = 50

/**
 * The `@` completion rows for what is typed: the workspace paths `fs.mentions` ranked for the query, this project's
 * threads by title or id, the agents by id and the backlog items by title or ref — each as the token a web or TUI
 * composer inserts (`Mentions.token`), so a picked row resolves exactly like a pasted one. Files first, then threads,
 * agents and backlog; no total cut drops the last kind on a busy installation. `ranked` rows are already matched by the
 * source, so the editor only prefix-matches a label or a target.
 */
export const mentionCandidates = (options: {
  readonly kind: string | null
  readonly files: ReadonlyArray<string>
  readonly threads: ReadonlyArray<{ readonly id: string; readonly title: string }>
  readonly agents: ReadonlyArray<{ readonly id: string }>
  readonly backlog?: ReadonlyArray<{ readonly id: string; readonly title: string }>
}): ReadonlyArray<MentionCandidate> => {
  const everyKind = options.kind === null
  const rows: ReadonlyArray<MentionCandidate> = [
    ...(everyKind || options.kind === 'file'
      ? options.files.map(file => ({ token: Mentions.token({ kind: 'file', target: file }), label: file, target: file, ranked: true }))
      : []),
    ...(everyKind || options.kind === 'thread'
      ? options.threads.map(thread => ({
          token: Mentions.token({ kind: 'thread', target: thread.id }),
          label: thread.title,
          target: thread.id,
          ranked: false,
        }))
      : []),
    ...(everyKind || options.kind === 'agent'
      ? options.agents.map(agent => ({ token: Mentions.token({ kind: 'agent', target: agent.id }), label: agent.id, target: agent.id, ranked: false }))
      : []),
    ...(everyKind || options.kind === 'backlog'
      ? (options.backlog ?? []).map(item => ({
          token: Mentions.token({ kind: 'backlog', target: item.id }),
          label: item.title,
          target: item.id,
          ranked: false,
        }))
      : []),
  ]
  return rows
}
