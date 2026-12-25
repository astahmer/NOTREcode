import { JournalError, RunSuspended, StaleEpoch } from './contracts.ts'

/** What a run body can fail with besides its own errors: the engine's control flow and journal failures. */
export type RunControl = RunSuspended | JournalError | StaleEpoch

export const isRunControl = (error: unknown): error is RunControl =>
  error instanceof RunSuspended || error instanceof JournalError || error instanceof StaleEpoch

/** Kernel refusals (`OperationDenied`, `ApprovalRequired`) carry their text in `reason`, not `message`. */
const detailOf = (error: Error): string => (error.message !== '' ? error.message : 'reason' in error && typeof error.reason === 'string' ? error.reason : '')

/** A tagged error's recovery path (`hint`), when it has one: the run's reason is all a failed run keeps, so it must carry it. */
const hintOf = (error: Error): string | undefined => {
  const hint: unknown = 'hint' in error ? error.hint : undefined
  return typeof hint === 'string' && hint !== '' ? hint : undefined
}

/**
 * A failed run's reason is one line, `<ErrorName>: <detail> — <hint>` (`describe` below): what `runs.get`, `notre runs show`
 * and the CLI's failed-turn line print. A page reads it back in parts, so the person sees what went wrong in words, the
 * way out under it, and the error's name and any command to run by hand only when they ask.
 */
interface ParsedRunReason {
  /** The error's name (`ExternalAgentFailure`), or `''` when the reason names none. */
  readonly name: string
  /** What went wrong, without the name and without the commands to run by hand. */
  readonly detail: string
  /** The way out the error named, or `''`. */
  readonly hint: string
  /** The commands an error said to run by hand (`run it by hand: <command>`), in order. */
  readonly byHand: ReadonlyArray<string>
}

const hintSeparator = ' — '
const namePattern = /^([A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+|[A-Z][a-z]*Error): /u
const byHandPattern = /;?\s*run it by hand: ([^)]*)/gu

const format = (input: { readonly name: string; readonly detail: string; readonly hint: string | undefined }): string => {
  const detail = `${input.name}: ${input.detail}`
  return input.hint === undefined || detail.includes(input.hint) ? detail : `${detail}${hintSeparator}${input.hint}`
}

const parse = (reason: string): ParsedRunReason => {
  const named = namePattern.exec(reason)
  const rest = named === null ? reason : reason.slice(named[0].length)
  const split = rest.lastIndexOf(hintSeparator)
  const body = split === -1 ? rest : rest.slice(0, split)
  const byHand = [...body.matchAll(byHandPattern)].map(match => (match[1] ?? '').trim()).filter(command => command !== '')
  return {
    name: named?.[1] ?? '',
    detail: body.replaceAll(byHandPattern, '').trim(),
    hint: split === -1 ? '' : rest.slice(split + hintSeparator.length).trim(),
    byHand,
  }
}

/**
 * The words a provider, a CLI or our own routing use for a plan or a rate limit. Deliberately not `limit` alone: a
 * context window ("model context limit 1048576 tokens exceeded") and a step that stalled are failures no wait fixes.
 */
const limitWords =
  /usage limit|rate[ _-]?limit|limit reached|hit your (?:[\w-]+ )?limit|spend limit|\bplan spent\b|\bis spent\b|quota|out of credits|insufficient_quota|\b429\b/iu

/** Whether a failure's words name a spent plan or a rate limit: another account, or time, gets past it. */
const namesLimit = (text: string): boolean => limitWords.test(text)

/** Writing a failed run's reason, reading it back in parts, and telling a limit from any other failure. */
export const RunReason = { format, parse, namesLimit }

/**
 * A run's failure reason, kept to one human line: `ModelError: <message>`, plus the error's hint (where to fix it) so
 * `runs.get`, `notre runs show` and the CLI's failed-turn error line all name a recovery (golden rule 4).
 */
export const describe = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  return RunReason.format({ name: error.name, detail: detailOf(error), hint: hintOf(error) })
}
