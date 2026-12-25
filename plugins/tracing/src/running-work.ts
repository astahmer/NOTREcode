import { Option, type Tracer } from 'effect'

/** A piece of work and the time it held the server's one thread itself; waiting is not in it. */
export interface WorkTime {
  readonly name: string
  /** The operation or named span a database statement was sent by; `null` for anything else, and where none is known. */
  readonly caller: string | null
  readonly ms: number
  /** How many calls or statements of this name ran, and the time of the longest: many short ones let other work in between. */
  readonly times: number
  readonly longestMs: number
}

/** What a fiber answers when it stops running for now, or for good. Effect exports the symbol under this key only. */
const yielded = Symbol.for('effect/Effect/Yield')

const statementOf = (span: Tracer.AnySpan) => (span._tag === 'Span' ? span.attributes.get('db.query.text') : undefined)

/** The nearest span around a statement that is not the database's own. */
const callerOf = (span: Tracer.AnySpan) => {
  let parent = span._tag === 'Span' ? Option.getOrUndefined(span.parent) : undefined
  while (parent?._tag === 'Span' && (parent.name.startsWith('sql.') || statementOf(parent) !== undefined)) parent = Option.getOrUndefined(parent.parent)
  return parent?._tag === 'Span' ? parent.name : null
}

const shortStatement = (statement: string) => statement.replaceAll(/\s+/gu, ' ').trim().slice(0, 200)

/** The text of a statement, never its values: those are bound apart from it. */
const nameOf = (span: Tracer.AnySpan) => {
  const statement = statementOf(span)
  if (typeof statement === 'string') return { name: shortStatement(statement), caller: callerOf(span) }
  return { name: span._tag === 'Span' ? span.name : 'work of another process', caller: null }
}

/**
 * Which span the server's one thread is running, and for how long, measured where Effect runs each step of a fiber.
 * A span's own start and end cannot say this: they hold the time it waited for others too. The clock is read only when
 * the span changes or a fiber stops, so a long calculation costs nothing extra.
 */
export const makeRunningWork = (now: () => number) => {
  let current: Tracer.AnySpan | undefined
  let since = now()
  let times = new Map<Tracer.AnySpan, number>()
  let untraced: Array<{ readonly name: string; readonly caller: string; readonly ms: number }> = []

  const change = (next: Tracer.AnySpan | undefined) => {
    const at = now()
    if (current !== undefined) times.set(current, (times.get(current) ?? 0) + at - since)
    current = next
    since = at
  }

  const context: NonNullable<Tracer.Tracer['context']> = (primitive, fiber) => {
    const span = fiber.cache.span
    if (span !== current) change(span)
    const result = primitive['~effect/Effect/evaluate'](fiber)
    // What runs next may be no fiber of ours: its time must not count for this span.
    if (Object.is(result, yielded)) change(undefined)
    return result
  }

  /**
   * A statement that just ran. Work started before tracing was there, like the copy of the write log, has no span this
   * hears of, so its statements are named here; one inside a traced step is counted there already.
   */
  const statement = (sql: string, ms: number, caller: () => string) => {
    if (current === undefined && ms >= 1) untraced.push({ name: shortStatement(sql), caller: caller(), ms })
  }

  /** The work since the last call, longest first, the same name counted once. */
  const take = (): ReadonlyArray<WorkTime> => {
    change(current)
    const byName = new Map<string, WorkTime>()
    const pieces = [...[...times].map(([span, ms]) => ({ ...nameOf(span), ms })), ...untraced]
    for (const { ms, ...named } of pieces) {
      const key = `${named.caller ?? ''}\n${named.name}`
      const before = byName.get(key) ?? { ms: 0, times: 0, longestMs: 0 }
      byName.set(key, { ...named, ms: before.ms + ms, times: before.times + 1, longestMs: Math.max(before.longestMs, ms) })
    }
    times = new Map()
    untraced = []

    return [...byName.values()].toSorted((left, right) => right.ms - left.ms)
  }

  /** Forgets the work since the last call: the usual case, so it names nothing. */
  const clear = () => {
    change(current)
    if (times.size > 0) times = new Map()
    if (untraced.length > 0) untraced = []
  }

  return { context, statement, take, clear }
}
