/**
 * Which pushed branches a newer one replaced. A line that is reworked is pushed again under a new name (`l-x-2`,
 * `l-x-3`), and the old name stays: its work never lands under it, so the rule for landed branches never finds it. jj
 * writes a change's id into the commit and keeps it through every amend and rebase, so two versions of one change can
 * be told from two changes.
 *
 * Two answers of `ReplacedRules`: `replacedAmong` names what looks replaced, by change id and commit time. `provenReplaced` is the stricter
 * one that deletes without a person looking: commit time alone never decides there, since a copy rebased later may hold
 * an older text.
 */

/** One commit of a branch that main does not have as a commit. */
export interface BranchChange {
  readonly sha: string
  /** jj's change id, or empty for a commit jj did not write. */
  readonly id: string
  /** When this version was written, in seconds. */
  readonly at: number
  /** Whether its author is the one this clone commits as; false when the clone names none. */
  readonly mine: boolean
}

export interface JudgedBranch {
  readonly name: string
  readonly changes: ReadonlyArray<BranchChange>
}

/** One commit above main: `works` when a workspace has it as its working copy. */
export interface GraphCommit {
  readonly sha: string
  readonly works: boolean
  readonly parents: ReadonlyArray<string>
}

/** The newest version of each change. */
const versions = (changes: ReadonlyArray<BranchChange>): ReadonlyMap<string, number> => {
  const newest = new Map<string, number>()
  for (const { id, at } of changes) if (id !== '') newest.set(id, Math.max(at, newest.get(id) ?? 0))

  return newest
}

/** The version of `change` another branch holds under the same change id, when it is not the same commit. */
const reworked = (change: BranchChange, on: ReadonlyArray<BranchChange>) =>
  change.id === '' || on.some(({ sha }) => sha === change.sha) ? [] : on.filter(({ id }) => id === change.id)

/** The rules for replaced branches, and the readers of what they judge. */
export class ReplacedRules {
  /**
   * Each branch that looks replaced, with the branch that replaced it: every change main lacks is also on one other branch,
   * in no older a version, and that branch holds a newer version or more work. Of two equal branches neither is named, and
   * the last of a series never is. A change main holds in an older version (amended after it landed) counts as one main
   * lacks. A branch with nothing left that main lacks is the landed rule's, not this one's.
   */
  static readonly replacedAmong = (input: {
    readonly main: ReadonlyArray<BranchChange>
    readonly branches: ReadonlyArray<JudgedBranch>
  }): ReadonlyMap<string, string> => {
    const onMain = versions(input.main)
    const judged = input.branches.map(({ name, changes }) => {
      const missing = changes.filter(({ id, at }) => id === '' || (onMain.get(id) ?? 0) < at)

      return { name, missing, held: versions(missing), newest: Math.max(0, ...changes.map(({ at }) => at)) }
    })
    const replaced = new Map<string, string>()
    for (const old of judged) {
      if (old.missing.length === 0) continue
      const newer = judged
        .filter(
          ({ name, held }) =>
            name !== old.name &&
            old.missing.every(({ id, at }) => id !== '' && (held.get(id) ?? 0) >= at) &&
            (held.size > old.held.size || [...old.held].some(([id, at]) => (held.get(id) ?? 0) > at)),
        )
        .toSorted((a, b) => b.newest - a.newest)[0]
      if (newer !== undefined) replaced.set(old.name, newer.name)
    }

    return replaced
  }

  /** The commits whose evolution `provenReplaced` needs: versions, on another branch, of a change that `may` go. */
  static readonly historyWanted = (input: { readonly branches: ReadonlyArray<JudgedBranch>; readonly may: ReadonlySet<string> }): ReadonlyArray<string> => {
    const wanted = new Set<string>()
    for (const old of input.branches) {
      if (!input.may.has(old.name)) continue
      for (const { name, changes } of input.branches) {
        if (name === old.name) continue
        const matches = old.changes.map(change => ({ change, versions: reworked(change, changes) }))
        // A branch that lacks one of the changes proves nothing, whatever the history of the others says.
        if (!matches.every(match => match.versions.length > 0 || changes.some(({ sha }) => sha === match.change.sha))) continue
        for (const match of matches) for (const { sha } of match.versions) wanted.add(sha)
      }
    }

    return [...wanted]
  }

