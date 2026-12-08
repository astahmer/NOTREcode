import { Effect, FileSystem, Option, Path, Result, Schema } from 'effect'
import { frontMatterOf } from '../../plugins/workstream/src/markdown.ts'
import { makeIgnoreCheck } from './gitignore.ts'

/**
 * Mechanical checks on the files every agent reads first: AGENTS.md, PRINCIPLES.md, each plan under `plans/`, each file
 * under `.agents/skills/` and the docs under `docs/`. The skills index must match `.agents/skills/`, a `SKILL.md` must
 * decode against its front matter schema and match its directory, and every relative link (path and `#anchor`) must
 * still resolve after a plan is renamed or retired by `complete-plan`, a skill is adopted without some of its files, or
 * a research note outlives the plan it cites. The same walk also checks a backticked repo path or `node --run <script>`
 * mention: a path whose directory still exists but whose file does not (ratchet's W103) was renamed or deleted, and a
 * script `package.json` does not define cannot run. A path from another checkout names its project in the same span
 * (`t3code docs/x.md`), so it is prose rather than this repository's path. Only a `docs/research/` note dated before the
 * baseline's `since` may
 * be baselined: it records what was true the day it was written. Every other missing mention is real staleness, fixed by
 * pointing it at the current path or deleting it. Adapted from the dshfiles AGENTS.md "Skills" section (same author,
 * MIT); the lessons checks are new; the `SKILL.md` front matter schema, the name/directory rule and the stale path rule
 * adapt [itsthecsguy/ratchet](https://github.com/itsthecsguy/ratchet) (MIT) E006, W109 and W103, no hook layer and no
 * dependency.
 */

/** A relative link in Markdown prose. `path` is `''` for an in-page `#anchor` link. */
export interface RelativeLink {
  readonly path: string
  readonly anchor: string | undefined
}

interface DeadLink {
  /** Repository-relative, `/`-separated. */
  readonly file: string
  /** The target as written, `#anchor` included. */
  readonly target: string
  /** `ignored-file`: the target exists here but is gitignored, so it is machine-local and absent in a clean checkout. */
  readonly reason: 'missing-file' | 'missing-anchor' | 'ignored-file'
}

/** A backticked repo path or `node --run <script>` mention in prose, and the line it sits on. */
interface Mention {
  /** `path`: a repository file the text names. `script`: a `package.json` script `node --run` invokes. */
  readonly kind: 'path' | 'script'
  /** The span as written, without the backticks. */
  readonly mention: string
  /** The repository path or script name the mention names, `:line` and `#anchor` stripped. */
  readonly target: string
  /** 1-based line of the file the mention sits on. */
  readonly line: number
}

/** One stale mention the walk found: the file, the span and why it is stale. */
interface StaleMention extends Mention {
  readonly file: string
  readonly reason: 'missing-path' | 'missing-script' | 'invalid-baseline'
}

/**
 * One numbered `VISION.md` entry marked `○` or `◐` that names no `missing:` clause. AGENTS.md plans rule 2 asks such a
 * line to say what is still missing, so a reader knows the next step instead of only that the feature is partial.
 */
export interface VisionProblem {
  readonly line: number
  readonly entry: string
  readonly status: '○' | '◐'
}

/**
 * What a stale mention must satisfy to be accepted as history: it sits in a `docs/research/` note whose date is before
 * `since`. A note records what was true the day it was written, so a path it cited may be gone today; the check reports
 * the span outside such a note, and a baseline entry for anything else is refused (`invalid-baseline`).
 */
interface MentionBaseline {
  readonly since: string
  readonly stalePaths: ReadonlyArray<{ readonly file: string; readonly mention: string }>
}

/**
 * One entry of a `## Lessons` section, one line:
 * `- **Rule.** Why: … (at least three words) [YYYY-MM-DD | thread <name> | enforced-by: <check id>]`.
 */
interface LessonEntry {
  readonly rule: string
  readonly why: string
  readonly date: string
  /** `thread <name>`, `signal <key>` or `commit <id>`: the run or the record that taught the rule. */
  readonly source: string
  readonly enforcedBy: string | undefined
  readonly line: number
}

/** Why one lesson line was refused. Every kind is mechanical: a person reading the entry can fix it. */
type LessonProblemKind = 'unparsed-entry' | 'missing-why' | 'missing-date' | 'missing-source' | 'unknown-check' | 'empty-section'

interface LessonProblem {
  readonly line: number | undefined
  readonly problem: LessonProblemKind
  readonly message: string
}

/** The lessons section of one Markdown file. Duplicates, the budget and ownership need the whole walk, not one file. */
interface LessonSection {
  /** 1-based line of the `## Lessons` heading, `0` for a whole-file `LESSONS.md`, `undefined` when the file has none. */
  readonly heading: number | undefined
  readonly entries: ReadonlyArray<LessonEntry>
  readonly problems: ReadonlyArray<LessonProblem>
}

