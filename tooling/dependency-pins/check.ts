/**
 * Every dependency notrecode installs names one release: a `^`, `~`, `latest` or `*` lets two installs of the same
 * lockfile-free checkout resolve different code, and an upgrade lands without a revision that says so (owner,
 * 2026-12-19: "keep pinning versions tho ofc (dont use "latest" and no "^")"). `saveExact` only covers `pnpm add`; a
 * hand edit or a copied manifest slips past it, so this reads the specs themselves.
 *
 * `peerDependencies` are left out: a peer is the range a package accepts from its host, not a release anyone installs.
 */

/** `1.2.3`, `2.0.0-beta.87`, `7.1.0-beta.tsrs4`, `1.0.0+build.5`. */
const exactRelease = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

/** A tarball URL fixed to one commit, as the Effect UI snapshot is: `https://pkg.pr.new/…/@effect/ui@4d6d7ec`. */
const commitUrl = /^https:\/\/\S+@[0-9a-f]{7,40}$/u

/** `npm:other-name@1.2.3`: an alias still installs one release. */
const exactAlias = /^npm:(?:@[^/@\s]+\/)?[^/@\s]+@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u

/** Protocols that resolve inside this checkout or through the catalog, which this check reads on its own. */
const localProtocols = ['catalog:', 'workspace:', 'link:', 'file:'] as const

const installedFields = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

/** A catalog entry is a release itself; a manifest may also defer to the catalog or the workspace. */
const namesOneRelease = (spec: string): boolean => exactRelease.test(spec) || commitUrl.test(spec) || exactAlias.test(spec)

const isPinned = (spec: string): boolean => localProtocols.some(protocol => spec.startsWith(protocol)) || namesOneRelease(spec)

interface UnpinnedSpec {
  /** The manifest path relative to the root, or `pnpm-workspace.yaml` for a catalog entry. */
  readonly file: string
  /** `dependencies`, `devDependencies`, `optionalDependencies` or `catalog`. */
  readonly field: string
  readonly name: string
  readonly spec: string
}

type DependencyMap = { readonly [name: string]: string } | undefined

interface ManifestDependencies {
  readonly file: string
  readonly dependencies?: DependencyMap
  readonly devDependencies?: DependencyMap
  readonly optionalDependencies?: DependencyMap
}

/** The `catalog:` block of pnpm-workspace.yaml, one `name: spec` per line; comments and quotes are dropped. */
const catalogEntries = (yaml: string): ReadonlyArray<{ readonly name: string; readonly spec: string }> => {
  const lines = yaml.split('\n')
  const start = lines.findIndex(line => line.trimEnd() === 'catalog:')
  if (start === -1) return []
  const entries: Array<{ readonly name: string; readonly spec: string }> = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue
    if (!/^\s/u.test(line)) break
    const match = /^\s+['"]?([^'":\s]+)['"]?:\s*['"]?([^'"#\s]+)['"]?/u.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) entries.push({ name: match[1], spec: match[2] })
  }
  return entries
}

const unpinned = (input: { readonly manifests: ReadonlyArray<ManifestDependencies>; readonly workspaceYaml: string }): ReadonlyArray<UnpinnedSpec> => [
  ...catalogEntries(input.workspaceYaml)
    .filter(entry => !namesOneRelease(entry.spec))
    .map(entry => ({ file: 'pnpm-workspace.yaml', field: 'catalog', name: entry.name, spec: entry.spec })),
  ...input.manifests.flatMap(manifest =>
    installedFields.flatMap(field =>
      Object.entries(manifest[field] ?? {})
        .filter(([, spec]) => !isPinned(spec))
        .map(([name, spec]) => ({ file: manifest.file, field, name, spec })),
    ),
  ),
]

export class DependencyPins {
  static readonly isPinned = isPinned
  static readonly catalogEntries = catalogEntries
  static readonly unpinned = unpinned
}
