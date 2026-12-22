import { assert, describe, it } from '@effect/vitest'
import { parserFor } from '../src/contributed-parser.ts'
import { withFlagValues } from '../src/flag-values.ts'

/**
 * `--flag value` where the value starts with a dash: effect/cli reads any word starting with a dash as flags, so a
 * one-time code, a token or a title pasted that way never reached its flag (a pairing code starting with `-h` set the help
 * flag and the command printed its help and exited 0, main's check of 7624e1e9488d).
 *
 * The command's own declared syntax says which of its flags take a value, so those take the next word whole — and only
 * when that word is no flag. A word the command declares (`--dry-run`, its `--no-` form, an alias like `-y`) or one every
 * command declares (`--json`, `--help`) stays a flag, so `notre x --title --dry-run` is still the usage error it was. What
 * the person typed as a prompt (`-- …`), stdin (`-`) or asked for (`--help`) stays exactly as typed.
 */

/** A command's declared syntax as a plugin ships it: the flags that take a value, the booleans, and the short aliases. */
const syntax = (values: ReadonlyArray<string>, booleans: ReadonlyArray<string> = [], aliases: Readonly<Record<string, ReadonlyArray<string>>> = {}) => {
  const properties: Record<string, { type: string }> = {}
  for (const name of values) properties[name] = { type: 'string' }
  for (const name of booleans) properties[name] = { type: 'boolean' }
  return parserFor({
    args: { not: { type: 'null' }, $defs: {} },
    flags: { type: 'object', properties, additionalProperties: true, $defs: {} },
    flagAliases: aliases,
  })
}

/** `servers add`: `--title`/`--code`/`--limit` take a value, `--dry-run` and `--yes`/`-y` are booleans. */
const parsers = new Map([['servers add', syntax(['title', 'code', 'limit'], ['dry-run', 'yes'], { yes: ['y'] })]])

const joined = (args: ReadonlyArray<string>, words: ReadonlyArray<string> = ['servers', 'add', 'vps', 'http://box:7340']) =>
  withFlagValues({ args, words, parsers })

describe('a flag value that starts with a dash', () => {
  it('takes the next word whole onto the flag that declares a value, when no command declares that word a flag', () => {
    assert.deepStrictEqual(joined(['servers', 'add', 'vps', 'http://box:7340', '--code', '-hAbC0123456789abcdef']), [
      'servers',
      'add',
      'vps',
      'http://box:7340',
      '--code=-hAbC0123456789abcdef',
    ])
    // The shape the pairing code took on main: a dash word that is no declared flag is a value.
    assert.deepStrictEqual(joined(['--code', '-hxyz0123456789']), ['--code=-hxyz0123456789'])
    // A value the lexer already reads as one word is left alone, and so is a word that is no flag at all.
    assert.deepStrictEqual(joined(['--code', 'plain-code', '--code=-already']), ['--code', 'plain-code', '--code=-already'])
  })

  it('never takes a flag this command declares as a value: a long flag, its --no- form, or an alias', () => {
    // The regression: `notre x --title --dry-run` ran for real with `--dry-run` as the title.
    assert.deepStrictEqual(joined(['--title', '--dry-run']), ['--title', '--dry-run'])
    assert.deepStrictEqual(joined(['--title', '--no-dry-run']), ['--title', '--no-dry-run'])
    assert.deepStrictEqual(joined(['--title', '-y']), ['--title', '-y'], 'a declared alias is a flag')
    assert.deepStrictEqual(joined(['--title', '--limit']), ['--title', '--limit'], 'another value flag is a flag too')
  })

  it('never takes a flag the CLI declares for every command as a value', () => {
    assert.deepStrictEqual(joined(['--title', '--json']), ['--title', '--json'])
    assert.deepStrictEqual(joined(['--title', '-q']), ['--title', '-q'])
    assert.deepStrictEqual(joined(['--title', '--no-color']), ['--title', '--no-color'])
    assert.deepStrictEqual(joined(['--title', '--verbose']), ['--title', '--verbose'])
  })

  it('leaves an exact --help or -h for the help flag, so a value flag in front of it still prints the help', () => {
    assert.deepStrictEqual(joined(['--limit', '--help']), ['--limit', '--help'])
    assert.deepStrictEqual(joined(['--limit', '-h']), ['--limit', '-h'])
  })

  it('leaves stdin and the prompt delimiter as typed, and stops joining after the delimiter', () => {
    assert.deepStrictEqual(joined(['--limit', '-']), ['--limit', '-'])
    assert.deepStrictEqual(joined(['chat', '--', '--code', '-abc']), ['chat', '--', '--code', '-abc'])
    assert.deepStrictEqual(joined(['--code', '-abc', '--', '--code', '-def']), ['--code=-abc', '--', '--code', '-def'])
  })

  it('joins nothing for a command whose syntax this installation does not declare', () => {
    assert.deepStrictEqual(withFlagValues({ args: ['serve', '--port', '-1'], words: ['serve'], parsers }), ['serve', '--port', '-1'])
  })
})
