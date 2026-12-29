import { processState } from '@notrecode/kernel/process-state'
import { anchorBetweenWithinHunk, anchorInHunks, isDiffLineAt } from '../../domain/diff-placement.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import type { ReviewThread } from '../../domain/pull-request-activity.ts'
import type { DiffLineRef, ReviewAnchor } from '../../domain/pull-request-review.ts'
import type { PatchHunk } from '../../domain/unified-patch.ts'
import { realRowsOf, whitespaceHunksOf as computeWhitespaceHunks } from '../../domain/whitespace-changes.ts'
import type { WhitespaceHunk, WhitespaceLine } from '../../domain/whitespace-changes.ts'
import type { FileReview } from '../pull-request-review/file-review-view.ts'
import { parsedHunksOf } from './parsed-patch-hunks.ts'

const computed = processState({
  key: '@notrecode/pr-cockpit/ui/pull-request-detail/whitespace-hunks#computed',
  make: () => new WeakMap<object, ReadonlyArray<WhitespaceHunk>>(),
})

// oxlint-disable-next-line antislop/no-export-bag -- the whitespace hunk seam: the detail panel and views, chosen lines and file review plus the commits story tests share hunk building, keys and outline helpers
export const whitespaceHunksOf = (file: Pick<PullRequestFile, 'path' | 'patch'>, patch: string): ReadonlyArray<WhitespaceHunk> => {
  const held = computed.get(file)
  if (held !== undefined) {
    return held
  }
  const hunks = computeWhitespaceHunks(parsedHunksOf(file, patch))
  computed.set(file, hunks)
  return hunks
}

export const whitespaceShownFileKey = (path: string): string => `${path}\u0000file`

export const whitespaceShownHunkKey = (path: string, hunkIndex: number): string => `${path}\u0000${hunkIndex}`

export const whitespaceShownFor = (revealedWhitespace: ReadonlyArray<string>, path: string): string => {
  const prefix = `${path}\u0000`
  const parts: Array<string> = []
  for (const key of revealedWhitespace) {
    if (key.startsWith(prefix)) {
      parts.push(key.slice(prefix.length))
    }
  }
  return parts.sort().join(',')
}

export const isWhitespaceShown = (shownForFile: string, hunkIndex: number | null): boolean =>
  shownForFile !== '' && shownForFile.split(',').includes(hunkIndex === null ? 'file' : String(hunkIndex))

export const whitespaceRowsOf = (
  hunk: PatchHunk,
  whitespace: WhitespaceHunk | undefined,
  hideWhitespaceChanges: boolean,
  revealed: boolean,
): ReadonlyArray<WhitespaceLine> =>
  hideWhitespaceChanges && !revealed && whitespace !== undefined && !whitespace.whitespaceOnly ? whitespace.lines : realRowsOf(hunk)

export const rowsOfFileHunk = (
  file: Pick<PullRequestFile, 'path' | 'patch'>,
  hunk: PatchHunk,
  hideWhitespaceChanges: boolean,
  revealedWhitespace: ReadonlyArray<string>,
): ReadonlyArray<WhitespaceLine> => {
  if (file.patch === null) {
    return realRowsOf(hunk)
  }
  const hunks = parsedHunksOf(file, file.patch)
  const index = hunks.indexOf(hunk)
  const whitespace = index === -1 ? undefined : whitespaceHunksOf(file, file.patch)[index]
  const shown = whitespaceShownFor(revealedWhitespace, file.path)
  const revealed = index !== -1 && (isWhitespaceShown(shown, index) || isWhitespaceShown(shown, null))
  return whitespaceRowsOf(hunk, whitespace, hideWhitespaceChanges, revealed)
}

export const heldWhitespaceKeysOf = (options: {
  readonly files: ReadonlyArray<PullRequestFile>
  readonly boxes: ReadonlyArray<ReviewAnchor>
  readonly comments: ReadonlyArray<ReviewAnchor>
  readonly threads: ReadonlyArray<ReviewThread>
  readonly choosing: { readonly path: string; readonly from: DiffLineRef; readonly to: DiffLineRef } | null
  readonly chosen: ReviewAnchor | null
}): ReadonlyArray<string> => {
  const keys: Array<string> = []
  for (const file of options.files) {
    if (file.patch === null) {
      continue
    }
    const hunks = parsedHunksOf(file, file.patch)
    const whitespace = whitespaceHunksOf(file, file.patch)
    for (const [index, hunk] of hunks.entries()) {
      if (whitespace[index]?.whitespaceOnly !== true) {
        continue
      }
      const anchorHeld = (anchor: ReviewAnchor) => anchor.path === file.path && anchorInHunks([hunk], anchor) !== null
      const held =
        options.boxes.some(anchorHeld) ||
        options.comments.some(anchorHeld) ||
        options.threads.some(
          thread =>
            thread.path === file.path &&
            thread.line !== null &&
            !thread.isOutdated &&
            hunk.lines.some(line => isDiffLineAt(line, thread.side, thread.line ?? 0)),
        ) ||
        (options.choosing !== null &&
          options.choosing.path === file.path &&
          anchorBetweenWithinHunk([hunk], file.path, options.choosing.from, options.choosing.to) !== null) ||
        (options.chosen !== null && anchorHeld(options.chosen))
      if (held) {
        keys.push(whitespaceShownHunkKey(file.path, index))
      }
    }
  }
  return keys
}

const hunkHasReview = (review: FileReview | null, hunk: PatchHunk): boolean =>
  review !== null && hunk.lines.some(line => review.byLine.has(line) || review.commented.has(line))

export const hunkHoldsOutline = (hunk: PatchHunk, review: FileReview | null, choiceAnchor: ReviewAnchor | null): boolean =>
  hunkHasReview(review, hunk) || (choiceAnchor !== null && anchorInHunks([hunk], choiceAnchor) !== null)
