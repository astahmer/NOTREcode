/** The host and project path of a remote URL, in every form jj and git accept: scp-like, `ssh://` and `https://`. */
const parse = (url: string): { readonly host: string; readonly path: string } | undefined => {
  const rest = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
  const match = /^(?:[^@/]+@)?([^:/]+)(?::\d+)?[:/](.+)$/u.exec(rest)
  const host = match?.[1]?.toLowerCase() ?? ''
  const path = (match?.[2] ?? '')
    .replace(/^\/+/u, '')
    .replace(/\.git$/u, '')
    .replace(/\/+$/u, '')
  return host.length > 0 && path.length > 0 ? { host, path } : undefined
}

/** The remotes a git `config` file names with their first URL, in file order. */
const inConfig = (config: string): ReadonlyArray<{ readonly name: string; readonly url: string }> => {
  const remotes = new Map<string, string>()
  let section = ''
  for (const line of config.split(/\r?\n/u)) {
    const head = /^\s*\[(.*)\]\s*$/u.exec(line)
    if (head !== null) {
      section = /^remote\s+"(.+)"$/u.exec(head[1] ?? '')?.[1] ?? ''
      continue
    }
    const url = /^\s*url\s*=\s*(.+?)\s*$/u.exec(line)?.[1]
    if (section !== '' && url !== undefined && !remotes.has(section)) remotes.set(section, url)
  }
  return [...remotes].map(([name, url]) => ({ name, url }))
}

/**
 * The fetch URL of `origin` in the output of `jj git remote list`, or undefined without that remote. jj appends
 * ` (push: <url>)` when the push URL differs; that suffix is no part of the address to read from.
 */
const originInJjList = (output: string): string | undefined =>
  output
    .split(/\r?\n/u)
    .find(line => line.startsWith('origin '))
    ?.slice('origin '.length)
    .replace(/ \(push: .*\)\s*$/u, '')
    .trim()

/** What a git remote URL, a repository's `config` file and jj's remote list say, read without running a command. */
export const GitRemote = { parse, inConfig, originInJjList }
