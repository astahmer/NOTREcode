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

const ranFile = /^ +(?:✓|❯|×) +(?:\|?[a-z]+\|? +)?([^ ]+\.test\.[cm]?[jt]sx?)(?: .*)?$/u

export const LanderTestLog = {
  failingIds: (log: string) => sortedUnique(plainLines(log).flatMap(failingId)),
  ranFiles: (log: string) => sortedUnique(plainLines(log).flatMap(line => ranFile.exec(line)?.[1] ?? [])),
  complete: (log: string) => plainLines(log).some(line => /^ +Test Files /u.test(line)),
}
