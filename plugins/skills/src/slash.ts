import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { KernelHandle } from '@notrecode/kernel/kernel-service'
import { messagesList } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import type { SkillDetail } from './contracts.ts'

/**
 * DSH's `/skill` and `@skill:`: a person's message that starts with `/<skill name>`, or mentions `@skill:<name>` anywhere,
 * loads that skill into the thread's turns. A Claude Code custom command uses the same path: its body fills
 * `$ARGUMENTS` and `$1`, `$2`… from the text after `/name`, and its name may be namespaced as `/folder:name`. The skill's
 * instructions reach the model as a `skill-loaded` runtime context entry (`agent.context.inject`), which the agent loop
 * posts once per thread and keeps while the invocation is in the thread's recent history.
 */

/** The skills a message's text names: `/review-pr the auth change` → `review-pr`, and each `@skill:<name>` it mentions. */
export const invokedSkills = (text: string): ReadonlyArray<string> => {
  const slash = /^\/([A-Za-z0-9][\w.:-]*)(?:\s|$)/u.exec(text.trimStart())?.[1]
  const mentioned = Mentions.parse(text).flatMap(mention => (mention.kind === 'skill' ? [mention.target] : []))
  return [...(slash === undefined ? [] : [slash]), ...mentioned]
}

/** The words of a command's arguments, keeping quoted strings together and removing the quotes. */
const argumentWords = (text: string): ReadonlyArray<string> => {
  const words: Array<string> = []
  let current = ''
  let quoted = false
  let quote: '"' | "'" | undefined
  for (const char of text) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined
        quoted = true
      } else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      quoted = true
      continue
    }
    if (/\s/u.test(char)) {
      if (current !== '' || quoted) words.push(current)
      current = ''
      quoted = false
      continue
    }
    current += char
  }
  if (current !== '' || quoted) words.push(current)
  return words
}

/** Fills `$ARGUMENTS` with the whole argument text and `$1`, `$2`… with its words. */
const substituteArguments = (instructions: string, rawArguments: string): string => {
  const args = rawArguments.trim()
  const words = argumentWords(args)
  return instructions.replace(/\$ARGUMENTS\b|\$(\d+)\b/gu, (match, index: string | undefined) =>
    match === '$ARGUMENTS' ? args : (words[Number(index) - 1] ?? ''),
  )
}

/** The text after `/name` when the message invokes that command, `undefined` for any other message. */
const slashArguments = (text: string, name: string): string | undefined => {
  const trimmed = text.trimStart()
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(trimmed)
  if (match === null || match[1] !== name) return undefined
  return (match[2] ?? '').trim()
}

/** The most skills one thread carries in its context at once: the newest invocations win. */
const maxLoaded = 5

interface SkillLoaded {
  readonly kind: 'skill-loaded'
  readonly key: string
  readonly text: string
  readonly source: string
}

const injectionOperationId = 'agent.context.inject'

export const slashSkills = Effect.fn('skills slash')(function* (
  get: (input: { readonly name: string; readonly thread: string }) => Effect.Effect<SkillDetail, unknown>,
) {
  const handle = yield* KernelHandle

  const loaded = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* handle.ready
      const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 200 })
      // The newest human message that invokes each name: its text supplies a custom command's arguments.
      const invoked = new Map<string, string>()
      for (const message of page.messages) {
        if (message.author.kind !== 'human') continue
        for (const part of message.parts) {
          if (part._tag !== 'Text') continue
          for (const name of invokedSkills(part.text)) if (!invoked.has(name)) invoked.set(name, part.text)
        }
      }
      const names = [...invoked.keys()].slice(0, maxLoaded)
      const found = yield* Effect.forEach(names, name =>
        Effect.map(Effect.option(get({ name, thread: threadId })), skill => ({ name, messageText: invoked.get(name) ?? '', skill })),
      )

      return found.flatMap(({ name, messageText, skill }): ReadonlyArray<SkillLoaded> => {
        if (Option.isNone(skill)) return []
        const args = slashArguments(messageText, name)
        const instructions = args === undefined ? skill.value.instructions : substituteArguments(skill.value.instructions, args)
        return [
          {
            kind: 'skill-loaded',
            key: skill.value.name,
            source: '@notrecode/skills',
            text: `The person asked for the ${skill.value.name} skill (/${skill.value.name} or @skill:${skill.value.name}). Follow it:\n\n${instructions}`,
          },
        ]
      })
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<SkillLoaded> => []))

  const contributions: ReadonlyArray<EachContribution> = [
    // The agent loop is another plugin: its seam is selected by id, so skills loads without it (no cycle).
    contributeEach({
      select: operation => operation.id === injectionOperationId,
      build: () => ({
        phase: 'finalize',
        name: 'slash-skills',
        map: (collected: ReadonlyArray<SkillLoaded>, input: { readonly threadId: string }) =>
          Effect.map(loaded(input.threadId), found => [...collected, ...found]),
      }),
    }),
  ]
  return contributions
})