  /**
   * The branches that go without a person looking, each with the branch that replaced it. Every commit main lacks is on
   * that one branch as the same commit, or jj's evolution log (`history`: a commit's earlier versions) shows it as an
   * earlier version of a commit there. The branch that replaces it stays itself: of a chain only the last one is left, and
   * it holds all of them. Work of another author never goes and never proves anything. Only a name in
   * `may` goes.
   */
  static readonly provenReplaced = (input: {
    readonly branches: ReadonlyArray<JudgedBranch>
    readonly may: ReadonlySet<string>
    readonly history: ReadonlyMap<string, ReadonlySet<string>>
  }): ReadonlyMap<string, string> => {
    const own = input.branches.filter(({ changes }) => changes.length > 0 && changes.every(({ mine }) => mine))
    const holds = (holder: JudgedBranch, old: JudgedBranch) =>
      holder.name !== old.name &&
      old.changes.every(
        change =>
          holder.changes.some(({ sha }) => sha === change.sha) ||
          reworked(change, holder.changes).some(({ sha }) => input.history.get(sha)?.has(change.sha) ?? false),
      ) &&
      // Two names of one tip: neither replaced the other.
      holder.changes.some(({ sha }) => !old.changes.some(change => change.sha === sha))
    const holders = new Map(own.filter(({ name }) => input.may.has(name)).map(old => [old.name, own.filter(holder => holds(holder, old))]))
    const going = new Set([...holders].filter(([, by]) => by.length > 0).map(([name]) => name))
    // A branch whose every holder goes too would be proven only through a chain: it stays until one that stays holds it.
    const unheld = () => [...going].filter(name => (holders.get(name) ?? []).every(holder => going.has(holder.name)))
    for (let without = unheld(); without.length > 0; without = unheld()) for (const name of without) going.delete(name)

    return new Map(
      [...going].map(name => {
        const staying = (holders.get(name) ?? []).filter(holder => !going.has(holder.name))
        const newest = (branch: JudgedBranch) => Math.max(...branch.changes.map(({ at }) => at))

        return [name, staying.toSorted((a, b) => newest(b) - newest(a))[0]?.name ?? '']
      }),
    )
  }

  /**
   * The branches of `going` that must stay, each with the branch deleted earlier (`kept`) whose work they alone still
   * hold: a branch goes because another one has its work, and that other one may be withdrawn from the queue later.
   */
  static readonly lastWith = (input: {
    readonly branches: ReadonlyArray<JudgedBranch>
    readonly going: ReadonlySet<string>
    readonly kept: ReadonlyArray<{ readonly name: string; readonly sha: string }>
    readonly history: ReadonlyMap<string, ReadonlySet<string>>
  }): ReadonlyMap<string, string> => {
    const holding = (tip: string) =>
      input.branches.filter(({ changes }) => changes.some(({ sha }) => sha === tip || (input.history.get(sha)?.has(tip) ?? false))).map(({ name }) => name)

    return new Map(
      input.kept.flatMap(({ name, sha }) => {
        const holders = holding(sha).filter(holder => holder !== name)

        return holders.every(holder => input.going.has(holder)) ? holders.map(holder => [holder, name] as const) : []
      }),
    )
  }

  /** The tips a workspace stands on: from each working copy down, the first branch tips met. */
  static readonly workspaceBases = (graph: ReadonlyArray<GraphCommit>, tips: ReadonlySet<string>): ReadonlySet<string> => {
    const commits = new Map(graph.map(commit => [commit.sha, commit]))
    const bases = new Set<string>()
    const seen = new Set<string>()
    const below = graph.filter(({ works }) => works).map(({ sha }) => sha)
    for (let sha = below.pop(); sha !== undefined; sha = below.pop()) {
      if (seen.has(sha)) continue
      seen.add(sha)
      if (tips.has(sha)) bases.add(sha)
      else below.push(...(commits.get(sha)?.parents ?? []))
    }

    return bases
  }

