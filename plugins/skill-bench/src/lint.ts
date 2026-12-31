import { Frontmatter } from '@notrecode/skills/frontmatter'
import type { LintFinding, LintReport } from './contracts.ts'

/** A skill's own name: what its folder is called, which is the name the agent loads it by. */
const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/

/** About four characters a token: close enough to say what loading SKILL.md costs a turn. */
const tokensOf = (text: string) => Math.ceil(text.length / 4)

/** Words that say when to reach for a skill: what routes an agent to it rather than to a neighbour. */
const saysWhen = /\b(use (it |this )?(when|for|to|if|before|after|whenever)|when (the|a|you|asked|working)|trigger|whenever)\b/i

/** A description in the first person reads as the skill talking, not as a rule for the agent that picks it. */
const firstPerson = /(^|[\s"'(])(I|I'm|I'll|I've|me|my)(?=[\s.,;:!?)"']|$)/

/** Folders a skill's scripts and references conventionally live in: a backticked path under one of them is a file reference. */
const conventional = ['scripts', 'references', 'reference', 'assets', 'templates', 'examples', 'resources']

/** Relative links and backticked paths SKILL.md names: the files it tells the agent to read or run. */
const referencesOf = (body: string, folders: ReadonlySet<string>) => {
  const links = [...body.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1] ?? '')
  const ticked = [...body.matchAll(/`([^`\s]+\/[^`\s]+\.[A-Za-z0-9]{1,8})`/g)]
    .map(match => match[1] ?? '')
    .filter(candidate => {
      const first = candidate.replace(/^\.\//, '').split(/[\\/]/)[0] ?? ''
      return folders.has(first) || conventional.includes(first)
    })
  return [...new Set([...links, ...ticked])].filter(target => !/^([a-z][a-z0-9+.-]*:|#|\/|~)/i.test(target))
}

/** Paths SKILL.md names that leave its folder (`../sibling/SKILL.md`): only the disk can say whether they exist. */
export const outsideReferences = (files: Readonly<Record<string, string>>) => {
  const parsed = Frontmatter.parse(files['SKILL.md'] ?? '')
  const folders = new Set(Object.keys(files).flatMap(name => (name.includes('/') ? [name.split('/')[0] ?? ''] : [])))

  return referencesOf(parsed.body, folders).filter(target => target.replace(/\\/g, '/').startsWith('../'))
}

const weights = { error: 25, warning: 8, info: 2 } as const

/**
 * Static checks of one skill folder, free and instant: what a person can fix before spending a token on an eval. A skill
 * is found by its description and then read whole, so most checks are about the description (is it there, long enough
 * to route, saying when) and the size of what loading it costs; the rest catch files it names that do not exist.
 */
export const lintSkill = (input: {
  readonly name: string
  readonly path: string
  readonly files: Readonly<Record<string, string>>
  /** The `outsideReferences` that exist on disk; the rest are missing. */
  readonly outside?: ReadonlySet<string>
}): LintReport => {
  const findings: Array<LintFinding> = []
  const add = (severity: LintFinding['severity'], check: string, message: string, hint: string) => findings.push({ severity, check, message, hint })
  const text = input.files['SKILL.md'] ?? ''
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n')
  const hasHeader = /^---\n[\s\S]*?\n---(?:\n|$)/.test(normalized)
  const parsed = Frontmatter.parse(text)
  const declared = Frontmatter.text(parsed.fields, 'name')
  const description = Frontmatter.text(parsed.fields, 'description') ?? ''
  const body = parsed.body.trim()

  if (!hasHeader)
    add(
      'error',
      'frontmatter',
      'SKILL.md has no front matter, so the agent sees no description to pick it by',
      'Open SKILL.md with a `---` block holding `name:` and `description:`.',
    )
  if (!namePattern.test(input.name))
    add(
      'error',
      'name-format',
      `the folder name ${input.name} is not a skill name`,
      'Use lower case letters, digits and dashes, at most 64 characters (`pdf-forms`).',
    )
  if (hasHeader && declared === undefined)
    add('warning', 'name-missing', 'the front matter names no skill', `Add \`name: ${input.name}\`: harnesses that read it expect it to match the folder.`)
  if (declared !== undefined && declared !== input.name)
    add(
      'warning',
      'name-mismatch',
      `the front matter says ${declared} but the folder is ${input.name}`,
      'The agent loads a skill by its folder name: rename one so they agree.',
    )

  if (description === '')
    add(
      'error',
      'description-missing',
      'the skill has no description, so nothing tells the agent when to load it',
      'Add `description:` with what it does and when to use it, in one or two sentences.',
    )
  else {
    if (description.length < 40)
      add(
        'warning',
        'description-short',
        `the description is ${description.length} characters: too little to route by`,
        'Say what the skill does and the requests it is for, with the words a person would type.',
      )
    if (description.length > 1024)
      add(
        'error',
        'description-long',
        `the description is ${description.length} characters, over the 1024 harnesses accept`,
        'Keep the description to what and when; move the detail into the body.',
      )
    if (!saysWhen.test(description))
      add('info', 'description-when', 'the description does not say when to use the skill', 'Add a "Use when …" clause naming the requests it is for.')
    if (firstPerson.test(description))
      add(
        'warning',
        'description-person',
        'the description speaks in the first person',
        'Write it in the third person ("Extracts tables from PDFs …"): the agent reads it as a rule.',
      )
  }

  const lines = body === '' ? 0 : body.split('\n').length
  const tokens = tokensOf(text)
  if (body === '')
    add('error', 'body-empty', 'SKILL.md has no instructions under its front matter', 'Write the steps the agent should follow once it loads the skill.')
  if (tokens > 5_000 || lines > 500)
    add(
      'warning',
      'body-size',
      `SKILL.md is about ${tokens} tokens over ${lines} lines, all of it read on every load`,
      'Keep SKILL.md under 500 lines; move reference material into files it links to, read only when needed.',
    )

  const names = Object.keys(input.files).toSorted()
  const folders = new Set(names.flatMap(name => (name.includes('/') ? [name.split('/')[0] ?? ''] : [])))
  for (const target of referencesOf(parsed.body, folders)) {
    if (target.includes('\\')) add('warning', 'backslash-path', `${target} uses backslashes`, 'Use forward slashes: the agent may run on any system.')
    const clean = target.replace(/\\/g, '/').replace(/^\.\//, '').split('#')[0] ?? ''
    if (clean.startsWith('../')) {
      if (input.outside?.has(target) === true)
        add('info', 'outside-file', `SKILL.md names ${target}, outside its folder`, 'It resolves here; a copy of this folder alone would lose it.')
      else add('error', 'missing-file', `SKILL.md names ${target}, which does not exist`, 'Add the file, or fix the path.')
      continue
    }
    if (clean !== '' && !names.includes(clean) && !names.some(name => name.startsWith(`${clean.replace(/\/$/, '')}/`)))
      add('error', 'missing-file', `SKILL.md names ${target}, which the folder does not hold`, 'Add the file, or fix the path.')
  }
  for (const name of names)
    if (name !== 'SKILL.md' && !text.includes(name) && !text.includes(name.split('/').at(-1) ?? name))
      add(
        'info',
        'unreferenced-file',
        `${name} is never named in SKILL.md, so the agent will not know to read it`,
        'Link it from SKILL.md where it helps, or remove it.',
      )

  const penalty = findings.reduce((total, finding) => total + weights[finding.severity], 0)

  return { name: input.name, description, path: input.path, files: names, tokens, lines, score: Math.max(0, 100 - penalty), findings }
}
