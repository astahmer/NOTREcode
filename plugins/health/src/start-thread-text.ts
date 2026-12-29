import type { DoctorFinding } from '@notrecode/runtime-contracts/doctor'
import type { HealthEntry } from '@notrecode/runtime-contracts/health'
import { redactText } from '@notrecode/runtime-contracts/redaction'

/** The title a thread gets; `threads.create` takes at most 200 characters. */
const titleLimit = 200
/** The last error: its first lines, cut at this many characters. */
const errorLimit = 500
const errorLines = 3

/** The text with exactly one full stop at its end: a problem or a summary that already ends with one gets no second. */
const endedWithStop = (text: string): string => {
  const trimmed = text.trim()
  return trimmed.endsWith('.') ? trimmed : `${trimmed}.`
}

/** `2026-12-27 10:00 UTC`: an absolute time, so the text reads the same wherever it is read. */
const atText = (millis: number): string => `${new Date(millis).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/** The texts a thread is titled and started with: one namespace, so the module exports one name. */
export class StartThreadText {
  /**
   * The home folder, written out as a whole path, becomes `~` wherever it appears as a whole path segment. The home comes from the
   * environment (`HOME`) the caller reads, never from a constant; a home that is missing or `/` changes nothing.
   */
  static homeAsTilde(text: string, home: string | undefined): string {
    if (home === undefined || home.length < 2 || home === '/') return text
    const trimmed = home.endsWith('/') ? home.slice(0, -1) : home
    const escaped = trimmed.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return text.replaceAll(new RegExp(`${escaped}(?=$|[/\\s'"\`)\\]:,;])`, 'g'), '~')
  }

  /** The first lines of an error, cut at 500 characters: an error can be a page long. Cut what is already sanitized, never before. */
  static firstLines(error: string): string {
    const head = error.split('\n').slice(0, errorLines).join('\n').trim()
    return head.length > errorLimit ? `${head.slice(0, errorLimit - 3)}...` : head
  }

  /** A title for the thread a row or check starts: the one line that says what it is about. */
  static startedTitle(subject: string, home: string | undefined): string {
    const clean = StartThreadText.sanitize(subject, home).replaceAll(/\s+/g, ' ').trim()
    const title = clean.charAt(0).toUpperCase() + clean.slice(1)
    return title.length > titleLimit ? `${title.slice(0, titleLimit - 3)}...` : title
  }

  /**
   * The message a thread is started with, for a failing health row: what is wrong, since when, how often and last seen,
   * the last error's first lines, the names an agent needs to look the row up, and the one suggested step.
   */
  static rowThreadText(
    entry: Pick<HealthEntry, 'key' | 'source' | 'problem' | 'hint' | 'state' | 'count' | 'firstAt' | 'lastAt' | 'lastError'>,
    home: string | undefined,
  ): string {
    const problem = endedWithStop(entry.problem)
    const lines = [
      entry.state === 'unconfirmed'
        ? `This NOTREcode failure has not been seen since restart: ${problem} Please check whether it still occurs.`
        : entry.count === 1
          ? `A background job failed in NOTREcode: ${problem}`
          : `A background job keeps failing in NOTREcode: ${problem}`,
      `Source: ${entry.source}. Key: ${entry.key}.`,
      `It failed ${entry.count} ${entry.count === 1 ? 'time' : 'times'} since ${atText(entry.firstAt)}, last seen ${atText(entry.lastAt)}.`,
      // The error is sanitized before it is cut: a credential that crosses the cut would otherwise keep its head.
      ...(entry.lastError === null || entry.lastError.trim() === ''
        ? []
        : ['Last error:', StartThreadText.firstLines(StartThreadText.sanitize(entry.lastError, home))]),
      `Look it up with \`notre health list\` (source ${entry.source}).`,
      `Suggested next step: ${entry.hint}`,
    ]
    return StartThreadText.sanitize(lines.join('\n'), home)
  }

  /**
   * The message for a warning or failing doctor check. The doctor records no time and no count, so none is written: the text
   * says what the check found, its hint, and the command that reads it again.
   */
  static checkThreadText(finding: Pick<DoctorFinding, 'check' | 'status' | 'summary' | 'hint'>, home: string | undefined): string {
    const lines = [
      `The NOTREcode doctor reports ${finding.status === 'fail' ? 'a failed check' : 'a warning'}: ${endedWithStop(finding.summary)}`,
      `Check: ${finding.check}.`,
      `Look it up with \`notre doctor\` (check ${finding.check}).`,
      ...(finding.hint === null ? [] : [`Suggested next step: ${finding.hint}`]),
    ]
    return StartThreadText.sanitize(lines.join('\n'), home)
  }

  /** The text with the home folder as `~` and every credential shape redacted: what a thread is titled and written with. */
  private static sanitize(text: string, home: string | undefined): string {
    return redactText(StartThreadText.homeAsTilde(text, home)).text
  }
}
