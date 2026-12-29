import type { Html } from '@effect/ui/html'

export interface RelativeAge {
  readonly short: string
  readonly spoken: string
}

const MINUTE_MILLIS = 60_000
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'} ago`

const dayLabel = (atMillis: number, nowMillis: number): string => {
  const at = new Date(atMillis)
  const day = `${MONTH_NAMES[at.getMonth()] ?? ''} ${at.getDate()}`
  return at.getFullYear() === new Date(nowMillis).getFullYear() ? day : `${day}, ${at.getFullYear()}`
}

export const describeRelativeAge = (atMillis: number, nowMillis: number): RelativeAge => {
  const minutes = Math.max(0, Math.floor((nowMillis - atMillis) / MINUTE_MILLIS))
  if (minutes < 1) {
    return { short: 'now', spoken: 'just now' }
  }
  if (minutes < 60) {
    return { short: `${minutes}m`, spoken: plural(minutes, 'minute') }
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return { short: `${hours}h`, spoken: plural(hours, 'hour') }
  }
  const days = Math.floor(hours / 24)
  if (days < 7) {
    return { short: `${days}d`, spoken: plural(days, 'day') }
  }
  const day = dayLabel(atMillis, nowMillis)
  return { short: day, spoken: `on ${day}` }
}

export interface RelativeTimeOptions {
  readonly atMillis: number
  readonly nowMillis: number
  readonly verb: string
}

export const RelativeTime = <M>(h: Html.H<M>, options: RelativeTimeOptions) => {
  const age = describeRelativeAge(options.atMillis, options.nowMillis)
  const at = new Date(options.atMillis)
  return h.time
    .attr('datetime', at.toISOString())
    .attr('aria-label', `${options.verb} ${age.spoken}`)
    .attr('data-tip', `${options.verb} ${at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`)
    .children(age.short)
}
