import { Context, Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { LandingHistoryRow } from './contracts.ts'
import { gitDirOf, run } from './mergeability.ts'

/**
 * The lander re-creates a batch's commits on main instead of moving them, so a line refused once and landed later
 * under new hashes (or by another line) still reads as refused in the ledger. A line is on main when its merge leaves
 * main's tree unchanged, or when every commit `git cherry` cannot match by patch-id has its title on main. A bookmark
 * origin does not have is unknown and never answered.
 */
const script = `export GIT_DIR="$1"; shift
main=refs/remotes/origin/main
tree=$(git rev-parse -q --verify "$main^{tree}") || exit 0
titles=$(git log --format=%s -n 5000 "$main") || exit 0
for l in "$@"; do
  ref="refs/remotes/origin/$l"
  git rev-parse -q --verify "$ref" >/dev/null || continue
  if [ "$(git merge-tree --write-tree "$main" "$ref" 2>/dev/null)" = "$tree" ]; then echo "$l"; continue; fi
  plus=$(git cherry "$main" "$ref" 2>/dev/null) || continue
  left=$(printf '%s\\n' "$plus" | sed -n 's/^+ //p' | while read -r c; do git log -1 --format=%s "$c"; done | grep -cvxF -- "$titles")
  [ "$left" = 0 ] && echo "$l"
done
exit 0`

/** Bookmarks whose newest verdict is a refusal or a machine failure: the only lines a landing elsewhere would move. */
const refusedBookmarks = (rows: ReadonlyArray<LandingHistoryRow>): ReadonlyArray<string> => {
  const newest = new Map<string, LandingHistoryRow['verdict']>()
  for (const row of rows) if (!newest.has(row.bookmark)) newest.set(row.bookmark, row.verdict)

  return [...newest].filter(([, verdict]) => verdict === 'refused' || verdict === 'host-failed').map(([bookmark]) => bookmark)
}

/** Which refused lines of `rows` main@origin already holds; empty when the repo or git cannot answer. */
export const landedElsewhere = Effect.fn('fleet landed elsewhere')(
  function* (input: {
    readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
    readonly repo: string
    readonly rows: ReadonlyArray<LandingHistoryRow>
  }) {
    const bookmarks = refusedBookmarks(input.rows)
    if (bookmarks.length === 0) return []
    const gitDir = yield* gitDirOf({ spawner: input.spawner, repo: input.repo })
    const ran = yield* run({ spawner: input.spawner, command: 'bash', args: ['-c', script, 'bash', gitDir, ...bookmarks] })

    return ran.stdout.split('\n').filter(line => bookmarks.includes(line))
  },
  Effect.orElseSucceed((): ReadonlyArray<string> => []),
)
