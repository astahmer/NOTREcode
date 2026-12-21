import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { shellGuard, shellRun } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'
import { shellSegmentsOf } from './shell-segments.ts'

/**
 * On 2026-12-20 an agent's disk cleanup ran `rm -rf ~/.notrecode/artifacts`, taking it for a cache: 1,900 artifact blobs
 * whose catalog rows stayed behind were gone, with no other copy. A shell command that removes or moves the installation
 * home, or one of its stores that nothing rebuilds, is refused before it spawns. Only the command line is read: a script
 * file it runs is not.
 */

const liveStores = ['artifacts', 'data', 'backups', 'secrets', 'ai-accounts'] as const

const irreplaceable = {
  artifacts: 'its content-addressed blobs are the only copy the artifact rows point at',
  data: 'the database holds every thread, run and message',
  backups: 'the backups are the rollback copy',
  secrets: 'the secrets have no other copy',
  'ai-accounts': 'the signed-in accounts have no other copy',
} satisfies Record<(typeof liveStores)[number], string>

type Store = (typeof liveStores)[number] | 'home'

const wrappers = new Set(['sudo', 'command', 'exec', 'env', 'time', 'nohup'])
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/u
const removers = new Set(['rm', 'rmdir', 'unlink', 'trash', 'srm', 'mv'])
const glob = /[*?[]/u
const programOf = (token: string): string => token.split('/').at(-1) ?? token

const normalized = (absolute: string): string => {
  const parts: Array<string> = []
  for (const part of absolute.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** A word as the absolute path the shell would hand the command, or `undefined` when the line alone cannot tell. */
const absoluteOf = (word: string, context: { readonly home: string; readonly userHome: string; readonly cwd: string | undefined }) => {
  const expansions: ReadonlyArray<readonly [string, string]> = [
    ['${NOTRECODE_HOME}', context.home],
    ['$NOTRECODE_HOME', context.home],
    ['${HOME}', context.userHome],
    ['$HOME', context.userHome],
    ['~', context.userHome],
  ]
  for (const [prefix, value] of expansions) {
    if (word === prefix || word.startsWith(`${prefix}/`)) return normalized(`${value}${word.slice(prefix.length)}`)
  }
  if (word.startsWith('/')) return normalized(word)
  if (word.startsWith('$') || context.cwd === undefined) return undefined
  return normalized(`${context.cwd}/${word}`)
}

const within = (path: string, parent: string) => path === parent || path.startsWith(`${parent}/`)

/** The store a removed path takes with it: the path is the store, inside it, or a folder holding it. */
const storeHit = (target: string, home: string): Store | undefined => {
  const prefix = glob.test(target) ? target.slice(0, target.search(glob)).replace(/\/[^/]*$/u, '') || '/' : undefined
  const path = prefix ?? target
  for (const store of liveStores) {
    const root = `${home}/${store}`
    if (within(path, root)) return store
    if (prefix === undefined && within(root, path) && path !== home) return store
  }
  return within(home, path) ? 'home' : undefined
}

/** The paths one segment removes or moves away: `rm`/`mv` operands, `find <start>… -delete` start points. */
const removedWordsOf = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  const [program, ...rest] = words
  if (program === undefined) return []
  const name = programOf(program)
  if (name === 'find') {
    const deletes =
      rest.includes('-delete') || rest.some((word, index) => (word === '-exec' || word === '-execdir') && programOf(rest[index + 1] ?? '') === 'rm')
    return deletes
      ? rest.slice(
          0,
          Math.max(
            0,
            rest.findIndex(word => /^[-(!]/u.test(word)),
          ),
        )
      : []
  }
  if (!removers.has(name)) return []
  const ended = rest.indexOf('--')
  const operands =
    ended < 0 ? rest.filter(word => !word.startsWith('-')) : [...rest.slice(0, ended).filter(word => !word.startsWith('-')), ...rest.slice(ended + 1)]
  return name === 'mv' ? operands.slice(0, -1) : operands
}

const commandWords = (words: ReadonlyArray<string>): ReadonlyArray<string> => {
  const tokens = [...words]
  while (tokens.length > 0) {
    const first = tokens[0] ?? ''
    if (first === 'nice' && tokens[1] === '-n') tokens.splice(0, 3)
    else if (first === 'timeout') tokens.splice(0, 2)
    else if (wrappers.has(first) || first === 'nice' || assignment.test(first)) tokens.shift()
    else break
  }
  return tokens
}

/** The first segment that removes the installation home or one of its irreplaceable stores, and which store it takes. */
export const liveStoreRemovalOf = (input: {
  readonly command: string
  readonly home: string
  readonly userHome: string
  readonly cwd?: string | undefined
}): { readonly segment: string; readonly store: Store } | undefined => {
  const home = normalized(input.home)
  let cwd = input.cwd === undefined || !input.cwd.startsWith('/') ? undefined : normalized(input.cwd)
  for (const { segment, words } of shellSegmentsOf(input.command)) {
    const tokens = commandWords(words)
    if (tokens[0] === 'cd' || tokens[0] === 'pushd') {
      const target = tokens[1]
      cwd = target === undefined ? input.userHome : absoluteOf(target, { home, userHome: input.userHome, cwd })
      continue
    }
    for (const word of removedWordsOf(tokens)) {
      const target = absoluteOf(word, { home, userHome: input.userHome, cwd })
      const store = target === undefined ? undefined : storeHit(target, home)
      if (store !== undefined) return { segment: segment.slice(0, 120), store }
    }
  }
  return undefined
}

const refusal = (removal: { readonly segment: string; readonly store: Store }) =>
  removal.store === 'home'
    ? `\`${removal.segment}\` removes the NOTREcode installation home, whose stores nothing rebuilds.`
    : `\`${removal.segment}\` removes the live \`${removal.store}\` store of this installation: ${irreplaceable[removal.store]}. Only \`cache\` under the home is rebuilt on demand.`

const hint = 'Free space through the owning operation (`notre artifacts prune`, `notre leftovers`, `notre disk`), or ask the owner to remove it by hand.'

const verdictOf = (options: { readonly home: string; readonly userHome: string }, command: string, cwd: string | undefined) => {
  const removal = liveStoreRemovalOf({ command, cwd, ...options })
  return Effect.succeed(removal === undefined ? Verdict.allow : Verdict.deny(`${refusal(removal)} ${hint}`))
}

/** On `shell.run` and on `shell.guard`, the hook a launched Claude Code or Codex session runs before its own shell tool. */
export const liveStoreGuardContributions = (options: { readonly home: string; readonly userHome: string }) => [
  whenLoaded(contribute(shellRun).admit({ name: 'live-store-guard', guard: input => verdictOf(options, input.command, undefined) })),
  whenLoaded(
    contribute(shellGuard).admit({
      name: 'live-store-guard',
      guard: input => (input._tag === 'Claim' ? verdictOf(options, input.command, input.cwd) : Effect.succeed(Verdict.allow)),
    }),
  ),
]
