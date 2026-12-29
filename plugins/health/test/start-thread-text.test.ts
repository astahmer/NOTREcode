import { assert, describe, it } from '@effect/vitest'
import { StartThreadText } from '../src/start-thread-text.ts'

const { checkThreadText, firstLines, homeAsTilde, rowThreadText, startedTitle } = StartThreadText

/**
 * The text a started thread gets is written for a person to check and send: it names the failure and its source, says
 * since when and how often for a row, and never shows a credential or the home folder. A doctor finding records no time
 * and no count, so its text must not invent either.
 */

const home = '/Users/someone'
const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'

const row = {
  state: 'failing' as const,
  key: 'usage.record|a model call was not recorded',
  source: 'usage.record',
  problem: 'a model call was not recorded',
  hint: 'Check the database file at /Users/someone/.notrecode/db with `notre doctor`.',
  count: 3,
  firstAt: Date.UTC(2026, 11, 26, 9, 0),
  lastAt: Date.UTC(2026, 11, 27, 10, 30),
  lastError: `Could not write /Users/someone/.notrecode/db.sqlite\nAPI_KEY=${secret}\nthird line\nfourth line is not kept`,
}

describe('start thread text', () => {
  it('does not claim an older failure is still happening', () => {
    const text = rowThreadText({ ...row, state: 'unconfirmed' }, home)
    assert.include(text, 'not been seen since restart')
    assert.notInclude(text, 'keeps failing')
  })

  it('a row text names the source and key, says since when and how often, and keeps the last error to its first lines', () => {
    const text = rowThreadText(row, home)
    assert.include(text, 'Source: usage.record. Key: usage.record|a model call was not recorded.')
    assert.include(text, 'failed 3 times since 2026-12-26 09:00 UTC, last seen 2026-12-27 10:30 UTC')
    assert.include(text, 'notre health list')
    assert.include(text, 'Suggested next step: Check the database file at ~/.notrecode/db with `notre doctor`.')
    assert.notInclude(text, 'fourth line is not kept')
  })

  it('a text has no credential and no home folder path, whatever the row says', () => {
    const text = rowThreadText(row, home)
    assert.notInclude(text, secret)
    assert.notInclude(text, '/Users/someone')
  })

  it('a doctor text names the check and its command, and invents no date and no count', () => {
    const text = checkThreadText(
      { check: 'installation.tokens', status: 'warn', summary: 'a token expires soon', hint: 'Renew it with `notre accounts renew`.' },
      home,
    )
    assert.include(text, 'Check: installation.tokens.')
    assert.include(text, 'Look it up with `notre doctor` (check installation.tokens).')
    assert.notMatch(text, /\d{4}-\d{2}-\d{2}/)
    assert.notMatch(text, /\b\d+ times?\b/)
    assert.notMatch(text, /since|last seen/)
  })

  it('the home folder is shortened only as a whole path segment, and never when the home is missing', () => {
    assert.strictEqual(homeAsTilde('/Users/someone/x and /Users/someone2/y', home), '~/x and /Users/someone2/y')
    assert.strictEqual(homeAsTilde('/Users/someone/x', undefined), '/Users/someone/x')
    assert.strictEqual(homeAsTilde('/x', '/'), '/x')
  })

  it('a title is the subject with the same rules, one line, at most 200 characters', () => {
    assert.strictEqual(startedTitle(row.problem, home), 'A model call was not recorded')
    const title = startedTitle(`${'a'.repeat(300)}\n/Users/someone/x`, home)
    assert.isAtMost(title.length, 200)
    assert.notInclude(title, '\n')
    assert.notInclude(title, '/Users/someone')
  })

  it('the first lines of an error are cut to three lines and 500 characters', () => {
    assert.isAtMost(firstLines('x'.repeat(900)).length, 500)
    assert.strictEqual(firstLines('a\nb\nc\nd'), 'a\nb\nc')
  })

  it('a credential that crosses the 500-character cut of the last error is redacted whole, never left half', () => {
    // The key starts before the cut and ends after it: cut first, the shape the redaction needs is gone and its head stays.
    const text = rowThreadText({ ...row, lastError: `${'x'.repeat(490)} ${secret}` }, home)
    assert.notInclude(text, 'sk-ant')
    assert.notInclude(text, secret.slice(7))
  })

  it('a row that failed once says so in the singular, and the text never ends a sentence twice', () => {
    const once = rowThreadText({ ...row, count: 1 }, home)
    assert.include(once, 'A background job failed in NOTREcode: a model call was not recorded.')
    const dotted = rowThreadText({ ...row, problem: 'the export failed.' }, home)
    assert.include(dotted, 'A background job keeps failing in NOTREcode: the export failed.')
    assert.notInclude(dotted, '..')
  })

  it('a doctor text says whether the check warned or failed, and ends its summary with one full stop', () => {
    const warned = checkThreadText({ check: 'health', status: 'warn', summary: 'a failure is recorded.', hint: null }, home)
    assert.include(warned, 'The NOTREcode doctor reports a warning: a failure is recorded.')
    assert.notInclude(warned, '..')
    const failed = checkThreadText({ check: 'installation.database', status: 'fail', summary: 'the database is missing', hint: null }, home)
    assert.include(failed, 'The NOTREcode doctor reports a failed check: the database is missing.')
  })
})
