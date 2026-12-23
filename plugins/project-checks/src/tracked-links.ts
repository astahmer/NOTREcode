import { Effect, FileSystem, Path } from 'effect'

/** Every tracked symlink and the checkout path it points at; `undefined` for one that leaves the checkout. */
export type Links = ReadonlyMap<string, string | undefined>

/** Where each of a checkout's tracked symlinks points: this repository has one, `.agents/skills`. */
const read = Effect.fn('tracked links read')(function* (input: { readonly cwd: string; readonly tracked: Iterable<string> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const links = yield* Effect.forEach(
    input.tracked,
    link =>
      Effect.map(fs.readLink(path.join(input.cwd, link)), to => {
        const target = path.join(path.dirname(link), to)
        const leaves = path.isAbsolute(to) || target === '..' || target.startsWith('../')
        return [link, leaves ? undefined : target.replace(/(?<=.)\/$/u, '')] as const
      }),
    { concurrency: 8 },
  )

  return new Map<string, string | undefined>(links)
})

/**
 * The tracked paths behind the ones a test named. The VCS tracks a symlink and its target, never a path through it, so
 * `.agents/skills/x/SKILL.md` as named is a file no tree holds and no change names. `followed` names every link on the way,
 * an input of its own; `undefined` when one leaves the checkout or loops.
 */
const behind = (links: Links, named: ReadonlyArray<string>) => {
  const followed = new Set<string>()
  const paths: Array<string> = []
  const on = (path: string) => [...links.keys()].find(link => path === link || path.startsWith(`${link}/`))
  for (const name of named) {
    let path = name
    let hops = 0
    for (let link = on(path); link !== undefined; link = on(path)) {
      const target = links.get(link)
      if (target === undefined || ++hops > links.size) return undefined
      followed.add(link)
      const rest = path.slice(link.length)
      path = target === '.' ? rest.slice(1) || '.' : `${target}${rest}`
    }
    paths.push(path)
  }

  return { paths, followed: [...followed] }
}

/** The one reading of tracked symlinks, for the selector (`test-select.ts`) and the result cache's keys (`tooling/cache/closure.ts`). */
export class TrackedLinks {
  static readonly read = read
  static readonly behind = behind
}
