import { PULL_REQUEST_FILES_LIMIT } from '../../domain/pull-request-files.ts'

export const filesListedTextOf = (filesCount: number, totalFiles: number | null | undefined, truncated: boolean): string => {
  const count = filesCount.toLocaleString('en-US')
  if (truncated && totalFiles !== null && totalFiles !== undefined) {
    return `${count} of ${totalFiles.toLocaleString('en-US')} files`
  }
  if (truncated) {
    return `The first ${count} ${filesCount === 1 ? 'file' : 'files'}`
  }
  return `${count} ${filesCount === 1 ? 'file' : 'files'}`
}

export const filesLimitSentence = `GitHub lists at most ${PULL_REQUEST_FILES_LIMIT.toLocaleString('en-US')} files, so the rest are not shown.`

export const fileTreeIncompleteTextOf = (options: {
  readonly filesCount: number
  readonly totalFiles: number | null | undefined
  readonly truncated: boolean
  readonly limitReached: boolean
}): string | null => {
  if (!options.truncated) {
    return null
  }
  const listed = filesListedTextOf(options.filesCount, options.totalFiles, true)
  const onlyLoaded = `${listed}; the tree lists only the files loaded so far.`
  return options.limitReached ? `${onlyLoaded} ${filesLimitSentence}` : onlyLoaded
}
