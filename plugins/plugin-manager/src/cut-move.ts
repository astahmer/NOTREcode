/**
 * The marker an update leaves beside the checkout while it moves it, and the repair in one: a shell script that finishes
 * the move. A process killed between two files leaves a checkout made of two revisions, whose own code cannot be trusted
 * to repair it, so the version that starts the move writes the repair down first, needing only `sh`, git and jj. While
 * the file exists the checkout may be mixed: nothing may load source from it before the script exits 0, which removes it.
 */

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const headerOf = (move: { readonly from: string; readonly to: string }) => `# notrecode update from ${move.from} to ${move.to}`

/** The revision the checkout left, as the marker names it; `null` for a file that is not one of ours. */
const fromOf = (script: string): string | null => /^# notrecode update from ([\da-f]{40,64}) to [\da-f]{40,64}$/mu.exec(script)?.[1] ?? null

/**
 * With its locks free, jj completes a cut move itself on its next command and leaves the half-written files in a revision of their own, so
 * moving again is the whole repair. git takes its own half-written files for local changes: those the move touches are
 * stashed, never dropped, since an edit made after the cut looks the same.
 */
const moveAgain = (vcs: 'git' | 'jj', to: string) =>
  vcs === 'jj'
    ? [`jj --no-pager --color=never --config 'templates.new_description=""' new ${to}`]
    : [
        'touched=$(mktemp)',
        `trap 'rm -f "$touched"' EXIT`,
        `{ git diff --name-only -z HEAD; git ls-files --others --exclude-standard -z; } | tr '\\0' '\\n' | sort -u > "$touched.now"`,
        `git diff --name-only -z HEAD ${to} | tr '\\0' '\\n' | sort -u > "$touched.move"`,
        'comm -12 "$touched.now" "$touched.move" | tr \'\\n\' \'\\0\' > "$touched"',
        'rm -f "$touched.now" "$touched.move"',
        `if [ -s "$touched" ]; then git --literal-pathspecs stash push --quiet --include-untracked -m 'wip: files of a cut NOTREcode update' --pathspec-from-file="$touched" --pathspec-file-nul; fi`,
        `git merge --ff-only --quiet ${to}`,
      ]

/**
 * A killed git or jj leaves its `index.lock` or `HEAD.lock`, which stops every later move. It is removed only once its
 * holder is known to be dead: the lock outlived the wait unchanged, and no git or jj process that is at least that old
 * works in this checkout. A process whose directory cannot be read counts as one that does.
 */
const freeLocks = (gitDirectory: string, wait: number) => [
  'here=$(pwd -P)',
  `for lock in ${quote(`${gitDirectory}/index.lock`)} ${quote(`${gitDirectory}/HEAD.lock`)}; do`,
  '  [ -e "$lock" ] || continue',
  '  held=$(ls -i "$lock" 2>/dev/null || true)',
  `  sleep ${wait}`,
  '  [ -e "$lock" ] || continue',
  '  if [ "$(ls -i "$lock" 2>/dev/null || true)" = "$held" ]; then',
  '    holder=',
  `    for pid in $(ps -Ao pid=,etime=,comm= | awk '$3 ~ /(^|\\/)(git|jj)$/ && $2 !~ /^00:0[0-${wait - 1}]$/ { print $1 }'); do`,
  '      at=$(readlink "/proc/$pid/cwd" 2>/dev/null || lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n "s/^n//p" || true)',
  '      if [ -z "$at" ] && ! kill -0 "$pid" 2>/dev/null; then continue; fi',
  '      case "$at/" in / | "$here"/*) holder=$pid ;; esac',
  '    done',
  '    if [ -z "$holder" ]; then rm -f "$lock"; continue; fi',
  '  fi',
  '  echo "Another git or jj process holds $lock: let it finish, then retry." >&2',
  '  exit 1',
  'done',
]

const script = (move: {
  readonly directory: string
  readonly marker: string
  readonly vcs: 'git' | 'jj'
  /** Full ids of the revision the checkout leaves and the one it moves onto. */
  readonly from: string
  readonly to: string
  /** The install the move needs, `null` when the lockfile did not change. */
  readonly install: ReadonlyArray<string> | null
  /** Seconds (2 to 9) a lock must stay unchanged before its holder is looked for. */
  readonly lockWait?: number | undefined
}) =>
  [
    '#!/bin/sh',
    headerOf(move),
    '# This update did not finish. Run this file with `sh` to finish it; it removes itself once the checkout is whole.',
    'set -eu',
    `cd ${quote(move.directory)}`,
    ...freeLocks(move.marker.slice(0, move.marker.lastIndexOf('/')), move.lockWait ?? 9),
    ...moveAgain(move.vcs, move.to),
    `if [ "$(git rev-parse HEAD)" != ${move.to} ] || ! git diff --quiet ${move.to} --; then`,
    `  echo 'The checkout is still not whole at ${move.to}.' >&2`,
    '  exit 1',
    'fi',
    ...(move.install === null ? [] : [move.install.map(quote).join(' ')]),
    `rm -f ${quote(move.marker)}`,
    '',
  ].join('\n')

export class CutMove {
  /** The marker's name in the checkout's git directory: outside the tree, so no move, stash or snapshot touches it. */
  static readonly file = 'notrecode-update.sh'
  static readonly script = script
  static readonly fromOf = fromOf
}
