/**
 * What the fleet lander reads off a vitest log (one-landing-path P16): the failing test ids a refusal names and known reds
 * keep, the files a run went through (a known red whose file ran without failing is green), and whether vitest printed
 * its summary, so its FAIL lines are the whole answer. Color codes are stripped first; vitest 5 prints a project as a
 * badge (` unit `) where older versions printed `|unit|`.
 */

const colourCodes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu')

const plainLines = (log: string) => log.replaceAll(colourCodes, '').split('\n')

const sortedUnique = (items: ReadonlyArray<string>) => [...new Set(items)].toSorted()

/** Only `<file>.test.ts[ > <test>]` is an id: a FAIL line vitest printed for a dead worker names a stray log line. */
const testId = /^[^ ]+\.test\.[cm]?[jt]sx?( > |$)/u

const failingId = (line: string) => {
  if (!line.startsWith(' FAIL ')) return []
  const id = line
    .replace(/^ FAIL +(\|?[a-z]+\|? +)?/u, '')
    .replace(/ +\[ [^\]]* \]$/u, '')
    .replace(/ +[0-9]+ms$/u, '')

  return testId.test(id) ? [id] : []
}

/** vitest opens its failure summary with `⎯⎯⎯ Failed Tests N ⎯⎯⎯` (or `Failed Suites N`) and closes it with `Test Files`. */
const summaryStart = /^⎯+ Failed (?:Tests|Suites) ([0-9]+) ⎯+$/u
const summaryEnd = /^ +Test Files /u

/**
 * The lines of vitest's failure summaries: a FAIL line a test printed (a stub's fake vitest in a `stdout |` block, an
 * error message quoting one) is not vitest naming a red.
 */
const summaryLines = (log: string) => {
  let inside = false

  return plainLines(log).filter(line => {
    if (summaryStart.test(line)) inside = true
    else if (summaryEnd.test(line)) inside = false
    else return inside

    return false
  })
}

const ranFile = /^ +(?:✓|❯|×) +(?:\|?[a-z]+\|? +)?([^ ]+\.test\.[cm]?[jt]sx?)(?: .*)?$/u

/**
 * The ids vitest's summaries name, or every FAIL line of the log when they name fewer than their headers count: an error
 * text that prints ` Test Files ` closes a summary early, and a killed run cuts one off. Too many reds refuse a line a
 * person reads again; too few land a red.
 */
const failingIds = (log: string) => {
  const lines = plainLines(log)
  const counted = lines.reduce((total, line) => total + Number(summaryStart.exec(line)?.[1] ?? 0), 0)
  const named = summaryLines(log).filter(line => line.startsWith(' FAIL '))
  const source = named.length < counted ? lines : named

  return sortedUnique(source.flatMap(failingId))
}

export const LanderTestLog = {
  failingIds,
  ranFiles: (log: string) => sortedUnique(plainLines(log).flatMap(line => ranFile.exec(line)?.[1] ?? [])),
  complete: (log: string) => plainLines(log).some(line => /^ +Test Files /u.test(line)),
}
