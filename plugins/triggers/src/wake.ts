import { participantKinds } from '@notrecode/threads/contracts'
import type { TriggerAction, TriggerSpec, WakeInput, Writable } from './contracts.ts'
import { Durations } from './duration.ts'
import { Template, type Json } from './template.ts'
import { RunStates } from '@notrecode/runs/contracts'

export type Expanded = { readonly _tag: 'Spec'; readonly spec: TriggerSpec } | { readonly _tag: 'Invalid'; readonly message: string; readonly hint: string }

const invalid = (message: string, hint: string): Expanded => ({ _tag: 'Invalid', message, hint })

/** Every author kind except automations: a wake on another thread hears agents and people, never trigger posts. */
const conversationalAuthors = participantKinds.filter(kind => kind !== 'automation')

/**
 * `wake <thread> on <source> <target> [flags]` → a trigger spec whose action wakes the thread's agent. Pure, so the CLI,
 * the agent tool and tests share one expansion.
 */
export const expandWake = (input: WakeInput, threadId: string): Expanded => {
  const target = input.target?.trim() ?? ''
  const need = (what: string) => invalid(`wake on ${input.on} needs a target: ${what}`, `Pass target, e.g. ${examples[input.on]}.`)
  const source = (type: string, config: Json, once?: boolean) => ({ type, config, once })
  const pick = (): { readonly type: string; readonly config: Json; readonly once?: boolean | undefined } | Expanded => {
    switch (input.on) {
      case 'timer': {
        if (input.every !== undefined) {
          if (Durations.parse(input.every) === undefined) return invalid(`cannot read every "${input.every}" as a duration`, 'Use 30s, 5m, 2h or 1d.')
          return source('timer', { every: input.every })
        }
        if (target === '') return need('a delay (30m) or an instant (ISO date)')
        if (Durations.parse(target) !== undefined) return source('timer', { after: target }, true)
        if (Durations.parseInstant(target) !== undefined) return source('timer', { at: target }, true)
        return invalid(`cannot read "${target}" as a delay or an instant`, 'Use a delay like 30m / 2h, or an ISO date like 2026-12-01T09:00:00Z.')
      }
      case 'cron':
        return target === '' ? need('a cron expression') : source('cron', { expression: target })
      case 'landing':
        if (target === '') return need('a fleet bookmark')
        if (input.agent !== undefined || input.model !== undefined)
          return invalid('a queued verdict runs on the thread’s own agent and route', 'Omit agent and model to queue the verdict.')
        return source('landing', { bookmark: target, every: input.every ?? '30s' }, true)
      case 'run':
        return target === ''
          ? need('a run id')
          : source(
              'run',
              { runIds: target.split(',').map(id => id.trim()), states: input.event === undefined ? RunStates.terminal : input.event.split(',') },
              true,
            )
      case 'thread':
        return target === ''
          ? need('a thread id')
          : source(
              'thread',
              // Waking on your own thread hears people only; another thread's agents are what you wait for.
              Template.present({ threadId: target, authors: target === threadId ? ['human'] : conversationalAuthors, match: input.match }),
            )
      case 'process':
        return target === ''
          ? need('a process name')
          : source(
              'process',
              input.match === undefined ? { name: target, on: 'exit' } : { name: target, on: 'output', match: input.match },
              input.match === undefined,
            )
      case 'tests':
        return source('tests', input.event === undefined ? {} : { outcome: input.event }, true)
      case 'event':
        return target === ''
          ? need('an event source like mcp:github')
          : source('event', Template.present({ sources: [target], types: input.event === undefined ? undefined : input.event.split(',') }))
      case 'poll':
        return target === '' ? need('a command whose output to watch') : source('poll', { command: target, every: input.every ?? '1m' })
      case 'script':
        return target === '' ? need('a command whose stdout lines wake you') : source('script', { command: target })
      case 'pr': {
        const parsed = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(target)
        if (parsed === null) return invalid(`cannot read "${target}" as owner/repo#number`, 'Use e.g. astahmer/notrecode#12.')
        return source(
          'github.pr',
          Template.present({
            repo: parsed[1] ?? '',
            number: Number(parsed[2]),
            every: input.every ?? '1m',
            events: input.event === undefined ? undefined : input.event.split(','),
          }),
          input.event === undefined ? undefined : input.event.split(',').every(name => name === 'merged' || name === 'closed'),
        )
      }
      case 'webhook': {
        const preset = target === '' ? 'generic' : target
        if (input.secret === undefined)
          return invalid(
            'wake on webhook needs a secret reference',
            'Pass secret: "secret:GITHUB_WEBHOOK" and export NOTRECODE_SECRET_GITHUB_WEBHOOK where the server runs.',
          )
        return source('webhook', Template.present({ preset, secret: input.secret, events: input.event === undefined ? undefined : input.event.split(',') }))
      }
    }
  }
  const picked = pick()
  if ('_tag' in picked) return picked
  const once = input.once ?? picked.once
  const wake: Writable<Pick<Extract<TriggerAction, { _tag: 'Wake' }>, 'message' | 'agent' | 'model' | 'context' | 'queue'>> = {}
  if (input.on === 'landing') wake.queue = true
  if (input.message !== undefined) wake.message = input.message
  if (input.agent !== undefined) wake.agent = input.agent
  if (input.model !== undefined) wake.model = input.model
  if (input.context !== undefined) wake.context = input.context
  const optional: Writable<Pick<TriggerSpec, 'once' | 'onMissed'>> = {}
  if (once !== undefined) optional.once = once
  if (input.onMissed !== undefined) optional.onMissed = input.onMissed
  // A cut right after a space would store a name no reader decodes, and one such row fails the whole `triggers.list`.
  const spec: TriggerSpec = {
    name: `wake ${threadId} on ${input.on}${target === '' ? '' : ` ${target}`}${input.event === undefined ? '' : ` (${input.event})`}`.slice(0, 120).trimEnd(),
    source: { type: picked.type, config: picked.config },
    action: { _tag: 'Wake', threadId, ...wake },
    ...optional,
  }
  return { _tag: 'Spec', spec }
}

const examples = {
  timer: '30m',
  cron: '"0 9 * * 1-5"',
  run: 'a run id from runs.list',
  landing: 'a bookmark from landing.queue',
  thread: 'a thread id',
  process: 'web (a processes.start name)',
  tests: '(no target)',
  event: 'mcp:github',
  poll: '"gh run list --limit 1 --json status"',
  script: './check.sh',
  pr: 'astahmer/notrecode#12',
  webhook: 'github',
} satisfies Readonly<Record<WakeInput['on'], string>>
