import { Highlight } from '@notrecode/web-plugin/highlight'
import { Effect, Schema } from 'effect'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { parseUnifiedPatch } from '../../domain/unified-patch.ts'
import type { PatchLine } from '../../domain/unified-patch.ts'

/**
 * Syntax colours for the Files changed diffs, drawn with the page's own highlighter (`@notrecode/web-plugin/highlight`,
 * the one NOTREcode's Files viewer and Reviews use). Each side of a file's hunks is coloured as one text, so a removed
 * line reads in its old file's grammar and an added one in its new file's, the way Reviews colours a change set.
 */

/** One line's tokens as the highlighter coloured them. */
export const LineTokens = Schema.Array(Schema.Struct({ text: Schema.String, tone: Schema.NullOr(Schema.Literals(Highlight.tones)) }))
export type LineTokens = typeof LineTokens.Type

/** One file's coloured lines by side and number: `o12` is the old side's line 12, `n12` the new side's. */
export const FileTones = Schema.Record(Schema.String, LineTokens)
export type FileTones = typeof FileTones.Type

/** Every coloured file's lines, by path. */
export const PullRequestFileTones = Schema.Record(Schema.String, FileTones)
export type PullRequestFileTones = typeof PullRequestFileTones.Type

/** One side of one file's hunks to colour, and the key of each of its lines. */
export const ToneSource = Schema.Struct({ path: Schema.String, keys: Schema.Array(Schema.String), text: Schema.String })
export type ToneSource = typeof ToneSource.Type

const toneKeyOf = (line: PatchLine): string | null => {
  switch (line.kind) {
    case 'removed':
      return `o${line.oldLine}`
    case 'added':
    case 'context':
      return `n${line.newLine}`
    case 'note':
      return null
  }
}

const sidesOf = (path: string, patch: string): ReadonlyArray<ToneSource> => {
  const lines = parseUnifiedPatch(patch).flatMap(hunk => hunk.lines)
  const old = lines.filter(line => line.kind === 'removed' || line.kind === 'context')
  const next = lines.filter(line => line.kind === 'added' || line.kind === 'context')
  return [
    { path, keys: old.map(line => `o${line.oldLine}`), text: old.map(line => line.text).join('\n') },
    { path, keys: next.map(line => `n${line.newLine}`), text: next.map(line => line.text).join('\n') },
  ].filter(side => side.keys.length > 0)
}

// oxlint-disable-next-line antislop/no-export-bag -- the diff tone seam: the commit and detail views, loaded diff modules and tests pass tone sources and highlighted tokens through these helpers
export const toneSourcesOfPatch = (path: string, patch: string): ReadonlyArray<ToneSource> =>
  Highlight.languageOf(path) === undefined ? [] : sidesOf(path, patch)

/** What of `files` the highlighter can colour: each side of every diff in a language it has a grammar for. */
export const toneSourcesOf = (files: ReadonlyArray<PullRequestFile>): ReadonlyArray<ToneSource> =>
  files.flatMap(file => (file.patch === null ? [] : toneSourcesOfPatch(file.path, file.patch)))

/** `sources` coloured, by path and line key; a side the highlighter leaves plain adds nothing. */
export const highlightToneSources = (sources: ReadonlyArray<ToneSource>): Effect.Effect<PullRequestFileTones> =>
  Effect.forEach(sources, source =>
    Highlight.lines({ code: source.text, language: source.path }).pipe(
      Effect.map(lines => ({
        path: source.path,
        lines: source.keys.flatMap((key, at) => {
          const tokens = lines?.[at]
          return tokens === undefined ? [] : [[key, tokens] as const]
        }),
      })),
    ),
  ).pipe(
    Effect.map(read => {
      const tones: Record<string, Record<string, LineTokens>> = {}
      for (const each of read) {
        tones[each.path] = { ...tones[each.path], ...Object.fromEntries(each.lines) }
      }
      return tones
    }),
  )

/** The tokens to draw `line` with, or null to draw it plain: none were read, or they no longer spell its text. */
export const tokensOfLine = (tones: FileTones | undefined, line: PatchLine): LineTokens | null => {
  const key = toneKeyOf(line)
  const tokens = key === null ? undefined : tones?.[key]
  return tokens !== undefined && tokens.map(token => token.text).join('') === line.text ? tokens : null
}