/**
 * The front matter a `SKILL.md` may carry (ratchet E006): `name` and `description` are required, and `license`,
 * `disable-model-invocation` and `metadata` are the only extras the repository writes. A key outside these five is a
 * typo no harness reads, so it is refused instead of ignored. `metadata:` carries an indented block, which
 * `frontMatterOf` leaves as an empty scalar: the block belongs to the skill author, not to this lint.
 */
const skillFrontMatter = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty({ message: 'a SKILL.md names the skill it describes' })),
  description: Schema.String.check(
    Schema.isNonEmpty({ message: 'a SKILL.md says when to load it, in `description`' }),
    Schema.isMaxLength(1024, { message: 'a SKILL.md description fits 1024 characters, so a harness lists it in full' }),
  ),
  'disable-model-invocation': Schema.optionalKey(Schema.String),
  license: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(Schema.String),
})

const decodeSkillDescription = Schema.decodeUnknownResult(skillFrontMatter.fields.description)

/** Why one `SKILL.md` front matter was refused: every kind is mechanical, so its author can fix it. */
type SkillProblemKind = 'front-matter-missing' | 'unknown-key' | 'name-mismatch' | 'description-missing' | 'description-too-long'

interface SkillProblem {
  readonly problem: SkillProblemKind
  readonly message: string
}

/** A check an `enforced-by:` field may name, and what it proves. */
interface LessonCheck {
  readonly command: string
  readonly detail: string
}

/**
 * Every check an `enforced-by:` may name: the id, the command that runs it and what it proves. An id this table does not
 * hold is a lint error, and `tooling/agents-md/test/lessons.test.ts` proves each command's script and files exist, so the
 * table cannot drift from the repository it describes.
 */
export const lessonChecks = {
  'agents-md:skills-index': {
    command: 'node --run test:unit -- tooling/agents-md/test/agents-md.test.ts',
    detail: 'the AGENTS.md §Skills index lists exactly the skills in .agents/skills/',
  },
  'agents-md:links': {
    command: 'node --run test:unit -- tooling/agents-md/test/agents-md.test.ts',
    detail: 'every relative link in AGENTS.md, PRINCIPLES.md, apps/web/DESIGN.md, the skills, the live plans and docs/ resolves',
  },
  'agents-md:mentions': {
    command: 'node --run test:unit -- tooling/agents-md/test/agents-md.test.ts',
    detail:
      'every backticked repo path and `node --run` script in AGENTS.md, PRINCIPLES.md, apps/web/DESIGN.md, the skills, the live plans and docs/ exists, or is a dated research note in the baseline',
  },
  'agents-md:skills': {
    command: 'node --run test:unit -- tooling/agents-md/test/agents-md.test.ts',
    detail: 'every SKILL.md front matter decodes, names its own directory and says when to load it',
  },
  'agents-md:lessons': {
    command: 'node --run test:unit -- tooling/agents-md/test/lessons.test.ts',
    detail: 'a lesson keeps a why, a date, a source and a check id this lint resolves',
  },
  'plans:check': { command: 'node --run plans:check', detail: 'every live plan keeps its status tag and its links' },
  'fmt:check': { command: 'node --run fmt:check', detail: 'oxfmt formats every file in the repository' },
  lint: { command: 'node --run lint', detail: 'the oxlint ratchet plus cycles, unused code and boundaries' },
  typecheck: { command: 'node --run typecheck', detail: 'tsrs checks the packages a change can reach' },
  'docs:check': { command: 'node --run docs:check', detail: 'the generated reference pages, SDK operations and lockfile are current' },
} satisfies Record<string, LessonCheck>

/** A lessons section past this many entries is a lessons file: fold a repeat or delete one a check now enforces. */
const lessonBudget = 10

const lessonHeading = /^## Lessons\s*$/
const lessonBoundary = /^#{1,2}\s/
const lessonLine = /^- \*\*(.+?)\*\*\s+Why:\s*(.*)$/
const lessonMeta = /^(.*?)\s*\[([^\]\n]*)\]\s*$/
const lessonDate = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/
const lessonSource = /^(?:thread|signal|commit):?\s+\S/
const lessonEnforcedBy = /^enforced-by:\s*(\S+)$/
const lessonFormat =
  'A lesson is one line: `- **Rule.** Why: … (at least three words) [YYYY-MM-DD | thread <name> | enforced-by: <check id>]`. The metadata is a plain field, never an HTML comment.'

/**
 * Two entries state the same rule when their text matches once punctuation, emphasis and the metadata field are
 * stripped: a re-dated copy is an amendment, not a second lesson.
 */
const lessonKey = (rule: string) =>
  rule
    .toLowerCase()
    .replace(/[`*_]/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()

/** Every line outside a fenced code block, with its 1-based number: a fenced example is prose, never a heading or an entry. */
const unfenced = (lines: ReadonlyArray<string>) => {
  const kept: Array<{ readonly line: number; readonly text: string }> = []
  let fence: { readonly char: string; readonly length: number } | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const text = lines[index] ?? ''
    if (fence !== undefined) {
      const closing = fenceOnly.exec(text)?.[1]
      if (closing !== undefined && closing[0] === fence.char && closing.length >= fence.length) fence = undefined
      continue
    }
    const opening = fenceOpen.exec(text)?.[1]
    if (opening !== undefined) {
      fence = { char: opening[0] ?? '`', length: opening.length }
      continue
    }
    kept.push({ line: index + 1, text })
  }
  return kept
}

