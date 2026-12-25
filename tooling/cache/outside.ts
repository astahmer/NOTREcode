import { Effect, FileSystem, Option } from 'effect'

/**
 * What a test that only asks about a path outside the checkout can learn there: whether anything is, and a file's mode,
 * size and time. Spelled as the recorder spells it when the test asks (`stateOutside` in `tooling/vitest/trace-reads.ts`).
 */
export type Outside = (path: string) => Effect.Effect<string>

/** One reader per look at the checkout: it remembers its answers, so a run asks a fresh one afterwards. */
export const outsideIn = Effect.fn('cache outside reader')(function* () {
  const fs = yield* FileSystem.FileSystem
  const seen = new Map<string, string>()
  const outside: Outside = Effect.fn('cache outside state')(function* (path: string) {
    const known = seen.get(path)
    if (known !== undefined) return known
    const [link, info] = yield* Effect.all([Effect.option(fs.readLink(path)), Effect.option(fs.stat(path))])
    const there = Option.match(info, {
      onNone: () => 'absent',
      onSome: found =>
        found.type === 'Directory'
          ? 'folder'
          : `file ${found.mode} ${found.size} ${Option.match(found.mtime, { onNone: () => 0, onSome: at => at.getTime() })}`,
    })
    const state = Option.match(link, { onNone: () => there, onSome: target => `-> ${target} ${there}` })
    seen.set(path, state)

    return state
  })

  return outside
})
