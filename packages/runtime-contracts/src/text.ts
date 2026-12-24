import { Clock, Effect, Stream } from 'effect'

const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

const byteUnits = ['B', 'KiB', 'MiB', 'GiB', 'TiB'] as const

const grouping = new Intl.NumberFormat('en-US')

/** "1.2K", "3005M": dshfiles' compact token counts. */
const compact = (count: number): string => {
  if (count < 1_000) return String(count)
  if (count < 1_000_000) return `${(count / 1_000).toFixed(count < 10_000 ? 1 : 0)}K`
  return `${(count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0)}M`
}

const missing = (at: number | null | undefined): at is null | undefined => at === null || at === undefined || !Number.isFinite(at)

const twoDigits = (value: number): string => String(value).padStart(2, '0')

/**
 * One locale formatter per shape, built on first use: `Date#toLocaleTimeString(undefined, options)` builds an ICU
 * formatter on every call, which a timeline drawing 80 stamps paid 80 times (`verification/bench/web-frame`).
 */
const formatter = (options: Intl.DateTimeFormatOptions) => {
  let made: Intl.DateTimeFormat | undefined
  return () => (made ??= new Intl.DateTimeFormat(undefined, options))
}
const weekday = formatter({ weekday: 'short' })
const hourMinute = formatter({ hour: '2-digit', minute: '2-digit' })
const monthDay = formatter({ month: 'short', day: 'numeric' })
const monthDayYear = formatter({ month: 'short', day: 'numeric', year: 'numeric' })
const dateTimeFull = formatter({ dateStyle: 'full', timeStyle: 'medium' })

/**
 * The words every client (CLI, TUI, web) writes for ages, counts, durations and clipped text, so one thread reads the same
 * everywhere. Browser-safe: no dependencies.
 */
