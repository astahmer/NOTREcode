import { RunReason } from '@notrecode/runs/run-control'

/**
 * The step that stopped, in the words a person reads on the board: a run's reason begins with its error's tag
 * (`WorkspaceIoFailure: …`), which says nothing to them, and the run's own page reads the same line in parts.
 */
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

/** A file system's own words without the code in front of them: `EBUSY: resource busy` reads as `resource busy`. */
const withoutCode = (detail: string): string => detail.replace(/^E[A-Z]+:\s*/u, '').trim()

/** One sentence that ends as one, so a lead, a detail and a way out do not run into each other. */
const sentence = (text: string): string => {
  const trimmed = text.trim()

  return trimmed === '' || /[.!?\u2026]$/u.test(trimmed) ? trimmed : `${trimmed}.`
}

/**
 * What a person reads for a removal that failed: what happened, then the next step — the reason a run keeps is one line for
 * the machines (`<ErrorTag>: <detail> — <hint>`), and both the row's notice and the page's say it in their words.
 */
export const removalFailureWords = (reason: string): string => {
  // A run that ended with nothing to say: the record is still here, and Remove is the way on.
  if (reason.trim() === '') return 'The removal did not finish. Choose Remove again once that is fixed.'
  const parsed = RunReason.parse(reason)
  const lead = leadOf(parsed.name)
  const detail = withoutCode(parsed.detail)
  const what = detail === '' ? sentence(lead) : `${lead}: ${sentence(detail)}`
  // The one step that ends it: the error's own way out, or, for a failure that named none, the row's own Remove.
  const next = parsed.hint === '' ? 'Choose Remove again once that is fixed.' : sentence(parsed.hint)

  return `${what} ${next}`
}
