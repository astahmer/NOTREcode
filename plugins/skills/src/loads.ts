import { contribute } from '@notrecode/kernel/contribution'
import { invoke } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { messagesSend, type Message } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { type SkillDetail, skillsLoaded } from './contracts.ts'
import { invokedSkills } from './slash.ts'

/**
 * Skill loads, from every runtime NOTREcode runs: each one posts its turn through `messages.send`, so one observer there
 * sees Claude Code's `Skill` tool, a Codex shell or file read of a `SKILL.md`, the native agent's `skills.get`, and a
 * person's `/skill` or `@skill:`. Each load becomes one `skills.loaded` call; nothing else of the message is kept.
 */

interface SkillLoad {
  readonly name: string
  readonly by: 'agent' | 'human'
}

type ToolCall = Extract<Message['parts'][number], { readonly _tag: 'ToolCall' }>

const decodeSkillTool = Schema.decodeUnknownOption(Schema.Struct({ skill: Schema.String }))
const decodeSkillsGet = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }))

/** `skills.get` as the native agent names it, and as an MCP client does (`mcp__notrecode__skills_get`). */
const skillsGetTool = /(?:^|[._])skills[._]get$/u
/** Writing a SKILL.md is authoring it, not loading it. */
const writingTools = new Set(['write', 'edit', 'multiedit', 'notebookedit', 'apply_patch', 'fs.write', 'fs.edit'])
const skillFile = /skills\/([a-z0-9][\w.-]*)\/SKILL\.md/giu

/** `anthropic-skills:pdf` → `pdf`: a plugin's skill counts under its own name. */
const bareName = (name: string) => name.slice(name.lastIndexOf(':') + 1)

const calledSkills = (call: ToolCall): ReadonlyArray<string> => {
  if (call.tool === 'Skill') return Option.toArray(Option.map(decodeSkillTool(call.input), input => bareName(input.skill)))
  if (skillsGetTool.test(call.tool)) return Option.toArray(Option.map(decodeSkillsGet(call.input), input => input.name))
  if (writingTools.has(call.tool.toLowerCase())) return []
  return [...JSON.stringify(call.input).matchAll(skillFile)].flatMap(match => (match[1] === undefined ? [] : [match[1]]))
}

const loadsOf = (message: Message, get: (input: { readonly name: string }) => Effect.Effect<SkillDetail, unknown>) => {
  if (message.author.kind !== 'human') {
    const names = message.parts.flatMap(part => (part._tag === 'ToolCall' ? calledSkills(part) : []))
    return Effect.succeed([...new Set(names)].map((name): SkillLoad => ({ name, by: 'agent' })))
  }
  const named = [...new Set(message.parts.flatMap(part => (part._tag === 'Text' ? invokedSkills(part.text) : [])))]
  // A person's `/word` is a skill only when one by that name is installed.
  return Effect.map(
    Effect.forEach(named, name => Effect.option(get({ name }))),
    found => found.flatMap((skill): ReadonlyArray<SkillLoad> => (Option.isNone(skill) ? [] : [{ name: skill.value.name, by: 'human' }])),
  )
}

export const recordSkillLoads = (get: (input: { readonly name: string }) => Effect.Effect<SkillDetail, unknown>) => [
  contribute(skillsLoaded).impl({
    name: 'span',
    run: input => Effect.annotateCurrentSpan({ 'usage.subject': input.name, 'usage.caller': input.by }),
  }),
  whenLoaded(
    contribute(messagesSend).observe({
      name: 'skill-loads',
      tap: event =>
        event._tag === 'Succeeded'
          ? loadsOf(event.output, get).pipe(
              Effect.flatMap(loads => Effect.forEach(loads, load => invoke(skillsLoaded, load), { discard: true })),
              Effect.ignore,
            )
          : Effect.void,
    }),
  ),
]
