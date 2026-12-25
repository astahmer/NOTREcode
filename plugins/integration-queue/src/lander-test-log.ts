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
 * text that prints ` Test Files ` closes a summary early, and a killed run cuts one off. An error text that prints a
 * FAIL line too keeps the count even while hiding a red past it, so more ` Test Files ` lines after the first summary
 * than headers fall back as well (7623e181). Too many reds refuse a line a person reads again; too few land a red.
 */
const failureLines = (log: string) => {
  const lines = plainLines(log)
  const counted = lines.reduce((total, line) => total + Number(summaryStart.exec(line)?.[1] ?? 0), 0)
  const headers = lines.filter(line => summaryStart.test(line)).length
  const firstSummary = lines.findIndex(line => summaryStart.test(line))
  const closes = firstSummary === -1 ? 0 : lines.slice(firstSummary).filter(line => summaryEnd.test(line)).length
  const named = summaryLines(log).filter(line => line.startsWith(' FAIL '))

  return named.length < counted || closes > headers ? lines : summaryLines(log)
}

const failingIds = (log: string) => sortedUnique(failureLines(log).flatMap(failingId))

/**
 * What each failing test said: the lines under its FAIL line up to the stack, the diff included, because the first line
 * can read `expected [ Array(1) ]` and leave the value to the diff. Tests that failed alike share one block, their FAIL
 * lines above it. A test whose log holds no message is missing here.
 */
const failureTexts = (log: string): ReadonlyMap<string, string> => {
  const texts = new Map<string, string>()
  let ids: ReadonlyArray<string> = []
  let block: Array<string> = []
  const close = () => {
    const text = block.join('\n').trim()
    if (text !== '') for (const id of ids) if (!texts.has(id)) texts.set(id, text)
    ids = []
    block = []
  }
  for (const line of failureLines(log)) {
    const named = failingId(line)
    if (named.length > 0) {
      if (block.some(text => text.trim() !== '')) close()
      ids = [...ids, ...named]
    } else if (/^ ❯ |^⎯/u.test(line)) close()
    else if (ids.length > 0) block.push(line)
  }
  close()

  return texts
}

/** A file's line in vitest's per-file report: its state symbol (`❯` a red suite, `×` a red task), project badge, path. */
const fileLine = /^ (✓|❯|×|↓) +(?:\|?[a-z]+\|? +)?([^ ]+\.test\.[cm]?[jt]sx?)(?: |$)/u
/** A suite or test under it, two spaces deeper per level: a suite ends in `(n)`, a test in its time. */
const taskLine = /^((?:  )+) (✓|❯|×|↓) (.+?)(?: \([0-9]+\)| [0-9.]+m?s)?$/u

const lineTime = / ([0-9]+(?:\.[0-9]+)?)(m?s)$/u

const milliseconds = (line: string) => {
  const [, amount, unit] = lineTime.exec(line) ?? []

  return amount === undefined ? undefined : Math.round(Number(amount) * (unit === 's' ? 1000 : 1))
}

interface ReportedTest {
  readonly id: string
  readonly red: boolean
  readonly ms: number | undefined
}

/** The per-file report vitest prints as each file ends: each file with the suites and tests listed under it. */
const reportedFiles = (log: string) => {
  const files: Array<ReportedTest & { readonly green: boolean; readonly tests: Array<ReportedTest> }> = []
  let open = false
  let suites: Array<string> = []
  for (const line of plainLines(log)) {
    const header = fileLine.exec(line)
    const file = files.at(-1)
    const task = header === null && open && file !== undefined ? taskLine.exec(line) : null
    if (task !== null && file !== undefined) {
      suites = [...suites.slice(0, (task[1] ?? '').length / 2 - 1), task[3] ?? '']
      file.tests.push({ id: [file.id, ...suites].join(' > '), red: task[2] === '×', ms: milliseconds(line) })
      continue
    }
    open = header !== null
    suites = []
    if (header !== null)
      files.push({ id: header[2] ?? '', red: header[1] === '❯' || header[1] === '×', green: header[1] === '✓', ms: milliseconds(line), tests: [] })
  }

  return files
}

/**
 * The reds of the files a run finished, from the per-file report: a run the deadline killed never prints its summary, but
 * the files it finished before the cut already said which of their tests failed (bd84b1eb, 2026-12-22: 2871 lost 6 such
 * reds and landed). A red file whose report names no failed test (a hook or an import that threw) is its own id. Finished
 * summaries (a shard's chunk that ended) count too.
 */
const finishedRedIds = (log: string) =>
  sortedUnique([
    ...reportedFiles(log)
      .filter(file => file.red)
      .flatMap(file => {
        const red = file.tests.filter(test => test.red).map(test => test.id)

        return red.length === 0 ? [file.id] : red
      }),
    ...failingIds(log),
  ])

/** How long each file took, and each test the report lists: vitest lists a green file's slow tests only. */
const testTimes = (log: string) =>
  reportedFiles(log)
    .flatMap(file => [file, ...file.tests])
    .flatMap(({ id, ms }) => (ms === undefined ? [] : [{ id, ms }]))

/** Each file's own line in the order printed: a file run twice has two, and the last one is its answer. */
const fileTimes = (log: string) => reportedFiles(log).map(({ id, green, ms }) => ({ id, green, ms }))

/** The failure summary a deadline-cut run never printed, for the reds its finished files named; nothing for none. */
const cutSummary = (ids: ReadonlyArray<string>) =>
  ids.length === 0
    ? ''
    : [
        `⎯⎯⎯⎯⎯⎯⎯ Failed Tests ${ids.length} ⎯⎯⎯⎯⎯⎯⎯`,
        '',
        ...ids.map(id => ` FAIL  ${id}`),
        '',
        ' Test Files  cut by the gate deadline: the reds of the files that finished',
        '',
      ].join('\n')

export const LanderTestLog = {
  failingIds,
  failureTexts,
  finishedRedIds,
  testTimes,
  fileTimes,
  cutSummary,
  /** Every file whose line the report shows, a wholly skipped one too: what a run that was cut did finish. */
  endedFiles: (log: string) => sortedUnique(reportedFiles(log).map(file => file.id)),
  ranFiles: (log: string) => sortedUnique(plainLines(log).flatMap(line => ranFile.exec(line)?.[1] ?? [])),
  complete: (log: string) => plainLines(log).some(line => /^ +Test Files /u.test(line)),
}
