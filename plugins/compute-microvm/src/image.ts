import { Shell } from '@notrecode/compute/shell'
import type { ImageFile, ImageRecipe } from './contracts.ts'

const q = Shell.quote

/** System directories first: the build uses the host's own coreutils, whatever a login PATH puts ahead of them. */
const systemPath = 'PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"'

/** Bumped when the image layout below changes, so old cache entries are not reused for a different layout. */
const layoutVersion = 1

/** `notre worker join <url> …` (what the guest init runs) → the bundled worker's `--url <url> …`. */
const notreWrapper = '#!/bin/sh\nshift 2\nurl=$1\nshift\nexec /opt/notrecode/node /opt/notrecode/worker.mjs --url "$url" "$@"\n'

const tools = ['busybox', 'node', 'mke2fs', 'ldd'] as const

/**
 * Read-only: where busybox, Node and mke2fs are on the build host, and the sha256 of busybox, Node and every shared
 * library `ldd` lists for them (what the image will contain). Prints `key=value` lines; always exits 0.
 */
const inspect = (input: { readonly recipe: ImageRecipe; readonly mke2fs: string | undefined }) =>
  [
    systemPath,
    ...tools.map(tool => {
      const configured = { busybox: input.recipe.busybox, node: input.recipe.node, mke2fs: input.mke2fs, ldd: undefined }[tool]
      return configured === undefined
        ? `t_${tool}=$(command -v ${tool} 2>/dev/null)`
        : `t_${tool}=''; if [ -x ${q(configured)} ]; then t_${tool}=${q(configured)}; fi`
    }),
    `printf '${tools.map(tool => `${tool}=%s\\n`).join('')}' ${tools.map(tool => `"$t_${tool}"`).join(' ')}`,
    'if command -v sha256sum >/dev/null 2>&1; then sum() { sha256sum "$@"; }; else sum() { shasum -a 256 "$@"; }; fi',
    'libs() { if [ -n "$t_ldd" ]; then "$t_ldd" "$1" 2>/dev/null | grep -oE "/[^ ]+[.]so[^ ]*" | sort -u; fi; }',
    'for tool in busybox node; do eval "file=\\$t_$tool"; if [ -n "$file" ]; then printf "%s_sha=%s\\n" "$tool" "$( { sum "$file"; for lib in $(libs "$file"); do sum "$lib"; done; } | cut -d " " -f 1 | sum | cut -d " " -f 1)"; fi; done',
    'if [ -n "$t_mke2fs" ]; then printf "mke2fs_version=%s\\n" "$("$t_mke2fs" -V 2>&1 | head -n 1 | tr -d "\\n")"; fi',
    'exit 0',
  ].join('\n')

interface Inspected {
  readonly busybox: string | undefined
  readonly node: string | undefined
  readonly mke2fs: string | undefined
  readonly ldd: string | undefined
  readonly busyboxSha: string | undefined
  readonly nodeSha: string | undefined
  readonly mke2fsVersion: string | undefined
}

const parseInspect = (stdout: string): Inspected => {
  const values = new Map(
    stdout
      .split('\n')
      .filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()] as const),
  )
  const found = (key: string) => {
    const value = values.get(key) ?? ''
    return value.startsWith('/') ? value : undefined
  }
  const text = (key: string) => (values.get(key) ?? '') || undefined
  return {
    busybox: found('busybox'),
    node: found('node'),
    mke2fs: found('mke2fs'),
    ldd: found('ldd'),
    busyboxSha: text('busybox_sha'),
    nodeSha: text('node_sha'),
    mke2fsVersion: text('mke2fs_version'),
  }
}

/** What is missing on the build host, each phrased as the thing to provide. */
const missing = (inspected: Inspected) => [
  ...(inspected.busybox === undefined ? ['busybox (a static busybox, or recipe.busybox)'] : []),
  ...(inspected.node === undefined ? ['Node 22+ (node on PATH, or recipe.node)'] : []),
  ...(inspected.mke2fs === undefined ? ['mke2fs 1.47+ (e2fsprogs; or the machine’s buildTools.mke2fs)'] : []),
]

/**
 * The canonical description of every input, hashed into the cache key: the recipe with its defaults, the content of
 * what the builder copies and the mke2fs that writes the filesystem.
 */
const keyMaterial = (input: { readonly recipe: ImageRecipe; readonly inspected: Inspected; readonly workerSha: string; readonly initSha: string }) =>
  JSON.stringify({
    layoutVersion,
    sizeMb: input.recipe.sizeMb ?? 512,
    files: (input.recipe.files ?? []).map(file => [file.path, file.content, file.executable === true]),
    worker: input.workerSha,
    init: input.initSha,
    wrapper: notreWrapper,
    busybox: input.inspected.busyboxSha ?? '',
    node: input.inspected.nodeSha ?? '',
    mke2fs: input.inspected.mke2fsVersion ?? '',
  })

/** A UUID-shaped value from the hash: the filesystem UUID and directory hash seed, so they repeat too. */
const uuidOf = (hash: string) => `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`

