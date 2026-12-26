import { TextKit } from '@notrecode/runtime-contracts/text'
import type { Fire, FireOutcome, ListedTrigger } from '../contracts.ts'

/**
 * What the automations card's hover card says about one automation (owner 2026-12-18, research/context-card-tabs-2026-12-18.md),
 * one glyph-led line each, empty facts left out: whether it is armed and when it fires next, what it watches, how often
 * it fired, its last three fires, and who made it. Pure, so the card and its test read the same lines.
 */
interface AutomationLine {
  readonly part: 'next' | 'source' | 'fires' | 'fire' | 'origin'
  readonly glyph: 'clock' | 'bolt' | 'history' | 'circleCheck' | 'close' | 'alert' | 'file' | 'users'
  readonly value: string
  readonly tone: 'done' | 'failed' | 'waiting' | ''
}

const dayMillis = 86_400_000

/** The outcomes a person reads as "it ran": anything else says why it did not, so its reason shows. */
const plainOutcomes: ReadonlySet<FireOutcome> = new Set(['fired', 'firing'])

const outcomeGlyph = (outcome: FireOutcome): '✓' | '✗' | '·' => {
  if (outcome === 'fired' || outcome === 'firing') return '✓'
  if (outcome === 'failed' || outcome === 'rejected') return '✗'
  return '·'
}

/** One past fire in the fewest words: `09:00`, or `09:00 · rate limit 30/3600s reached` when it did not plainly run. */
const fireText = (fire: Fire, now: number) => {
  const at = TextKit.clock({ at: fire.at, now })
  return plainOutcomes.has(fire.outcome) ? at : `${at} · ${fire.reason}`
}

const line = (part: AutomationLine['part'], glyph: AutomationLine['glyph'], value: string, tone: AutomationLine['tone'] = ''): AutomationLine => ({
  part,
  glyph,
  value,
  tone,
})

const fireGlyph = { '✓': 'circleCheck', '✗': 'close', '·': 'alert' } as const
const fireTone = { '✓': 'done', '✗': 'failed', '·': '' } as const

const nextLine = (trigger: ListedTrigger, now: number) => {
  if (!trigger.enabled) return line('next', 'clock', 'Disabled')
  if (trigger.problem !== null) return line('next', 'alert', `Cannot fire: ${trigger.problem}`, 'failed')
  if (trigger.nextAt === null) return line('next', 'clock', `Waits for ${trigger.summary}`, 'waiting')
  const until = TextKit.until({ now, at: trigger.nextAt })
  return line('next', 'clock', trigger.nextAt - now > dayMillis ? `Next ${until} · ${TextKit.clock({ at: trigger.nextAt, now })}` : `Next ${until}`)
}

const originLine = (trigger: ListedTrigger, now: number) =>
  trigger.origin === 'file' && trigger.file !== null
    ? line('origin', 'file', trigger.file)
    : line('origin', 'users', `${trigger.creator?.id ?? trigger.createdBy} · ${TextKit.age({ now, at: trigger.createdAt, style: 'detail' })}`)

const firesLine = (trigger: ListedTrigger, now: number) =>
  line(
    'fires',
    'history',
    trigger.lastFiredAt === null ? `Fired ${trigger.fires}×` : `Fired ${trigger.fires}× · last ${TextKit.clock({ at: trigger.lastFiredAt, now })}`,
  )

const linesOf = (input: {
  readonly trigger: ListedTrigger
  /** The thread's fires, newest first; this automation's last three are kept. */
  readonly fires: ReadonlyArray<Fire>
  readonly now: number
}): ReadonlyArray<AutomationLine> => {
  const trigger = input.trigger
  const watching = trigger.enabled && trigger.nextAt === null
  return [
    nextLine(trigger, input.now),
    // A watcher's next line already names what it waits for.
    ...(watching ? [] : [line('source', 'bolt', trigger.summary)]),
    ...(trigger.fires === 0 ? [] : [firesLine(trigger, input.now)]),
    ...input.fires
      .filter(fire => fire.triggerId === trigger.id)
      .slice(0, 3)
      .map(fire => {
        const glyph = outcomeGlyph(fire.outcome)
        return line('fire', fireGlyph[glyph], fireText(fire, input.now), fireTone[glyph])
      }),
    originLine(trigger, input.now),
  ]
}

export class AutomationLines {
  static readonly outcomeGlyph = outcomeGlyph
  static readonly fireText = fireText
  static readonly of = linesOf
}