const fenceOpen = /^ {0,3}(`{3,}|~{3,})/
const fenceOnly = /^ {0,3}(`{3,}|~{3,})\s*$/

/** Every line of a file, with the lines inside a fenced block replaced by `''`: a fenced example is prose, not a heading. */
const fenceMasked = (text: string): ReadonlyArray<string> => {
  const lines = text.split('\n')
  const kept = [...lines]
  let fence: { readonly char: string; readonly length: number } | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (fence !== undefined) {
      kept[index] = ''
      const closing = fenceOnly.exec(line)?.[1]
      if (closing !== undefined && closing[0] === fence.char && closing.length >= fence.length) fence = undefined
      continue
    }
    const opening = fenceOpen.exec(line)?.[1]
    if (opening !== undefined) {
      kept[index] = ''
      fence = { char: opening[0] ?? '`', length: opening.length }
    }
  }
  return kept
}
const htmlComment = /<!--[\s\S]*?-->/g
const inlineCode = /`[^`\n]*`/g
// `[text](target "title")`, `[text](<target with spaces>)`, `![image](…)` (matched then skipped).
const markdownLink = /(!?)\[[^\]\n]*\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g
const scheme = /^[a-z][a-z0-9+.-]*:/i
const slugDropped = /[^\p{L}\p{N}\p{M} _-]/gu
/** A mention names a file, never a directory or a glob: a pattern whose match vanished is caught when it is written. */
const mentionExtensions = /\.(?:md|mdx|ts|tsx|js|mjs|cjs|json|jsonc|ya?ml|sh|css|scss|html|txt|lua|nix|sql|toml|rs|py|go|png|webp|svg)$/iu
/** `apps/web/src/x.ts`, `.agents/skills/a/SKILL.md`: slash-separated segments of path characters, no spaces or globs. */
const mentionTarget = /^[A-Za-z0-9_.@+-]+(?:\/[A-Za-z0-9_.@+-]+)+$/u
const mentionLineSuffix = /:\d+(?:-\d+)?$/u
const mentionAnchor = /#[^#\s]*$/u
const mentionPunctuation = /[.,;:]+$/u
/** `node --run <script>`, with or without forwarded arguments; `pnpm run` and shell commands are not script mentions. */
const scriptMention = /^node --run ([a-z0-9][\w:.-]*)(?:\s.*)?$/u
/** A numbered VISION entry: `9. ◐ …` or the indented `11a. ◐ …` a new line appended mid-section takes. */
const visionEntry = /^\s*(\d+[a-z]?)\.\s+([○◐])\s+(.*)$/u
/** What a `○`/`◐` entry needs: the clause itself, then at least one word of missing work. */
const visionMissingClause = /(?:^|\s)missing:\s*\S/u

/** Markdown prose: fenced code blocks, HTML comments and inline code spans removed, so a documented example is not a link. */
const prose = (text: string): string => {
  const kept: Array<string> = []
  let fence: { readonly char: string; readonly length: number } | undefined
  for (const line of text.split('\n')) {
    if (fence !== undefined) {
      const closing = fenceOnly.exec(line)?.[1]
      if (closing !== undefined && closing[0] === fence.char && closing.length >= fence.length) fence = undefined
      continue
    }
    const opening = fenceOpen.exec(line)?.[1]
    if (opening !== undefined) {
      fence = { char: opening[0] ?? '`', length: opening.length }
      continue
    }
    kept.push(line)
  }
  return kept.join('\n').replace(htmlComment, '').replace(inlineCode, '')
}

