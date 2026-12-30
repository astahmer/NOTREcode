import { ContentHash } from '@notrecode/kernel/hash'
import { treeRule } from '../rule.ts'

/**
 * The repository is public: nothing shipped may name the maintainer's accounts, machines or home directory. This
 * guard reads what a build ships and what a person copies — each workspace's `src` and `ui`, the skills under
 * `packs/notrecode-skills/skills` and the shipped NOTREcodex and NOTREclaude packs — and refuses the identifiers that only ever meant one person's setup. Test fixtures, artifacts,
 * plans and research notes are out of its reach on purpose: they are evidence of a run, not a default anyone inherits.
 *
 * Add an identifier here only when it is a personal account or machine. The project's own repository identity
 * (`astahmer/notrecode`, `github.com/astahmer/...`) is not one: it is where this repository lives.
 */

/** The owner's accounts, machines and home path: a personal setup, never a shipped default. */
const names: ReadonlyArray<{ readonly what: string; readonly pattern: RegExp }> = [
  { what: 'a Codex account of the maintainer', pattern: /\bcodex-(alex2|emialex)\b/u },
  { what: 'an OpenCode Go account of the maintainer', pattern: /\bopencode-go[-_](alex|mathias)\b/u },
  { what: 'the maintainer’s Linux CI host', pattern: /cachyos/iu },
  { what: 'the maintainer’s Mac', pattern: /m1-perso/iu },
  { what: 'the maintainer’s WSL box', pattern: /emi-wsl/iu },
  { what: 'the maintainer’s home directory', pattern: /\/Users\/astahmer\b/u },
  { what: 'the maintainer’s own checkout path', pattern: /\/Users\/alex\b/u },
  { what: 'the maintainer’s Linux checkout path', pattern: /\/home\/emi\b/u },
  { what: 'the maintainer’s ssh login', pattern: /\bastahmer@\w/u },
]

/**
 * Words that name a person or a machine of the maintainer's on their own (a surname, a first name, an account holder, a
 * box): kept as `ContentHash.short` of the lowercase word, so this file does not publish what it keeps out. A word is a run
 * of letters and digits; the check is case-insensitive.
 */
const personalWords: ReadonlySet<string> = new Set(['bb73435d', '4f60511b', 'e5a4f945', '3635fc0e', '878ad1ba'])

const words = /[\p{L}\p{N}]+/gu

const namesAPerson = (text: string) => (text.match(words) ?? []).some(word => personalWords.has(ContentHash.short(word.toLowerCase())))

const scannedExtensions = /\.(?:ts|tsx|js|jsx|json|sh|md)$/u

/** `src` is what a build runs, `ui` the browser half a web plugin ships, and the packs are what every installation gets. */
const shipped = /^(?:(?:apps|packages|plugins)\/[^/]+\/(?:src|ui)|packs\/notrecode-skills\/skills|packs\/notrecodex|packs\/notreclaude)\//u

/** Tests, recorded evidence and notes below a shipped directory. */
const evidence = /\/(?:test|tests|artifacts|fixtures|bench|plans|verification|docs)\//u

/** Every shipped line that names the maintainer's own setup. */
export const ownerNames = treeRule({
  id: 'owner-names',
  reads: path => shipped.test(path) && scannedExtensions.test(path) && !evidence.test(path),
  scan: file => {
    const patterned = names.some(({ pattern }) => pattern.test(file.text))
    if (!patterned && !namesAPerson(file.text)) return undefined
    return file.text.split('\n').flatMap((line, index) => {
      const found = names.filter(({ pattern }) => pattern.test(line)).map(({ what }) => what)
      if (namesAPerson(line)) found.push('a person or machine of the maintainer’s')
      return found.map(what => `${file.path}:${index + 1} names ${what}: ${line.trim()}`)
    })
  },
})
