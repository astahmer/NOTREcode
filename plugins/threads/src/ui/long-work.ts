import { TextKit } from '@notrecode/runtime-contracts/text'
import type { TurnSummary, TurnWork } from '../contracts.ts'

/** Work shorter than this is the answer itself, which the message's own words already start with. */
const least = 30 * 60_000

const number = new Intl.NumberFormat()
const counted = (value: number, one: string) => `${number.format(value)} ${value === 1 ? one : `${one}s`}`

/** What an agent did on its own after a message when that went on for a while: the rail's cards and the Messages list say it alike. */
export class LongWork {
  /** The work after this message, when it went on for half an hour or more. */
  static readonly of = ({ at, work }: Pick<TurnSummary, 'at' | 'work'>): TurnWork | null => (work && work.until - at >= least ? work : null)

  /** How long the agent worked, in words and no finer than it matters: `45 minutes`, `2 hours 10 minutes`, `10 hours`. */
  static readonly worked = (millis: number): string => {
    const minutes = Math.round(millis / 60_000)
    if (minutes < 60) return counted(minutes, 'minute')
    if (minutes >= 600) return counted(Math.round(minutes / 60), 'hour')
    const rest = minutes % 60
    return `${counted(Math.floor(minutes / 60), 'hour')}${rest === 0 ? '' : ` ${counted(rest, 'minute')}`}`
  }

  /** From when to when: `09:57 AM – 07:57 PM`. */
  static readonly hours = ({ from, to }: { readonly from: number; readonly to: number }): string =>
    `${TextKit.time({ at: from })} – ${TextKit.time({ at: to })}`

  /** What it changed and what went wrong on the way, or how much was said when it was neither. */
  static readonly counts = ({ edits, failures, messages }: Pick<TurnWork, 'edits' | 'failures' | 'messages'>): string =>
    [
      ...(edits === 0 ? [] : [counted(edits, 'file edit')]),
      ...(failures === 0 ? [] : [counted(failures, 'failed tool call')]),
      ...(edits + failures === 0 ? [counted(messages, 'agent message')] : []),
    ].join(' · ')
}