  /** The `jj log` template `parseGraph` reads. A repository with one workspace names no working copy, only the current one. */
  static readonly graphTemplate =
    'commit_id ++ " " ++ if(current_working_copy || working_copies, "@", "-") ++ " " ++ parents.map(|c| c.commit_id()).join(" ") ++ "\\n"'

  static readonly parseGraph = (text: string): ReadonlyArray<GraphCommit> =>
    text.split('\n').flatMap(line => {
      const [sha = '', works = '', ...parents] = line.trim().split(' ')

      return works === '' ? [] : [{ sha, works: works === '@', parents }]
    })

  /**
   * The `bash` script that prints `<name> <commit> <change id or -> <seconds> <mine: 1 or 0>` for each commit, then
   * `end <name>`, for main and then for every `<name>=<sha>`. A branch git could not read has no `end` and is not judged.
   */
  static readonly changesScript = `set -o pipefail; main=$1; shift; me=$(git config user.email)
list() { git log --format=raw "$@" | awk -v n="$name" -v me="<$me>" '
  function flush() { if (seen) print n, sha, (id == "" ? "-" : id), at, mine }
  /^commit / { flush(); seen = 1; sha = $2; id = ""; at = 0; mine = 0 }
  /^change-id / { id = $2 }
  /^author / { mine = (me != "<>" && $(NF - 2) == me) ? 1 : 0 }
  /^committer / { at = $(NF - 1) }
  END { flush() }'; }
name=main; git rev-parse -q --verify "$main^{commit}" >/dev/null || exit 1
list -n 5000 "$main" && echo "end main" || exit 1
for pair in "$@"; do
  name=\${pair%=*}; sha=\${pair##*=}
  git rev-parse -q --verify "$sha^{commit}" >/dev/null || continue
  list "$main..$sha" && echo "end $name"
done
exit 0`

  /** The branches `changesScript` printed whole. */
  static readonly parseChanges = (text: string): ReadonlyArray<JudgedBranch> => {
    const open = new Map<string, Array<BranchChange>>()
    const whole: Array<JudgedBranch> = []
    for (const line of text.split('\n')) {
      const [name = '', sha = '', id = '', at = '', mine = ''] = line.split(' ')
      if (name === 'end' && id === '') whole.push({ name: sha, changes: open.get(sha) ?? [] })
      else if (mine !== '') {
        const changes = open.get(name) ?? []
        changes.push({ sha, id: id === '-' ? '' : id, at: Number(at), mine: mine === '1' })
        open.set(name, changes)
      }
    }

    return whole
  }

  /** When each line was withdrawn from the queue, from words `<branch>:<seconds>`: git allows no `:` in a branch name. */
  static readonly parseWithdrawn = (text: string): ReadonlyMap<string, number> =>
    new Map(
      text.split(/\s+/u).flatMap(word => {
        const [, name, at] = /^(.+):(\d+)$/u.exec(word) ?? []

        return name === undefined || at === undefined ? [] : [[name, Number(at)] as const]
      }),
    )

  /** When each branch was first seen on its commit, from the lines `<name> <sha> <seconds>` a run left for the next. */
  static readonly tipsSeen = (input: {
    readonly before: string
    readonly tips: ReadonlyArray<{ readonly name: string; readonly sha: string }>
    readonly now: number
  }) => {
    const known = new Map(
      input.before.split('\n').map(line => {
        const [name = '', sha = '', at = ''] = line.split(' ')

        return [`${name} ${sha}`, Number(at)] as const
      }),
    )
    const since = new Map(input.tips.map(({ name, sha }) => [name, known.get(`${name} ${sha}`) ?? input.now]))

    return { since, text: input.tips.map(({ name, sha }) => `${name} ${sha} ${String(since.get(name) ?? input.now)}\n`).join('') }
  }
}
