#!/usr/bin/env node
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, FileSystem, Path, Runtime, Schema } from 'effect'
import { AgentsMd, checkLinks, checkMentions, checkSkills, checkVision } from './agents-md.ts'

/**
 * `node --run agents:check`: the whole-tree rules around the files every agent reads first — the skills index, a
 * `SKILL.md` against its own directory, a `VISION.md` entry saying what is missing, every relative link (anchors
 * included) and every backticked path or `node --run <script>` in AGENTS.md, PRINCIPLES.md, DESIGN.md, the skills, the
 * live plans and the docs. No test imports it and no import edge reaches it, so the related-tests selection never runs
 * it: `node --run preflight` does, as its `agents` step, so the answer arrives while the author still edits. The tests
 * stay as the landing gate's backstop until the cohort shows this check catches the same failures.
 *
 * The checks are `agents-md.ts`'s own (`checkSkills`, `checkVision`, `checkLinks`, `checkMentions`), the functions the
 * tests drive: one implementation, two callers. What a fixture cannot show is here: each walk must have read something
 * (a renamed directory would otherwise pass vacuously), so every count has a floor.
 */

class AgentsCheckFailed extends Schema.TaggedError<AgentsCheckFailed>()('AgentsCheckFailed', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const MentionBaseline = Schema.Struct({
  since: Schema.String,
  stalePaths: Schema.Array(Schema.Struct({ file: Schema.String, mention: Schema.String })),
})

/** The files whose links and mentions this check walks: the agent catalog, the skills and the live plans. */
const agentFiles = Effect.fn('agents-md files')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = ['AGENTS.md', 'PRINCIPLES.md', 'GLOSSARY.md', 'apps/web/DESIGN.md']
  for (const entry of yield* fs.readDirectory(path.join(root, '.agents/skills'), { recursive: true })) {
    if (entry.endsWith('.md')) files.push(path.join('.agents/skills', entry))
  }
  for (const entry of yield* fs.readDirectory(path.join(root, 'plans'), { recursive: true })) {
    // An archived working plan preserves the original prose, machine-local references included.
    if (entry.endsWith('.md') && !AgentsMd.archivedWorkingPlan(entry)) files.push(path.join('plans', entry))
  }

  return [...new Set(files)].toSorted()
})

/** The docs corpus: its own link rules (site routes and generated pages are skipped) and the same mention rule. */
const docsFiles = Effect.fn('agents-md docs files')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem

  return [...(yield* fs.glob('docs/**/*.md', { root })), ...(yield* fs.glob('research/**/*.md', { root }))].toSorted()
})

const problems = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../..')
  const found: Array<string> = []

  // Every SKILL.md names its own directory and carries a description.
  const skills = yield* checkSkills({ root })
  if (skills.files.length < 20)
    found.push(`.agents/skills: read ${String(skills.files.length)} SKILL.md file(s), at least 20 expected: the walk found no skill`)
  for (const problem of skills.problems) found.push(`${problem.file}: ${problem.problem} ${problem.message}`)

  // AGENTS.md lists exactly the skills in .agents/skills/.
  const listed = AgentsMd.skillIndex(yield* fs.readFileString(path.join(root, 'AGENTS.md'))).toSorted()
  const present: Array<string> = []
  for (const entry of yield* fs.readDirectory(path.join(root, '.agents/skills'))) {
    if (yield* fs.exists(path.join(root, '.agents/skills', entry, 'SKILL.md'))) present.push(entry)
  }
  for (const name of listed.filter(name => !present.includes(name)))
    found.push(`AGENTS.md: the Skills section lists ${name}, which .agents/skills/ does not hold`)
  for (const name of present.filter(name => !listed.includes(name)))
    found.push(`.agents/skills/${name}: AGENTS.md does not list it with when to load it; add it to the Skills section`)

  // Every VISION.md entry marked ○ or ◐ names a missing: clause.
  const vision = yield* checkVision({ root })
  if (vision.entries < 400) found.push(`VISION.md: read ${String(vision.entries)} numbered entries, at least 400 expected: the walk found no entry`)
  for (const problem of vision.problems) found.push(`VISION.md:${String(problem.line)} ${problem.entry} ${problem.status} says nothing missing`)

  // The links and mentions of the agent catalog, the skills, the live plans and the docs.
  const files = yield* agentFiles(root)
  if (files.length < 60)
    found.push(`agent files: the walk reads AGENTS.md, PRINCIPLES.md, DESIGN.md, every skill and every plan; it found ${String(files.length)}`)
  const indexed = AgentsMd.links(yield* fs.readFileString(path.join(root, 'plans', 'work/README.md')))
    .map(link => link.path)
    .filter(file => AgentsMd.archivedWorkingPlan(path.join('work', file)))
  const snapshots: Array<string> = []
  for (const entry of yield* fs.readDirectory(path.join(root, 'plans'), { recursive: true })) {
    if (entry.endsWith('.md') && AgentsMd.archivedWorkingPlan(entry)) snapshots.push(path.basename(entry))
  }
  for (const name of indexed.filter(name => !snapshots.includes(name))) found.push(`plans/work/README.md: indexes ${name}, which plans/work/ does not hold`)
  for (const name of snapshots.filter(name => !indexed.includes(name)))
    found.push(`plans/work/${name}: no row in plans/work/README.md; index every archived working plan exactly once`)
  const links = yield* checkLinks({ root, files })
  if (links.links < 700) found.push(`agent files: read ${String(links.links)} link(s), at least 700 expected: the walk found no link`)
  for (const dead of links.dead) found.push(`${dead.file}: links ${dead.target} (${dead.reason})`)

  const docs = yield* docsFiles(root)
  const docsCheck = yield* checkLinks({ root, files: docs, ignoredTargets: 'skip' })
  if (docsCheck.files < 150 || docsCheck.links < 150)
    found.push(`docs: read ${String(docsCheck.files)} file(s) and ${String(docsCheck.links)} link(s), at least 150 of each expected`)
  for (const dead of docsCheck.dead) found.push(`${dead.file}: links ${dead.target} (${dead.reason})`)

  // A backticked path or `node --run` script that no longer exists is a stale mention, unless a research note records it.
  const baseline = Schema.decodeUnknownSync(Schema.fromJsonString(MentionBaseline))(
    yield* fs.readFileString(path.join(root, 'tooling/agents-md/baseline.json')),
  )
  const mentions = yield* checkMentions({ root, files: [...files, ...docs].toSorted(), baseline })
  if (mentions.mentions < 700) found.push(`agent files: read ${String(mentions.mentions)} mention(s), at least 700 expected: the walk found no backticked path`)
  for (const stale of mentions.stale) found.push(`${stale.file}:${String(stale.line)} names ${stale.mention} (${stale.reason})`)
  for (const unused of mentions.unusedBaseline)
    found.push(`tooling/agents-md/baseline.json: ${unused.file} no longer names ${unused.mention}; delete the entry`)

  return found
})

const program = Effect.gen(function* () {
  const found = yield* problems
  for (const line of found) yield* Console.error(`✗ ${line}`)
  if (Array.isReadonlyArrayEmpty(found))
    return yield* Console.log('agents: the skills index, every SKILL.md, every VISION.md entry line, the links and the mentions are current')
  return yield* new AgentsCheckFailed({
    message: `${String(found.length)} stale agent file finding(s).`,
    hint: 'Fix each line above: a renamed plan needs its link pointed at the file that holds the content, a new skill needs its AGENTS.md row, and a partial VISION.md line needs its missing: clause.',
  })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
