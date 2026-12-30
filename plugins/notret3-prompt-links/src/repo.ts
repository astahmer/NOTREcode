/* oxlint-disable antislop/no-export-bag -- one repository-identity vocabulary: URL/owner-name normalization, the git-config parser and a project folder's remotes */
import { Effect, FileSystem, Option, type Path } from 'effect'

/**
 * Repository identity for prompt links: `owner/name` on GitHub or any git remote URL (`git@host:owner/name.git`,
 * `https://host/owner/name`, `ssh://git@host/owner/name`), compared as `host/owner/name` in lowercase. A project's
 * identities come from the git config of its checkout (`.git/config`, a worktree's git dir, or a jj repository's
 * colocated git store); a project no remote config names matches nothing.
 */

const SCP_LIKE = /^(?:(?<user>[^@/\s]+)@)?(?<host>[^:/\s]+):(?<path>[^/\s].*)$/u
const REMOTE_SCHEMES = new Set(['http:', 'https:', 'git:', 'ssh:', 'git+ssh:', 'ssh+git:'])

/** `host/owner/name`, lowercase, without a trailing `.git` or slash; `null` when the value is not a repository. */
export const repoIdentity = (value: string): string | null => {
  const trimmed = value.trim()
  if (trimmed === '') return null
  let host = ''
  let remotePath = ''
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(trimmed)) {
    if (!URL.canParse(trimmed)) return null
    const url = new URL(trimmed)
    if (!REMOTE_SCHEMES.has(url.protocol.toLowerCase()) || url.hostname === '') return null
    host = url.hostname
    remotePath = url.pathname
  } else {
    const scp = SCP_LIKE.exec(trimmed)?.groups
    if (scp?.host === undefined || scp.path === undefined) return null
    host = scp.host
    remotePath = scp.path
  }
  const path = remotePath
    .replace(/\.git\/?$/u, '')
    .replace(/^\/+|\/+$/gu, '')
    .toLowerCase()
  const segments = path.split('/').filter(segment => segment !== '')
  if (host === '' || segments.length < 2) return null
  return `${host.toLowerCase()}/${segments.join('/')}`
}

/** The repository a link’s `repo` parameter names: `owner/name` means GitHub, any URL keeps its host. */
export const repoIdentityOfParam = (repo: string): string | null => {
  const trimmed = repo.trim()
  if (trimmed === '') return null
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(trimmed) && !trimmed.startsWith('-')) return repoIdentity(`https://github.com/${trimmed}`)
  return repoIdentity(trimmed)
}

/** The `url` values of every `[remote "…"]` section in one git config text, in file order. */
export const remoteUrlsOfConfig = (text: string): ReadonlyArray<string> => {
  const urls: Array<string> = []
  let remote = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) {
      remote = /^\[remote\s+"[^"]*"\]/iu.test(line)
      continue
    }
    if (!remote) continue
    const at = line.indexOf('=')
    if (at < 0 || line.slice(0, at).trim().toLowerCase() !== 'url') continue
    const url = line.slice(at + 1).trim()
    if (url !== '') urls.push(url)
  }
  return urls
}

const readText = (fs: FileSystem.FileSystem, file: string) => Effect.map(Effect.option(fs.readFileString(file)), Option.getOrUndefined)

const resolveDir = (path: Path.Path, base: string, value: string): string =>
  value.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(value) ? value : path.resolve(base, value)

/** The config files a project folder's checkout uses for remotes: git's config (worktree-aware) and jj's git store. */
const configFiles = Effect.fn('prompt links config files')(function* (fs: FileSystem.FileSystem, path: Path.Path, folder: string) {
  const files = new Set<string>()
  const git = path.join(folder, '.git')
  const gitInfo = yield* Effect.option(fs.stat(git))
  if (Option.isSome(gitInfo)) {
    if (gitInfo.value.type === 'Directory') files.add(path.join(git, 'config'))
    else {
      const pointer = yield* readText(fs, git)
      const gitDir = pointer === undefined ? undefined : /^gitdir:\s*(.+)$/mu.exec(pointer)?.[1]?.trim()
      if (gitDir !== undefined) {
        const resolved = resolveDir(path, folder, gitDir)
        const common = yield* readText(fs, path.join(resolved, 'commondir'))
        if (common !== undefined && common.trim() !== '') files.add(path.join(resolveDir(path, resolved, common.trim()), 'config'))
        else files.add(path.join(resolved, 'config'))
      }
    }
  }
  const jjPointer = path.join(folder, '.jj', 'repo')
  const jjInfo = yield* Effect.option(fs.stat(jjPointer))
  if (Option.isSome(jjInfo)) {
    const repoDir =
      jjInfo.value.type === 'Directory'
        ? jjPointer
        : yield* Effect.map(readText(fs, jjPointer), text =>
            text === undefined || text.trim() === '' ? undefined : resolveDir(path, path.dirname(jjPointer), text.trim()),
          )
    if (repoDir !== undefined) files.add(path.join(repoDir, 'store', 'git', 'config'))
  }

  return [...files]
})

/** Every repository identity a project folder’s remotes name. Read-only and best effort: unreadable files give none. */
export const projectRepoIdentities = (fs: FileSystem.FileSystem, path: Path.Path, folder: string): Effect.Effect<ReadonlyArray<string>> =>
  Effect.map(
    Effect.flatMap(configFiles(fs, path, folder), files => Effect.forEach(files, file => readText(fs, file), { concurrency: 4 })),
    texts => {
      const identities = new Set<string>()
      for (const text of texts) {
        if (text === undefined) continue
        for (const url of remoteUrlsOfConfig(text)) {
          const identity = repoIdentity(url)
          if (identity !== null) identities.add(identity)
        }
      }
      return [...identities]
    },
  )
