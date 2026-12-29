import type { ShownDiff } from './shown-diff.ts'

export const FILE_TEXT_BYTE_LIMIT = 1024 * 1024

export const FileTextUnavailableReason = ['too-large', 'not-text', 'missing', 'time', 'failed'] as const
export type FileTextUnavailableReason = (typeof FileTextUnavailableReason)[number]

export interface PullRequestFileTextRequest {
  readonly shownDiff: ShownDiff
  readonly path: string
}

export type PullRequestFileText =
  | { readonly _tag: 'Found'; readonly text: string }
  | { readonly _tag: 'Unavailable'; readonly reason: FileTextUnavailableReason }

export const fileTextRevisionOf = (shownDiff: ShownDiff): string | null => (shownDiff._tag === 'AllChanges' ? shownDiff.headSha : shownDiff.sha)

export const decodeFileText = (bytes: Uint8Array): PullRequestFileText => {
  if (bytes.byteLength > FILE_TEXT_BYTE_LIMIT) {
    return { _tag: 'Unavailable', reason: 'too-large' }
  }
  try {
    return { _tag: 'Found', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  } catch {
    return { _tag: 'Unavailable', reason: 'not-text' }
  }
}