export class TextKit {
  /**
   * How old a stamp is. `row` is the narrow form a list cell shows (`now`, `5m`, `3h`, `6d`); `detail` reads in a sentence
   * (`just now`, `5m ago`). From 7 days on both show the date (`Nov 27`, with the year when it is not this year's). A
   * stamp the read did not fill is `unknown`, and one in the future is clock skew, which reads as now.
   */
  static readonly age = (options: { readonly now: number; readonly at: number | null | undefined; readonly style: 'row' | 'detail' }): string => {
    const at = options.at
    if (missing(at) || !Number.isFinite(options.now)) return 'unknown'
    const seconds = Math.floor((options.now - at) / 1_000)
    const suffix = options.style === 'detail' ? ' ago' : ''
    if (seconds < 60) return options.style === 'detail' ? 'just now' : 'now'
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes}m${suffix}`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `${hours}h${suffix}`
    const days = Math.floor(hours / 24)
    if (days < 7) return `${days}d${suffix}`
    return TextKit.date({ at, now: options.now })
  }

  /**
   * How far away a future stamp is: `now` once it passed, `in 30s`, `in 5m`, `in 3h`, `in 6d`, then the date from 7 days
   * on. The mirror of `age`, for a reminder's next fire time.
   */
  static readonly until = (options: { readonly now: number; readonly at: number | null | undefined }): string => {
    const at = options.at
    if (missing(at) || !Number.isFinite(options.now)) return 'unknown'
    const seconds = Math.floor((at - options.now) / 1_000)
    if (seconds <= 0) return 'now'
    if (seconds < 60) return `in ${seconds}s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `in ${minutes}m`
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return `in ${hours}h`
    const days = Math.floor(hours / 24)
    if (days < 7) return `in ${days}d`
    return TextKit.date({ at, now: options.now })
  }

  /** A calendar date as a list cell reads it: `Nov 27`, with the year when it is not this year's. */
  static readonly date = (options: { readonly at: number; readonly now: number }): string => {
    const date = new Date(options.at)
    const year = date.getUTCFullYear() === new Date(options.now).getUTCFullYear() ? '' : `, ${date.getUTCFullYear()}`
    return `${months[date.getUTCMonth()]} ${date.getUTCDate()}${year}`
  }

  /**
   * The heading of one day in a timeline: `Today`, `Yesterday`, else the date (`Dec 12`, with the year when it is not
   * this year's), in the reader's own day.
   */
  static readonly day = (options: { readonly at: number; readonly now: number }): string => {
    const date = new Date(options.at)
    const today = new Date(options.now)
    if (date.toDateString() === today.toDateString()) return 'Today'
    if (date.toDateString() === new Date(options.now - 86_400_000).toDateString()) return 'Yesterday'
    return (date.getFullYear() === today.getFullYear() ? monthDay() : monthDayYear()).format(date)
  }

  /**
   * The heading of a list grouped by day, as ChatGPT's and Claude's history read: `Today`, `Yesterday`, `Previous 7 days`
   * for the five days before, else the date as `day` writes it, in the reader's own day.
   */
  static readonly dayGroup = (options: { readonly at: number; readonly now: number }): string => {
    const midnight = (at: number) => new Date(at).setHours(0, 0, 0, 0)
    const daysBack = Math.round((midnight(options.now) - midnight(options.at)) / 86_400_000)
    return daysBack >= 2 && daysBack <= 6 ? 'Previous 7 days' : TextKit.day(options)
  }

  /** An age within the last day (`now`, `5m`, `3h`), the date past it (`Nov 27`): a row that never says `3d`. */
  static readonly recent = (options: { readonly now: number; readonly at: number | null | undefined }): string =>
    missing(options.at) || options.now - options.at < 86_400_000
      ? TextKit.age({ ...options, style: 'row' })
      : TextKit.date({ at: options.at, now: options.now })

  /**
   * The moment a "new since" baseline names, read mid-sentence ("since today 12:44"): `today 12:44`, `Mon 12:44` within
   * six days and the bare date before (`Dec 2`, with the year when it is not this year's): an hour that old says nothing.
   */
  static readonly moment = (options: { readonly at: number; readonly now: number }): string => {
    const date = new Date(options.at)
    const time = hourMinute().format(date)
    if (date.toDateString() === new Date(options.now).toDateString()) return `today ${time}`
    if (options.now - options.at < 6 * 86_400_000) return `${weekday().format(date)} ${time}`
    return TextKit.date({ at: options.at, now: options.now })
  }

  /**
   * The same moment in the fewest words, for a line that has no room for the time ("since Sun"): the time alone today
   * (`12:44`), the weekday within six days (`Mon`), else the date.
   */
  static readonly shortMoment = (options: { readonly at: number; readonly now: number }): string => {
    const date = new Date(options.at)
    if (date.toDateString() === new Date(options.now).toDateString()) return hourMinute().format(date)
    if (options.now - options.at < 6 * 86_400_000) return weekday().format(date)
    return TextKit.date({ at: options.at, now: options.now })
  }

  /** The absolute moment a tooltip shows beside an age: `2026-11-22 14:05 UTC`. */
  static readonly timestamp = (options: { readonly at: number | null | undefined }): string =>
    missing(options.at) ? 'unknown' : `${new Date(options.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

  /**
   * A row's clock in the reader's locale, DSH's: "21:40" today, "Yesterday 21:40", "Dec 1, 21:40" this year and
   * "Dec 1, 2025, 21:40" before.
   */
  static readonly clock = (options: { readonly at: number; readonly now: number }): string => {
    const date = new Date(options.at)
    const time = hourMinute().format(date)
    const today = new Date(options.now)
    if (date.toDateString() === today.toDateString()) return time
    if (date.toDateString() === new Date(options.now - 86_400_000).toDateString()) return `Yesterday ${time}`
    const day = (date.getFullYear() === today.getFullYear() ? monthDay() : monthDayYear()).format(date)
    return `${day}, ${time}`
  }

  /** The time alone, as `clock` writes today's, where the day stands beside it: `21:40`. */
  static readonly time = (options: { readonly at: number }): string => hourMinute().format(options.at)

  /** The whole date and the time to the second, in the reader's locale: a row clock's tooltip. */
  static readonly fullDate = (options: { readonly at: number }): string => dateTimeFull().format(options.at)

  /** `1 file`, `0 files`, `2 processes`: the count and the noun that agrees with it. */
  static readonly plural = (options: { readonly count: number; readonly one: string; readonly many?: string }): string =>
    `${options.count} ${options.count === 1 ? options.one : (options.many ?? `${options.one}s`)}`

  /** How long something ran: `0.4ms`, `850ms`, `4.2s`, `12s`, `3m 05s`, `2h 10m`. */
  static readonly duration = (options: { readonly millis: number }): string => {
    const exact = Math.max(0, options.millis)
    if (exact < 10) return `${exact.toFixed(1).replace(/\.0$/, '')}ms`
    const millis = Math.floor(exact)
    if (millis < 1_000) return `${millis}ms`
    if (millis < 10_000) return `${(millis / 1_000).toFixed(1).replace(/\.0$/, '')}s`
    const seconds = Math.floor(millis / 1_000)
    if (seconds < 60) return `${seconds}s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return `${minutes}m ${twoDigits(seconds % 60)}s`
    return `${Math.floor(minutes / 60)}h ${twoDigits(minutes % 60)}m`
  }

  /**
   * A live timer of something still running: whole seconds (`0s`, `5s`, `1m 05s`), so every view that ticks on the same
   * wall second (`@notrecode/web-plugin/live-clock`) shows the same value for the same start.
   */
  static readonly elapsed = (options: { readonly since: number; readonly now: number }): string => {
    const seconds = Math.floor(Math.max(0, options.now - options.since) / 1_000)
    return seconds === 0 ? '0s' : TextKit.duration({ millis: seconds * 1_000 })
  }

  /** The text cut to at most `max` characters, the last one an ellipsis when anything was cut. */
  static readonly clip = (options: { readonly text: string; readonly max: number }): string => {
    if (options.text.length <= options.max) return options.text
    if (options.max <= 0) return ''
    return `${options.text.slice(0, options.max - 1)}…`
  }

  /**
   * The two letters an avatar shows: the first letters of the name's first two words (`Ada Lovelace` → `AL`,
   * `petit-port` → `PP`), the first two characters of a one-word name (`librarian` → `LI`), `''` for a name with no
   * letter or digit.
   */
  static readonly initials = (name: string): string => {
    const [first, second] = name.split(/[^\p{L}\p{N}]+/u).filter(word => word !== '')
    if (first === undefined) return ''
    return (second === undefined ? first.slice(0, 2) : `${first.charAt(0)}${second.charAt(0)}`).toUpperCase()
  }

  /** `512 B`, `1.5 KiB`, `17.5 GiB`: one decimal past bytes, binary units as Activity Monitor and htop print sizes. */
  static readonly bytes = (value: number): string => {
    let scaled = value
    let unit = 0
    while (Math.abs(scaled) >= 1024 && unit < byteUnits.length - 1) {
      scaled /= 1024
      unit += 1
    }
    return unit === 0 ? `${scaled} B` : `${scaled.toFixed(1)} ${byteUnits[unit]}`
  }

  /**
   * A tool's name for a person when its exposure declares none: its description's first sentence, cut to a title's
   * length (`List threads, newest first.` → `List threads, newest first`). The tool catalogue's titles and the settings
   * form's chips both read it, so one rule names a tool everywhere it is picked.
   */
  /** "1.2K tok", "3005M tok": dshfiles' compact token counts. */
  static readonly tokens = (count: number): string => `${compact(count)} tok`

  /** "≈$0.42", "≈$1,177": an estimate, so it says so; the popover keeps the cents. */
  static readonly dollars = (options: { readonly micros: number; readonly cents: boolean }): string => {
    const value = options.micros / 1_000_000
    if (value === 0) return '$0'
    if (value < 0.01) return '<$0.01'
    const shown = options.cents || value < 100 ? value.toFixed(2) : String(Math.round(value))
    const [whole = '0', fraction] = shown.split('.')
    return `≈$${grouping.format(Number(whole))}${fraction === undefined ? '' : `.${fraction}`}`
  }

  static readonly toolName = (text: string): string => {
    // Already a name (a free-typed client, `gemini-cli`): no sentence to cut, and the id itself is what it is.
    if (!/\s/u.test(text.trim())) return text.trim()
    const [first = ''] = text.split(/(?<=[.!?])\s/u)
    const cut = first.trim().replace(/[.!?]$/u, '')
    return cut.length <= 80 ? cut : `${cut.slice(0, 77).trimEnd()}…`
  }
}

