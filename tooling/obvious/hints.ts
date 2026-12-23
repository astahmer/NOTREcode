import { Schema } from 'effect'
import { Visitor } from 'oxc-parser'
import { parseOnce } from '../tree-rules/parse.ts'

/**
 * Golden rule 11: a hint names the command that fixes the situation, never a file to hand-edit. This scanner reads the
 * string and template literals of the plugin, package and CLI sources (comments are skipped: nobody sees them) and finds
 * the two shapes that send a person to open a JSON file:
 *
 * 1. `… in config.json`, `… into ~/.notrecode/config.json`, `… under the installation config.json`.
 * 2. a JSON object example inside prose: `"federation": {`, `{ "token": "secret:ALIAS", "participant": {`.
 *
 * It is pure and takes the sources it reads, so the test that runs it boots no runtime.
 */

interface SourceText {
  /** Repository-relative path, as the allowlist and the failure message spell it. */
  readonly path: string
  readonly text: string
}

interface HintViolation {
  readonly path: string
  readonly line: number
  readonly rule: 'config-file-edit' | 'json-edit'
  /** The string literal, trimmed: the allowlist matches on it and the failure prints it. */
  readonly text: string
}

/** `… in config.json`, `… into ~/.notrecode/config.json`, `… under the installation config.json`. */
const configFileEdit = /\b(?:in|into|to|under|inside)\s+(?:the\s+)?(?:installation'?s?\s+)?(?:~\/\.notrecode\/|\.notrecode\/)?config\.json\b/

/** A JSON object example inside prose: `"federation": {`, `{ "token": "secret:ALIAS", "participant": {`. */
const jsonEdit = /["'][A-Za-z_$][\w$.-]*["']\s*:\s*\{/

const ruleOf = (text: string): HintViolation['rule'] | undefined =>
  configFileEdit.test(text) ? 'config-file-edit' : jsonEdit.test(text) ? 'json-edit' : undefined

const lineStarts = (text: string): ReadonlyArray<number> => {
  const starts = [0]
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1)
  return starts
}

const lineAt = (starts: ReadonlyArray<number>, offset: number): number => {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if ((starts[middle] ?? 0) <= offset) low = middle
    else high = middle - 1
  }
  return low + 1
}

/**
 * Only a source that mentions `config.json` or a quoted key followed by `{` can hold a hit: the prefilter keeps the scan
 * at a few dozen parses instead of every file in the repository.
 */
const mayAskForHandEdit = (text: string): boolean => text.includes('config.json') || /["'][A-Za-z_$][\w$.-]*["']\s*:\s*\{/.test(text)

/** Every string and template literal of one file that asks for a hand edit. */
const handEditHints = (file: SourceText): ReadonlyArray<HintViolation> => {
  if (!mayAskForHandEdit(file.text)) return []
  const violations: Array<HintViolation> = []
  const starts = lineStarts(file.text)
  const record = (offset: number, value: string) => {
    const rule = ruleOf(value)
    if (rule !== undefined) violations.push({ path: file.path, line: lineAt(starts, offset), rule, text: value.trim() })
  }
  const parsed = parseOnce(file.path, file.text)
  new Visitor({
    Literal(node) {
      if (typeof node.value === 'string') record(node.start, node.value)
    },
    TemplateLiteral(node) {
      for (const quasi of node.quasis) record(quasi.start, quasi.value.cooked ?? quasi.value.raw)
    },
  }).visit(parsed.program)
  return violations
}

/** A reviewed string kept on purpose: a JSON example that is caller input or a file format, never configuration. */
const AllowedHint = Schema.Struct({
  path: Schema.String,
  /** A substring of the flagged literal, so an edited hint stops matching and the entry goes stale. */
  match: Schema.String,
  reason: Schema.String,
})
type AllowedHint = typeof AllowedHint.Type
export const AllowedHints = Schema.Array(AllowedHint)

interface HintReport {
  /** Hits no allowlist entry covers. */
  readonly violations: ReadonlyArray<HintViolation>
  /** Entries that no longer match: a fixed hint must drop its entry, so the allowlist cannot rot. */
  readonly stale: ReadonlyArray<AllowedHint>
}

const allows = (violation: HintViolation, allow: ReadonlyArray<AllowedHint>): boolean =>
  allow.some(entry => entry.path === violation.path && violation.text.includes(entry.match))

/** The violations left once the allowlist is applied, plus the entries that no longer match anything. */
const judgeHints = (violations: ReadonlyArray<HintViolation>, allow: ReadonlyArray<AllowedHint>): HintReport => ({
  violations: violations.filter(violation => !allows(violation, allow)),
  stale: allow.filter(entry => !violations.some(violation => violation.path === entry.path && violation.text.includes(entry.match))),
})

const reviewHints = (files: ReadonlyArray<SourceText>, allow: ReadonlyArray<AllowedHint>): HintReport => judgeHints(files.flatMap(handEditHints), allow)

/** The scan's surface, grouped so a check, an entry point and its test share one import. */
export class HandEdits {
  static readonly of = handEditHints
  static readonly review = reviewHints
  static readonly judge = judgeHints
}