const decode = (value: string): string => {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** GitHub's heading slug: formatting characters dropped, spaces become `-` (not collapsed), duplicates get `-1`, `-2`… */
export class AgentsMd {
  /**
   * Skill names listed under `## Skills`: the backticked names that open each list item (`1. \`a\`, \`b\` — …`). Prose
   * paragraphs in the section (shared skills from `~/.agents/skills`) are not part of the index.
   */
  static skillIndex(text: string): ReadonlyArray<string> {
    const section = /^## Skills\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1] ?? ''
    const names: Array<string> = []
    for (const line of section.split('\n')) {
      const lead = /^\s*(?:\d+\.|-)\s+((?:`[a-z0-9-]+`(?:,\s*)?)+)/.exec(line)?.[1]
      if (lead === undefined) continue
      for (const match of lead.matchAll(/`([a-z0-9-]+)`/g)) if (match[1] !== undefined) names.push(match[1])
    }
    return names
  }

  /**
   * Relative links outside code: URLs, protocol-relative links, root-relative site routes (`/builder/`, which no
   * checkout resolves) and image links are skipped, in-page anchors are kept.
   */
  static links(text: string): ReadonlyArray<RelativeLink> {
    const links: Array<RelativeLink> = []
    for (const match of prose(text).matchAll(markdownLink)) {
      if (match[1] === '!') continue
      const raw = (match[2] ?? '').replace(/^<|>$/g, '')
      if (raw === '' || raw.startsWith('/') || scheme.test(raw)) continue
      const hash = raw.indexOf('#')
      const anchor = hash === -1 ? undefined : raw.slice(hash + 1)
      links.push({ path: decode(hash === -1 ? raw : raw.slice(0, hash)), anchor: anchor === undefined || anchor === '' ? undefined : decode(anchor) })
    }
    return links
  }

  /** The anchors a reader can reach in a Markdown file: heading slugs, then explicit `id="…"` / `<a name="…">` targets. */
  static anchors(text: string): ReadonlyArray<string> {
    const seen = new Map<string, number>()
    const ids: Array<string> = []
    const add = (base: string) => {
      const count = seen.get(base) ?? 0
      seen.set(base, count + 1)
      ids.push(count === 0 ? base : `${base}-${count}`)
    }
    let fence: { readonly char: string; readonly length: number } | undefined
    for (const line of text.split('\n')) {
      if (fence !== undefined) {
        const closing = fenceOnly.exec(line)?.[1]
        if (closing !== undefined && closing[0] === fence.char && closing.length >= fence.length) fence = undefined
        continue
      }
      const opening = fenceOpen.exec(line)?.[1]
      if (opening !== undefined) {
        fence = { char: opening[0] ?? '`', length: opening.length }
        continue
      }
      const heading = /^ {0,3}#{1,6}\s+(.*?)\s*$/.exec(line)?.[1]
      if (heading !== undefined) {
        add(
          heading
            .replace(/`([^`]*)`/g, '$1')
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/<[^>]*>/g, '')
            .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
            .replace(/[*~]/g, '')
            .toLowerCase()
            .trim()
            .replace(slugDropped, '')
            .replace(/ /g, '-'),
        )
        continue
      }
      for (const explicit of line.matchAll(/\b(?:id|name)=["']([^"']+)["']/g))
        if (explicit[1] !== undefined && !ids.includes(explicit[1].toLowerCase())) ids.push(explicit[1].toLowerCase())
    }
    return ids
  }

  /**
   * A working plan kept as a snapshot under `plans/work/`, given its path relative to `plans`: either the dated revision
   * (`work/<name>.vYYYY-MM-DD.md`) or the plain `work/<name>.md` that revision replaced. A snapshot preserves the prose
   * its live plan kept current, machine-local references included, so the live link check leaves its links alone; it is
   * still indexed once, and an entry outside `work/`, with another date shape or nested deeper, is a live document.
   */
  static archivedWorkingPlan(entry: string): boolean {
    return /^work\/[a-z][\w-]*(?:\.v\d{4}-\d{2}-\d{2})?\.md$/.test(entry)
  }

  /**
   * Every backticked repo path and `node --run <script>` mention of one Markdown file (ratchet's W103), outside fenced
   * code blocks and HTML comments. A span with a space, a glob or a shell command is prose, not a repo path; a span
   * like `plans/x.md:12` or `plans/x.md#part` keeps its path. A path is only a mention when it carries a file extension,
   * so a directory or a concept (`apps/web`, `adopt/adapt/reject`) never counts.
   */
  static mentions(text: string): ReadonlyArray<Mention> {
    // Keep the line count: fenced lines and a stripped multi-line comment leave their newlines, so a line number stays
    // the file's own.
    const visible = fenceMasked(text)
      .join('\n')
      .replace(htmlComment, matched => '\n'.repeat((matched.match(/\n/gu) ?? []).length))
    const mentions: Array<Mention> = []
    for (const [index, lineText] of visible.split('\n').entries()) {
      for (const match of lineText.matchAll(/`([^`\n]+)`/gu)) {
        const raw = (match[1] ?? '').trim()
        const script = scriptMention.exec(raw)
        if (script !== null) {
          mentions.push({ kind: 'script', mention: raw, target: script[1] ?? '', line: index + 1 })
          continue
        }
        const target = raw.replace(mentionAnchor, '').replace(mentionLineSuffix, '').replace(mentionPunctuation, '')
        if (!target.includes('/') || !mentionExtensions.test(target) || !mentionTarget.test(target)) continue
        if (/^[~/$<-]/u.test(target) || target.split('/').some(segment => segment === '.' || segment === '..')) continue
        mentions.push({ kind: 'path', mention: raw, target, line: index + 1 })
      }
    }
    return mentions
  }

  /**
   * Every numbered `VISION.md` entry marked `○` or `◐` that carries no `missing:` clause naming what is left (AGENTS.md
   * plans rule 2). The status legend and a section's unnumbered paragraph are not entries, and a `✓` or `✗` line needs
   * no clause. A fenced example is prose, not an entry.
   */
  static visionProblems(text: string): ReadonlyArray<VisionProblem> {
    const problems: Array<VisionProblem> = []
    for (const [index, line] of fenceMasked(text).entries()) {
      const match = visionEntry.exec(line)
      if (match === null) continue
      const status = match[2]
      if (status !== '○' && status !== '◐') continue
      if (visionMissingClause.test(match[3] ?? '')) continue
      problems.push({ line: index + 1, entry: match[1] ?? '', status })
    }
    return problems
  }

  /**
   * The front matter of one `SKILL.md`, decoded against the schema and checked against the directory the skill lives in
   * (ratchet's E006 and W109). A `name` that disagrees with its directory is never routed, a missing `description`
   * leaves a harness nothing to choose the skill by, and a key outside the schema is a typo that would be read by
   * nobody, so all three are reported.
   */
  static skillFrontMatter(text: string, directory: string): ReadonlyArray<SkillProblem> {
    const front = frontMatterOf(text.split(/\r?\n/u))
    if (front === undefined)
      return [
        {
          problem: 'front-matter-missing',
          message: 'A SKILL.md opens with `---`, a `name` and a `description`, then `---`: a skill a harness cannot route is a file nobody loads.',
        },
      ]
    const problems: Array<SkillProblem> = []
    for (const key of Object.keys(front.fields))
      if (!(key in skillFrontMatter.fields))
        problems.push({ problem: 'unknown-key', message: `\`${key}\` is not a SKILL.md key: use one of ${Object.keys(skillFrontMatter.fields).join(', ')}.` })
    const name = front.fields.name
    if (name !== directory)
      problems.push({
        problem: 'name-mismatch',
        message: `\`name\` is ${name === undefined ? 'missing' : `\`${String(name)}\``} but the skill lives in \`.agents/skills/${directory}/\`: a harness routes a skill by its directory, so the two must match.`,
      })
    // A present description only fails on length; an absent or empty one fails on the required non-empty check.
    if (Result.isFailure(decodeSkillDescription(front.fields.description)))
      problems.push(
        typeof front.fields.description === 'string' && front.fields.description.length > 0
          ? {
              problem: 'description-too-long',
              message: 'A `description` fits 1024 characters: a harness lists it in full, and a longer one is cut mid-sentence.',
            }
          : {
              problem: 'description-missing',
              message: 'A SKILL.md says when to load it in `description`: that text is all a harness sees before opening the file.',
            },
      )
    return problems
  }

  /**
   * Every lesson of one Markdown file, parsed and format-checked on its own. The section stops at the next level-1/2
   * heading, and each entry is one `-` line: a wrapped entry is refused instead of read in part, and the metadata is a
   * plain bracketed field because `prose()` strips HTML comments before any check sees them. `wholeFile` reads a sibling
   * `LESSONS.md`, which holds lessons only and carries no heading of its own.
   */
  static lessons(text: string, options: { readonly wholeFile?: boolean } = {}): LessonSection {
    const visible = unfenced(text.split('\n'))
    const start = options.wholeFile === true ? 0 : visible.findIndex(entry => lessonHeading.test(entry.text))
    if (start === -1) return { heading: undefined, entries: [], problems: [] }
    const heading = visible[start]?.line ?? 1
    const entries: Array<LessonEntry> = []
    const problems: Array<LessonProblem> = []
    for (let index = options.wholeFile === true ? 0 : start + 1; index < visible.length; index += 1) {
      const entry = visible[index]
      if (entry === undefined) continue
      if (options.wholeFile !== true && lessonBoundary.test(entry.text)) break
      const { line, text: entryLine } = entry
      if (entryLine.trim() === '') continue
      // A list item is a lesson; indented prose or a wrapped entry is not one line and would hide its metadata.
      if (/^\s/.test(entryLine) || /^(?:\*|\+|\d+\.)\s/.test(entryLine)) {
        problems.push({ line, problem: 'unparsed-entry', message: lessonFormat })
        continue
      }
      if (!entryLine.startsWith('- ')) continue
      const label = lessonLine.exec(entryLine)
      if (label === null) {
        problems.push({ line, problem: 'unparsed-entry', message: lessonFormat })
        continue
      }
      const rest = label[2] ?? ''
      const meta = lessonMeta.exec(rest)
      const why = (meta?.[1] ?? rest).trim()
      const fields = (meta?.[2] ?? '').split('|').map(field => field.trim())
      const date = fields[0] ?? ''
      const source = fields[1] ?? ''
      const extra = fields.slice(2)
      const enforced = extra.length === 1 ? lessonEnforcedBy.exec(extra[0] ?? '') : null
      const enforcedBy = enforced?.[1]
      const refused: Array<LessonProblem> = []
      if (why.split(/\s+/).filter(Boolean).length < 3)
        refused.push({ line, problem: 'missing-why', message: 'A lesson says why it exists, in at least three words: the cause is what a reader weighs.' })
      if (!lessonDate.test(date))
        refused.push({ line, problem: 'missing-date', message: 'A lesson names the day it landed, `YYYY-MM-DD`, in `[date | source | enforced-by:]`.' })
      if (!lessonSource.test(source))
        refused.push({ line, problem: 'missing-source', message: 'A lesson names the run that taught it: `thread <name>`, `signal <key>` or `commit <id>`.' })
      if (extra.length > 1 || (extra.length === 1 && enforced === null))
        refused.push({ line, problem: 'unparsed-entry', message: 'The metadata holds a date, a source and at most one `enforced-by: <check id>`.' })
      if (enforcedBy !== undefined && !(enforcedBy in lessonChecks))
        refused.push({
          line,
          problem: 'unknown-check',
          message: `\`enforced-by: ${enforcedBy}\` names no check this lint resolves: use one of ${Object.keys(lessonChecks).join(', ')}.`,
        })
      problems.push(...refused)
      if (refused.length === 0) entries.push({ rule: (label[1] ?? '').trim(), why, date, source, enforcedBy, line })
    }
    if (entries.length === 0 && problems.length === 0)
      problems.push({
        line: options.wholeFile === true ? undefined : heading,
        problem: 'empty-section',
        message: 'A lessons section exists only for a lesson: a family gets one when a lesson has nowhere else to go.',
      })
    return { heading: options.wholeFile === true ? 0 : heading, entries, problems }
  }
}

/**
 * Resolves every relative link of `files` (repository-relative) against `root`: the path must exist and, when it has an
 * `#anchor`, the target Markdown file must define it. An unreadable target is a missing file, never an exception: the
 * check reports, it does not stop at the first problem. `ignoredTargets` decides what a target the repository gitignores
 * means: `fail` (the default) says it is machine-local and absent in a clean checkout, so citing it as a link is a bug;
 * `skip` says the corpus itself generates it, as `docs/` does for `docs/reference/` on `docs:build`, so the link is
 * correct for the built site and this check cannot resolve it.
 */
export const checkLinks = Effect.fn('agents-md check links')(function* (input: {
  readonly root: string
  readonly files: ReadonlyArray<string>
  readonly ignoredTargets?: 'fail' | 'skip'
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const anchorsOf = new Map<string, ReadonlyArray<string>>()
  const ignored = yield* makeIgnoreCheck({ root: input.root })
  const dead: Array<DeadLink> = []
  const skipIgnored = input.ignoredTargets === 'skip'
  let links = 0
  for (const file of input.files) {
    // A gitignored file is generated or machine-local: it is absent in a clean checkout, so its links are not repo text.
    if (yield* ignored({ path: file, directory: false })) continue
    const text = yield* fs.readFileString(path.join(input.root, file))
    for (const link of AgentsMd.links(text)) {
      links++
      const target = link.path === '' ? file : path.normalize(path.join(path.dirname(file), link.path))
      const absolute = path.join(input.root, target)
      const info = yield* fs.stat(absolute).pipe(Effect.option)
      const asWritten = link.anchor === undefined ? link.path : `${link.path}#${link.anchor}`
      const ignoredTarget = yield* ignored({ path: target, directory: Option.isSome(info) && info.value.type === 'Directory' })
      if (ignoredTarget) {
        if (!skipIgnored) dead.push({ file, target: asWritten, reason: 'ignored-file' })
        continue
      }
      if (Option.isNone(info)) {
        dead.push({ file, target: asWritten, reason: 'missing-file' })
        continue
      }
      if (link.anchor === undefined || info.value.type === 'Directory' || !target.endsWith('.md')) continue
      let anchors = anchorsOf.get(absolute)
      if (anchors === undefined) {
        anchors = AgentsMd.anchors(yield* fs.readFileString(absolute))
        anchorsOf.set(absolute, anchors)
      }
      if (!anchors.includes(link.anchor.toLowerCase())) dead.push({ file, target: asWritten, reason: 'missing-anchor' })
    }
  }
  return { files: input.files.length, links, dead }
})

const packageScripts = Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) })
const decodePackageScripts = Schema.decodeUnknownResult(Schema.fromJsonString(packageScripts))