/** Prints `found=yes` and the image's sha256 when `<images>/<hash>.ext4` exists. */
const lookup = (input: { readonly homeRoot: string; readonly hash: string }) =>
  [
    systemPath,
    `image=${q(`${input.homeRoot}/images/${input.hash}.ext4`)}`,
    'if [ -f "$image" ]; then',
    '  if command -v sha256sum >/dev/null 2>&1; then sha=$(sha256sum "$image" | cut -d " " -f 1); else sha=$(shasum -a 256 "$image" | cut -d " " -f 1); fi',
    `  printf 'found=yes\\npath=%s/%s\\nsha=%s\\n' "$(cd ${q(`${input.homeRoot}/images`)} && pwd)" ${q(`${input.hash}.ext4`)} "$sha"`,
    'fi',
    'exit 0',
  ].join('\n')

const writeFile = (file: ImageFile) => [
  `/bin/mkdir -p "$r"${q(file.path.slice(0, file.path.lastIndexOf('/')) || '/')}`,
  `printf '%s' ${q(file.content)} > "$r"${q(file.path)}`,
  `/bin/chmod ${file.executable === true ? '755' : '644'} "$r"${q(file.path)}`,
]

/**
 * Builds the image in a private work directory and moves it to `<images>/<hash>.ext4` when complete. The worker bundle
 * arrives base64-encoded on stdin. Reproducible: fixed umask, file times clamped by SOURCE_DATE_EPOCH and
 * E2FSPROGS_FAKE_TIME, filesystem UUID and hash seed derived from the content hash, root-owned top directory.
 * Prints `path=` and `sha=`.
 */
const build = (input: {
  readonly homeRoot: string
  readonly hash: string
  readonly recipe: ImageRecipe
  readonly inspected: Inspected
  readonly init: string
}) => {
  const uuid = uuidOf(input.hash)
  const files: ReadonlyArray<ImageFile> = [
    { path: '/sbin/init', content: input.init, executable: true },
    { path: '/usr/local/bin/notre', content: notreWrapper, executable: true },
    ...(input.recipe.files ?? []),
  ]
  return [
    'set -e',
    'umask 022',
    systemPath,
    `/bin/mkdir -p ${q(`${input.homeRoot}/images`)}`,
    `images=$(cd ${q(`${input.homeRoot}/images`)} && pwd)`,
    `work="$images/.build-${input.hash.slice(0, 16)}-$$"`,
    'trap \'/bin/rm -rf "$work"\' EXIT',
    '/bin/rm -rf "$work"',
    'r="$work/rootfs"',
    '/bin/mkdir -p "$r/bin" "$r/sbin" "$r/etc" "$r/proc" "$r/sys" "$r/dev" "$r/tmp" "$r/root" "$r/usr/local/bin" "$r/opt/notrecode"',
    `ldd=${q(input.inspected.ldd ?? '')}`,
    'copy() { /bin/cp -L "$1" "$2"; if [ -n "$ldd" ]; then for lib in $("$ldd" "$1" 2>/dev/null | grep -oE "/[^ ]+[.]so[^ ]*" | sort -u); do /bin/mkdir -p "$r${lib%/*}"; /bin/cp -L "$lib" "$r$lib"; done; fi; }',
    `copy ${q(input.inspected.busybox ?? '')} "$r/bin/busybox"`,
    '/bin/ln -s busybox "$r/bin/sh"',
    `copy ${q(input.inspected.node ?? '')} "$r/opt/notrecode/node"`,
    '/bin/ln -s /opt/notrecode/node "$r/usr/local/bin/node"',
    'base64 -d > "$r/opt/notrecode/worker.mjs"',
    ...files.flatMap(writeFile),
    `mkfs=${q(input.inspected.mke2fs ?? 'mke2fs')}`,
    `SOURCE_DATE_EPOCH=1 E2FSPROGS_FAKE_TIME=1 "$mkfs" -q -t ext4 -U ${uuid} -E root_owner=0:0,hash_seed=${uuid} -d "$r" "$work/image.ext4" ${input.recipe.sizeMb ?? 512}M`,
    // mke2fs 1.47.0 (Ubuntu 24.04's) copies every inode's atime, ctime and mtime from the staging tree, so a rebuild one
    // second later wrote another image. Its own debugfs pins them to the epoch the filesystem times use.
    'debugfs="$(dirname "$(command -v "$mkfs")")/debugfs"',
    '(cd "$r" && find . | while IFS= read -r p; do p="${p#.}"; for f in atime ctime mtime; do printf \'sif "%s" %s @1\\n\' "${p:-/}" "$f"; done; done) > "$work/times"',
    'E2FSPROGS_FAKE_TIME=1 "$debugfs" -w -f "$work/times" "$work/image.ext4" > /dev/null',
    `/bin/mv "$work/image.ext4" "$images/"${q(`${input.hash}.ext4`)}`,
    `image="$images/"${q(`${input.hash}.ext4`)}`,
    'if command -v sha256sum >/dev/null 2>&1; then sha=$(sha256sum "$image" | cut -d " " -f 1); else sha=$(shasum -a 256 "$image" | cut -d " " -f 1); fi',
    `printf 'path=%s\\nsha=%s\\n' "$image" "$sha"`,
  ].join('\n')
}

/** The image builder's host scripts and cache key, exported for their tests. */
export const ImageScripts = { inspect, parseInspect, missing, keyMaterial, lookup, build, notreWrapper, uuidOf }
