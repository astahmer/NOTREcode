import { treeRule } from '../rule.ts'

/** What one source says of the change streams kept answers follow, by operation constant. */
export interface FollowedWatches {
  /** Named as the `changes` of a followed read. */
  readonly followed: ReadonlyArray<string>
  /** Said to follow, with `following(…)`. */
  readonly said: ReadonlyArray<string>
  /** Read through the shared hub, which passes no such word on. */
  readonly shared: ReadonlyArray<string>
  /** Subscriptions, by id, that do not say what a swap of the plugins does to them. */
  readonly undecided: ReadonlyArray<string>
}

const names = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map(match => match[1] ?? match[2] ?? '')

const undecidedIn = (text: string) =>
  [...text.matchAll(/\bdefineOperation\(\{\n([^]*?)\n\}\)/gu)].flatMap(([, body = '']) =>
    /\bkind: 'subscription'/u.test(body) && !/\bonGenerationChange:/u.test(body) ? names(body, /\bid: '([^']+)'/gu).slice(0, 1) : [],
  )

/**
 * An answer kept until its change stream speaks is dropped once more when the server says it hears the changes
 * (`following` of `@notrecode/kernel/following`). A stream that never says so loses the change made between the first read
 * and its own start, and the page shows the old answer until the next one.
 */
export const followedWatches = treeRule({
  id: 'followed-watches',
  reads: path => /^(?:apps|packages|plugins)\/[^/]+\/src\/.*\.ts$/u.test(path) && !path.endsWith('.gen.ts'),
  scan: ({ text }): FollowedWatches | undefined => {
    const found = {
      followed: text.includes('web-plugin/followed-reads') ? names(text, /\bchanges:\s*(?:(?:\w+\.)*(\w+)\.id\b|'([^']+)')/gu) : [],
      said: names(text, /\bfollowing\((\w+)\)/gu),
      shared: names(text, /\bconst (\w+) = defineOperation\(\{(?:(?!defineOperation)[^])*?\bfanout: true/gu),
      undecided: undecidedIn(text),
    }

    return Object.values(found).every(each => each.length === 0) ? undefined : found
  },
})

/** The followed streams that would lose a change, with the file that follows each. */
export const silentWatches = (facts: ReadonlyMap<string, FollowedWatches>) => {
  const all = [...facts.values()]
  const said = new Set(all.flatMap(each => each.said))
  const shared = new Set(all.flatMap(each => each.shared))

  return [...facts].flatMap(([file, { followed }]) =>
    [...new Set(followed)].flatMap(watch => {
      if (shared.has(watch)) return [{ file, watch, why: 'is shared through the hub (`fanout`), so no page hears that it follows: take `fanout` off' }]
      return said.has(watch)
        ? []
        : [{ file, watch, why: 'never says that it follows: run `following(…)` from @notrecode/kernel/following once it hears every change' }]
    }),
  )
}

/**
 * The subscriptions written before a watch had to say what a swap of the plugins (a settings write, a reload) does to
 * it. This list may only get shorter: decide one, then delete it here. Never add one.
 */
const leftToDecide: ReadonlySet<string> = new Set([
  'agent.events',
  'annotations.watch',
  'config.changes',
  'delegation.subagentsWatch',
  'federation.agents.remote.events',
  'federation.events.watch',
  'fleet.exec',
  'fleet.watch',
  'fs.watch',
  'notreui.closed.watch',
  'pairing.watch',
  'peers.events.watch',
  'peers.thread.watch',
  'peers.watch',
  'plans.watch',
  'processes.follow',
  'processes.watch',
  'runs.watch',
  'runs.watchLifecycle',
  'serve.hot',
  'server.session',
  'sessions.dshWatch',
  'spaces.watch',
  'terminal.follow',
  'threads.countsChanges',
  'threads.countsWatch',
  'triggers.run',
  'triggers.source',
  'triggers.watch',
  'tui.offers',
  'viewer.watch',
  'web.serverTurns',
  'webmcp.offers',
  'workstream.asks.watch',
])

/** The subscriptions nobody decided on beyond the list, and the entries of the list that are done. */
export const undecidedWatches = (facts: ReadonlyMap<string, FollowedWatches>, left: ReadonlySet<string> = leftToDecide) => {
  const undecided = [...facts].flatMap(([file, found]) => found.undecided.map(watch => ({ file, watch })))
  const open = new Set(undecided.map(({ watch }) => watch))

  return [
    ...undecided
      .filter(({ watch }) => !left.has(watch))
      .map(({ file, watch }) => ({
        file,
        watch,
        why: "does not say what happens when the plugins are replaced: `onGenerationChange: 'restart'` starts it over on the new ones (its changes travel inside its plugin), 'keep' leaves it on the old ones",
      })),
    ...[...left]
      .filter(watch => !open.has(watch))
      .map(watch => ({ file: 'tooling/tree-rules/rules/followed-watches.ts', watch, why: 'is decided or gone: delete it from `leftToDecide`' })),
  ]
}