/** A baseline entry that matched no stale mention: the note was fixed, so the entry must not outlive the finding. */
interface UnusedBaseline {
  readonly file: string
  readonly mention: string
}

/**
 * Checks every backticked repo path and `node --run <script>` mention of `files` against the repository: a path whose
 * directory still exists but whose file does not was renamed or deleted (a directory that is gone is a proposal, not a
 * stale path), and a script `package.json` does not define cannot run. `baseline` accepts a finding only when it sits in
 * a `docs/research/` note dated before its `since`; any other baselined finding is reported as `invalid-baseline`, and a
 * baseline entry with no finding left is reported too, so the file only ever shrinks. A gitignored target is generated or
 * machine-local (it regenerates from a source that is in the tree), so it is skipped rather than reported.
 */
export const checkMentions = Effect.fn('agents-md check mentions')(function* (input: {
  readonly root: string
  readonly files: ReadonlyArray<string>
  readonly baseline?: MentionBaseline
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const ignored = yield* makeIgnoreCheck({ root: input.root })
  const decoded = decodePackageScripts(yield* fs.readFileString(path.join(input.root, 'package.json')).pipe(Effect.orElseSucceed(() => '{}')))
  const scripts = new Set<string>(Result.isSuccess(decoded) ? Object.keys(decoded.success.scripts ?? {}) : [])
  const noteDate = (file: string) => /-(\d{4}-\d{2}-\d{2})/u.exec(file)?.[1]
  const historical = (file: string) => {
    const date = noteDate(file)
    return file.startsWith('docs/research/') && date !== undefined && input.baseline !== undefined && date < input.baseline.since
  }
  const baselined = new Map<string, MentionBaseline['stalePaths'][number]>()
  const key = (file: string, mention: string) => `${file}\u0000${mention}`
  for (const entry of input.baseline?.stalePaths ?? []) baselined.set(key(entry.file, entry.mention), entry)
  const consumed = new Set<string>()
  const stale: Array<StaleMention> = []
  const accepted: Array<StaleMention> = []
  let mentions = 0
  for (const file of input.files) {
    if (yield* ignored({ path: file, directory: false })) continue
    const text = yield* fs.readFileString(path.join(input.root, file))
    for (const mention of AgentsMd.mentions(text)) {
      if (mention.kind === 'script') {
        mentions++
        if (scripts.has(mention.target)) continue
        const entry = baselined.get(key(file, mention.mention))
        if (entry === undefined) stale.push({ file, ...mention, reason: 'missing-script' })
        else {
          consumed.add(key(file, mention.mention))
          if (historical(file)) accepted.push({ file, ...mention, reason: 'missing-script' })
          else stale.push({ file, ...mention, reason: 'invalid-baseline' })
        }
        continue
      }
      // `.maocode/` is a project's runtime home, and `.claude/` and `.codex/` are the other harnesses' homes in a person's
      // project: their files are written by a person, not shipped, even when a checkout has a local one.
      if (/^\.(?:maocode|claude|codex)\//u.test(mention.target)) continue
      // Only a path under a directory the repository still has is a repo path: `docs/research/ideas/x.ts` names a
      // proposal, and no moved file can be inferred from a directory that never existed.
      const top = yield* fs.stat(path.join(input.root, mention.target.split('/')[0] ?? '')).pipe(Effect.option)
      if (Option.isNone(top) || top.value.type !== 'Directory') continue
      const parent = yield* fs.stat(path.join(input.root, path.dirname(mention.target))).pipe(Effect.option)
      if (Option.isNone(parent) || parent.value.type !== 'Directory') continue
      mentions++
      if (yield* fs.exists(path.join(input.root, mention.target))) continue
      if (yield* fs.exists(path.join(input.root, path.dirname(file), mention.target))) continue
      if (yield* ignored({ path: mention.target, directory: false })) continue
      const entry = baselined.get(key(file, mention.mention))
      if (entry === undefined) stale.push({ file, ...mention, reason: 'missing-path' })
      else {
        consumed.add(key(file, mention.mention))
        if (historical(file)) accepted.push({ file, ...mention, reason: 'missing-path' })
        else stale.push({ file, ...mention, reason: 'invalid-baseline' })
      }
    }
  }
  const unusedBaseline: Array<UnusedBaseline> = []
  for (const entry of input.baseline?.stalePaths ?? [])
    if (!consumed.has(key(entry.file, entry.mention))) unusedBaseline.push({ file: entry.file, mention: entry.mention })
  return { files: input.files.length, mentions, stale, baselined: accepted, unusedBaseline }
})

/**
 * Checks the plan catalog every agent reads: each numbered `VISION.md` entry marked `○` or `◐` states a `missing:`
 * clause naming what is left, so "partly built" always says what the next step is. The same walk reads the file a link
 * or a backticked path finds, which is why the rule lives here and not in a checker of its own.
 */
export const checkVision = Effect.fn('agents-md check vision')(function* (input: { readonly root: string; readonly file?: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = input.file ?? 'VISION.md'
  const text = yield* fs.readFileString(path.join(input.root, file))
  const entries = fenceMasked(text).filter(line => /^\s*\d+[a-z]?\.\s+[○◐✓✗]\s/u.test(line)).length
  return { file, entries, problems: AgentsMd.visionProblems(text) }
})

/** One `SKILL.md` that failed: the file it sits in and the field to fix. */
interface SkillWalkProblem extends SkillProblem {
  readonly file: string
}

/**
 * Every `.agents/skills/<name>/SKILL.md`, decoded against the front matter schema and checked against its own directory
 * (ratchet's E006 and W109). A vendored skill is checked too: its front matter is the part every harness reads, and
 * re-vendoring does not change how the skill is routed.
 */
export const checkSkills = Effect.fn('agents-md check skills')(function* (input: { readonly root: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = (yield* fs
    .readDirectory(path.join(input.root, '.agents/skills'))
    .pipe(Effect.option, Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])))).toSorted()
  const files: Array<string> = []
  const problems: Array<SkillWalkProblem> = []
  for (const name of names) {
    const file = `.agents/skills/${name}/SKILL.md`
    if (!(yield* fs.exists(path.join(input.root, file)))) continue
    files.push(file)
    for (const problem of AgentsMd.skillFrontMatter(yield* fs.readFileString(path.join(input.root, file)), name)) problems.push({ file, ...problem })
  }
  return { files, problems }
})

/** A lessons entry as the walk returned it: the entry plus the repository-relative file it came from. */
interface LessonWalkEntry extends LessonEntry {
  readonly file: string
}

/** A problem the walk found: an entry's own, a duplicate across the walk, a file over the budget, or a file that may not hold lessons. */
type LessonWalkProblemKind = LessonProblemKind | 'over-budget' | 'duplicate-rule' | 'vendored-section' | 'wrong-store'

interface LessonWalkProblem {
  readonly file: string
  readonly line: number | undefined
  readonly problem: LessonWalkProblemKind
  readonly message: string
}

/** A lesson whose check already exists: the entry goes, and this report is the only thing left of it. */
interface LessonRetire {
  readonly file: string
  readonly line: number
  readonly rule: string
  readonly check: string
}

/**
 * Checks every lessons section the repository owns: a repo-owned skill's `SKILL.md` (the only body `skills.get` returns),
 * a vendored skill's sibling `LESSONS.md` (the copy stays byte-identical, so its lessons sit next to it), and
 * `apps/web/DESIGN.md`, where `learn-taste` writes a design rule. Duplicates are compared across the whole walk, so one
 * rule cannot live in two families. `retire` reports the entries whose `enforced-by:` check exists: a person deletes them.
 */
export const checkLessons = Effect.fn('agents-md check lessons')(function* (input: { readonly root: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files: Array<string> = []
  const entries: Array<LessonWalkEntry> = []
  const problems: Array<LessonWalkProblem> = []
  const has = (file: string) => fs.exists(path.join(input.root, file))
  const read = (file: string) => fs.readFileString(path.join(input.root, file))
  const collect = (file: string, section: LessonSection) => {
    files.push(file)
    for (const entry of section.entries) entries.push({ ...entry, file })
    for (const problem of section.problems) problems.push({ ...problem, file })
  }

  const skillNames = (yield* fs
    .readDirectory(path.join(input.root, '.agents/skills'))
    .pipe(Effect.option, Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])))).toSorted()
  for (const name of skillNames) {
    const folder = `.agents/skills/${name}`
    const skillFile = `${folder}/SKILL.md`
    if (!(yield* has(skillFile))) continue
    const vendored = yield* has(`${folder}/PROVENANCE.md`)
    if (vendored) {
      // Read it only to find out whether it carries a section: a vendored body is not the place for our lesson.
      files.push(skillFile)
      const section = AgentsMd.lessons(yield* read(skillFile))
      if (section.heading !== undefined)
        problems.push({
          file: skillFile,
          line: section.heading,
          problem: 'vendored-section',
          message: `This skill is a copy the repo does not own: re-vendoring would drop the lesson. Keep it in a sibling ${folder}/LESSONS.md, or in a skill this repo owns.`,
        })
    } else collect(skillFile, AgentsMd.lessons(yield* read(skillFile)))
    const sibling = `${folder}/LESSONS.md`
    if (!(yield* has(sibling))) continue
    if (vendored) collect(sibling, AgentsMd.lessons(yield* read(sibling), { wholeFile: true }))
    else
      problems.push({
        file: sibling,
        line: undefined,
        problem: 'wrong-store',
        message: `A repo-owned skill keeps its lessons in ${skillFile}: \`skills.get\` returns that body and never a sibling file, so no task would read this one.`,
      })
  }

  const design = 'apps/web/DESIGN.md'
  if (yield* has(design)) collect(design, AgentsMd.lessons(yield* read(design)))

  const seen = new Map<string, LessonWalkEntry>()
  for (const entry of entries) {
    const key = lessonKey(entry.rule)
    const first = seen.get(key)
    if (first === undefined) seen.set(key, entry)
    else
      problems.push({
        file: entry.file,
        line: entry.line,
        problem: 'duplicate-rule',
        message: `The same rule is already at ${first.file}:${first.line}: amend that entry instead of adding a second.`,
      })
  }

  const perFile = new Map<string, Array<LessonWalkEntry>>()
  for (const entry of entries) perFile.set(entry.file, [...(perFile.get(entry.file) ?? []), entry])
  for (const [file, list] of perFile) {
    const overflow = list[lessonBudget]
    if (overflow === undefined) continue
    problems.push({
      file,
      line: overflow.line,
      problem: 'over-budget',
      message: `A lessons section holds at most ${lessonBudget} entries and this one has ${list.length}: fold the repeats into an amendment or delete the ones a check now enforces.`,
    })
  }

  const retire: Array<LessonRetire> = []
  for (const entry of entries)
    if (entry.enforcedBy !== undefined) retire.push({ file: entry.file, line: entry.line, rule: entry.rule, check: entry.enforcedBy })

  return { files, entries, problems, retire }
})
