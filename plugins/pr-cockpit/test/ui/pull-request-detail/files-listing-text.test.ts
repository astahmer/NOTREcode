import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { fileTreeIncompleteTextOf, filesLimitSentence, filesListedTextOf } from '../../../src/ui/pull-request-detail/files-listing-text.ts'

describe('files listing text', () => {
  it('uses the files view numbers and wording for a complete, truncated or capped list', () => {
    expect(filesListedTextOf(1, 7, false)).toBe('1 file')
    expect(filesListedTextOf(3, 7, true)).toBe('3 of 7 files')
    expect(filesListedTextOf(1, null, true)).toBe('The first 1 file')
    expect(filesListedTextOf(3, null, true)).toBe('The first 3 files')
    expect(filesListedTextOf(3000, 3000, true)).toBe('3,000 of 3,000 files')
  })

  it('says the tree lists only loaded files, and at the limit that the rest are not shown', () => {
    expect(fileTreeIncompleteTextOf({ filesCount: 3, totalFiles: 7, truncated: false, limitReached: false })).toBeNull()
    expect(fileTreeIncompleteTextOf({ filesCount: 3, totalFiles: 7, truncated: true, limitReached: false })).toBe(
      '3 of 7 files; the tree lists only the files loaded so far.',
    )
    expect(fileTreeIncompleteTextOf({ filesCount: 3, totalFiles: 7, truncated: true, limitReached: true })).toBe(
      `3 of 7 files; the tree lists only the files loaded so far. ${filesLimitSentence}`,
    )
    expect(filesLimitSentence).toBe('GitHub lists at most 3,000 files, so the rest are not shown.')
  })
})
