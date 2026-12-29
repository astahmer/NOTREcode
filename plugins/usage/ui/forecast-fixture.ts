import { QuotaCover } from '../src/quota-cover.ts'
import { type ForecastAccountInput, type ForecastReading, QuotaForecasts } from '../src/quota-forecast.ts'
import type { QuotaForecast } from '../src/usage-forecast-contracts.ts'

/**
 * A month of readings of six accounts, carried forward by the same model the server uses: three Claude accounts that
 * cover for each other and leave one gap, two Codex accounts of which one was never read, and one CLI with no quota
 * read. The scenes and the UI tests draw it.
 */

const hour = 3_600_000
const day = 24 * hour
const week = 7 * day

/** Wednesday 2 December 2026, noon UTC. */
const now = Date.UTC(2026, 11, 2, 12)

/** One weekly window used at a steady pace through the working days, read every three hours. */
const account = (options: {
  readonly id: string
  readonly name: string
  readonly kind: string
  /** Hours from now to the next reset. */
  readonly resetIn: number
  /** Points used in one working day; nothing is used at the weekend. */
  readonly daily: number
}): ForecastAccountInput => {
  const resetsAt = now + options.resetIn * hour
  const usedAt = (at: number) => {
    const start = resetsAt - week * Math.ceil((resetsAt - at) / week)
    let used = 0
    for (let step = start; step < at; step += 3 * hour) {
      const weekday = new Date(step).getUTCDay()
      if (weekday !== 0 && weekday !== 6) used += options.daily / 8
    }
    return Math.min(100, Math.round(used))
  }
  const windowsAt = (at: number) => [
    {
      id: 'weekly',
      label: 'Weekly',
      kind: 'weekly',
      usedPercent: usedAt(at),
      resetsAt: at < resetsAt - week ? resetsAt - week * Math.floor((resetsAt - at) / week) : resetsAt,
      windowMinutes: week / 60_000,
    },
  ]
  const readings: ReadonlyArray<ForecastReading> = Array.from({ length: 31 * 8 }, (_, index) => {
    const at = now - (31 * 8 - 1 - index) * 3 * hour
    return { firstAt: at, lastAt: at, windows: windowsAt(at) }
  })
  return { id: options.id, name: options.name, kind: options.kind, state: 'known', readAt: now, windows: windowsAt(now), readings }
}

const silent = (id: string, name: string, kind: string, state: 'unread' | 'unreported'): ForecastAccountInput => ({
  id,
  name,
  kind,
  state,
  readAt: null,
  windows: [],
  readings: [],
})

const several: ReadonlyArray<ForecastAccountInput> = [
  account({ id: 'claude-work', name: 'Claude Work', kind: 'claude', resetIn: 100, daily: 30 }),
  account({ id: 'claude-home', name: 'Claude Home', kind: 'claude', resetIn: 62, daily: 27 }),
  account({ id: 'claude-lab', name: 'Claude Lab', kind: 'claude', resetIn: 130, daily: 29 }),
  account({ id: 'codex-main', name: 'Codex Main', kind: 'codex', resetIn: 40, daily: 11 }),
  silent('codex-spare', 'Codex Spare', 'codex', 'unread'),
  silent('opencode-go', 'OpenCode Go', 'opencode', 'unreported'),
]

const forecastOf = (inputs: ReadonlyArray<ForecastAccountInput>): QuotaForecast => {
  const accounts = QuotaForecasts.accounts({ accounts: inputs, now })
  return { now, accounts, services: QuotaCover.plans({ accounts, inputs, now }) }
}

export const severalAccounts = forecastOf(several)

/** One account of each service: each has a forecast and none can stand in for it. */
export const singleAccounts = forecastOf(several.filter(({ id }) => ['claude-work', 'codex-main', 'opencode-go'].includes(id)))
