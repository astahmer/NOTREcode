import { RunReason } from '@notrecode/runs/run-control'

/**
 * What a failed removal says on the board: what happened, in a few words, then the one next step, naming the button the
 * dialog puts there (`Remove`). A run's reason is one line for the machines — `<ErrorTag>: <detail> — <hint>` — with the
 * commands and backticks an error's way out is written with; the row reads the same line in parts and leaves the tag and
 * the commands to the run's own page, where a person who wants them looks.
 */

/** What the step that stopped could not do. */
const leadOf = (name: string): string => {
  switch (name) {
    case 'WorkspaceIoFailure':
      return 'Could not delete the folder'
    case 'WorkspaceFolderChanged':
      return 'A different folder is at that path now'
    case 'WorkspaceHasChanges':
      return 'The workspace was kept: it still holds work no commit carries'
    case 'WorkspaceHasIgnoredFiles':
      return 'The workspace was kept: its folder holds files no commit carries'
    case 'WorkspaceInUse':
      return 'The workspace was kept: something still works in it'
    case 'WorkspaceMissingDirectory':
      return 'The workspace folder is gone'
    case 'WorkspaceStorageFailure':
      return 'The workspace record could not be read'
    case 'JjCommandFailed':
    case 'GitCommandFailed':
      return 'The version control refused'
    default:
      return 'The removal stopped'
  }
}

/** The one step out, in the board's own words: the dialog's button is `Remove`, so the row names it that way. */
const nextOf = (name: string): string => {
  switch (name) {
    case 'WorkspaceIoFailure':
      return 'Close what still uses it, then choose Remove again.'
    case 'WorkspaceFolderChanged':
      return 'Choose Remove again to delete the folder that stands there now.'
    case 'WorkspaceHasChanges':
      return 'Land that work first, then choose Remove again.'
    case 'WorkspaceHasIgnoredFiles':
      return 'Move the files you need out of the folder, then choose Remove again.'
    case 'WorkspaceInUse':
      return 'Wait for what works there to settle, then choose Remove again.'
    case 'WorkspaceMissingDirectory':
      return 'Only its record is left: choose Remove again to drop it.'
    case 'WorkspaceStorageFailure':
      return 'Fix the storage it could not read, then choose Remove again.'
    case 'JjCommandFailed':
    case 'GitCommandFailed':
      return 'Nothing was deleted: fix what the version control refused, then choose Remove again.'
    default:
      return 'Choose Remove again once that is fixed.'
  }
}

/**
 * A file system's own words, without what a row cannot hold: the code in front (`EBUSY:`), the call that ends them
 * (`rmdir '/a/long/path'`), the comma such a call leaves behind, and any backtick.
 */
const withoutNoise = (detail: string): string =>
  detail
    .replace(/^E[A-Z]+:\s*/u, '')
    .replace(/,?\s*(?:rmdir|unlink|opendir|open|stat|rm)\s+'[^']*'/gu, '')
    .replaceAll('`', '')
    .replace(/[,;]+$/u, '')
    .trim()

/** One sentence that ends as one. */
const sentence = (text: string): string => {
  const trimmed = text.trim()

  return trimmed === '' || /[.!?\u2026]$/u.test(trimmed) ? trimmed : `${trimmed}.`
}

/** How much of what went wrong a row still says: past this the lead alone, with the way out. */
const longestDetail = 60

/**
 * What a person reads for a removal that failed: `Could not delete the folder: directory not empty. Close what still uses
 * it, then choose Remove again.` Two sentences, both ended, and no error tag among them.
 */
export const removalFailureWords = (reason: string): string => {
  // A run that ended with nothing to say: the record is still here, and Remove is the way on.
  if (reason.trim() === '') return 'The removal did not finish. Choose Remove again once that is fixed.'
  const parsed = RunReason.parse(reason)
  const detail = withoutNoise(parsed.detail)
  const lead = leadOf(parsed.name)
  const what = detail === '' || detail.length > longestDetail ? sentence(lead) : `${lead}: ${sentence(detail)}`

  return `${what} ${sentence(nextOf(parsed.name))}`
}