/**
 * The live timers' tick: the next wall-clock second, each second. Every view that measures a running thing with
 * `TextKit.elapsed` from this tick shows the same value for the same start at the same moment, whenever it mounted.
 * The first value is the moment it starts, so a timer never waits a blank second for its first tick. It lives beside
 * `TextKit` because every timer already loads this module: a module of its own was one more chunk in the page's
 * preload table (+56 B gz initial).
 */
export const wallSeconds: Stream.Stream<number> = Stream.concat(
  Stream.fromEffect(Clock.currentTimeMillis),
  Stream.fromEffectRepeat(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const next = now - (now % 1_000) + 1_000
      yield* Effect.sleep(next - now)

      return next
    }),
  ),
)

/**
 * Ported from `@dshfiles/optmem-core` (`src/redaction.ts`): the same credential shapes, bearer prefix and
 * `key=value` assignment rule, so a note, a search snippet and a digest never carry a secret the prototype caught.
 * Labels stay stable because a stored note records them (`[REDACTED:api-key]`).
 */
const secretPatterns: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: 'private-key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { label: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { label: 'api-key', pattern: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g },
  { label: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g },
  { label: 'slack-token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { label: 'aws-key', pattern: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'google-key', pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { label: 'gitlab-token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { label: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
]

/**
 * The kinds of credential whose own shape shows in `text` (`private-key`, `github-token`…), each once. Unlike `redactText`
 * it leaves out the `password: …` assignments and codes, which ordinary source and documentation are full of: a caller
 * refuses on what this finds, it does not rewrite.
 */
export const credentialKindsIn = (text: string): ReadonlyArray<string> =>
  secretPatterns.filter(({ pattern }) => text.search(pattern) >= 0).map(({ label }) => label)

const bearerPattern = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g
const assignmentPattern =
  /\b((?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret)["']?\s*[:=]\s*)(["']?)([^\s"',;]{4,})\2/gi

/** Tokenized URLs (`?token=…`, `&key=…`) would otherwise survive as a query string. */
const tokenizedUrlPattern = /([?&#](?:token|access_token|key|api_key|auth|sig|signature)=)[^\s&#"')]+/gi

/**
 * A one-time or verification code named by its label (`verification code 123456`, `one-time code: ABCD-1234`, `code:
 * ABCD-1234`). The label is the anchor: a bare number (`#1234`, `PR 1234`, `pull/1234`) is never a code.
 */
const verificationCodePattern =
  /\b((?:(?:verification|one[- ]?time|device|login|sign[- ]?in|authentication|confirmation|security|recovery|access)\s+(?:code|pin)|(?:code|pin)\s*[:=：])\s*(?:(?:is|[:=：])\s*)?)([A-Za-z0-9]{4,12}(?:-[A-Za-z0-9]{2,8})?|\d{4,12})\b/gi

const escapeRegExp = (literal: string): string => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export interface RedactionResult {
  readonly text: string
  readonly count: number
}

/** Literals shorter than this would redact ordinary words. */
const minRedactionLiteralLength = 6

/**
 * Redacts caller-supplied literals, known credential shapes, bearer tokens, `key=value` assignments and tokenized
 * URLs, and reports how many matches it replaced. Counts are kept so a stored note can say it was redacted.
 */
export const redactText = (text: string, literals: readonly string[] = []): RedactionResult => {
  let count = 0
  const replace = (label: string) => (): string => {
    count++
    return `[REDACTED:${label}]`
  }
  let result = text
  for (const literal of literals) {
    if (literal.length < minRedactionLiteralLength) continue
    result = result.replace(new RegExp(escapeRegExp(literal), 'g'), replace('secret'))
  }
  for (const { label, pattern } of secretPatterns) result = result.replace(pattern, replace(label))
  result = result.replace(bearerPattern, (_match, prefix: string) => {
    count++
    return `${prefix}[REDACTED:bearer]`
  })
  result = result.replace(assignmentPattern, (match, key: string, quote: string, value: string) => {
    if (value.startsWith('[REDACTED:')) return match
    count++
    return `${key}${quote}[REDACTED:secret]${quote}`
  })
  result = result.replace(tokenizedUrlPattern, (_match, prefix: string) => {
    count++
    return `${prefix}[REDACTED]`
  })
  result = result.replace(verificationCodePattern, (match, prefix: string, value: string) => {
    if (value.startsWith('[REDACTED:')) return match
    count++
    return `${prefix}[REDACTED:verification-code]`
  })
  return { text: result, count }
}
