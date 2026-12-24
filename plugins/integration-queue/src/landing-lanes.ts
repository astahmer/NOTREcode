import { Array, Clock, Effect, FileSystem, Option, Path } from 'effect'
import { DownRules } from './landing-choose.ts'
import { GateFitRules, GateFits, type GateFit } from './landing-fit.ts'
import { LedgerFormat, type LedgerRow } from './landing-ledger.ts'
import { TimeoutRules } from './landing-verdicts.ts'

/**
 * Dispatch, batch composition (integration-queue-step2 S8a): the next batch a lane takes, decision for decision as
 * `landq.sh next_batch_filtered`. The FIFO prefix of queued lines (held excuses aside), at most `batch` lines, never a
 * line a lane is gating or one related to it (one is an ancestor of the other), never one whose files meet the running
 * batch's (second lane), unless it can gate on top of that batch and nothing else can go; a heavy line ends the prefix
 * before it and is a batch of one when it heads the queue. Heavy:
 * an earlier gate ran it full or selected more than `heavySelected` files, or its own diff trips the toolchain rule or
 * changes more than `heavyChanged` files. A line that timed out is never heavy for it: its batch is cut to the cap the
 * timeout left (`TimeoutRules`, half the batch it timed out in), and it stays selected. Facts a lander's clone answers
 * come through the transport. The `local` last-resort host is no candidate here (owner, 2026-12-13: it has no lander.conf and can never land).
 */

interface LaneTransport {
  /** One read-only command in a lander's clone: its stdout, or none when the host did not answer. */
  readonly run: (host: string, command: string) => Effect.Effect<Option.Option<string>>
}

interface LaneSettings {
  readonly batch: number
  /** What the lines of one batch may take together, predicted from the gate records (`LANDQ_BATCH_SECONDS`, 900). */
  readonly batchSeconds: number
  readonly scan: number
  readonly heavyChanged: number
  readonly heavySelected: number
  /** The toolchain rule (`FULL_RE`): an extended regex over changed paths; `^$` matches none. */
  readonly fullPattern: string
  readonly filesTtlSeconds: number
  /** How long a down mark holds a lander out (`LANDQ_DOWN_TTL`); past it the probe decides. */
  readonly downTtlSeconds: number
}

/** The shell's text rules for dispatch. */
export interface BatchBudget {
  /** The last gate time each line took, from the gate records. */
  readonly seconds: ReadonlyMap<string, number>
  /** What a line with no record counts as. */
  readonly fallbackSeconds: number
  /** Stop adding lines once their predicted total passes this (0: no cap, the count alone decides). */
  readonly capSeconds: number
  /** The fixed gate cost every line of one batch shares (install, typecheck, lint, test startup); counted once, so each line adds only what it costs past it. */
  readonly sharedSeconds?: number
}

export class LaneRules {
  /** The prefix the smallest timeout cap among its own lines allows (the bisection of a batch that ran past its budget). */
  static splitCapped(candidates: ReadonlyArray<string>, rows: ReadonlyArray<LedgerRow>) {
    const out: Array<string> = []
    let cap = Number.POSITIVE_INFINITY
    for (const line of candidates) {
      const seq = Number(line.slice(0, line.indexOf(':')))
      const own = TimeoutRules.cap(Array.filter(rows, row => row.seq === seq).map(row => row.detail))
      if (Option.isSome(own)) cap = Math.min(cap, Math.max(1, own.value))
      if (out.length >= cap) break
      out.push(line)
    }

    return out
  }

  /** The last gate time this branch took, from `gates.jsonl`'s records (0 when no record names it). */
  static gateSeconds(records: string, branch: string) {
    let seconds = 0
    for (const line of records.split('\n')) {
      const lines = /"lines":\[[^\]]*\]/u.exec(line)?.[0]
      if (lines === undefined || !lines.includes(`"${branch}"`)) continue
      const found = Number(/"gateSeconds":(\d+)/u.exec(line)?.[1] ?? '0')
      if (found > 0) seconds = found
    }

    return seconds
  }

  /** The gate records' verdict on one branch: the last record naming it that ran full or selected over the cap. */
  static recorded(records: string, branch: string, heavySelected: number) {
    let why: string | undefined
    for (const line of records.split('\n')) {
      const lines = /"lines":\[[^\]]*\]/u.exec(line)?.[0]
      if (lines === undefined || !lines.includes(`"${branch}"`)) continue
      const selected = Number(/"selectedFiles":(\d+)/u.exec(line)?.[1] ?? '0')
      if (line.includes('"mode":"full"')) why = 'an earlier gate ran the whole project'
      else if (selected > heavySelected) why = `an earlier gate selected ${String(selected)} files`
    }

    return Option.fromNullishOr(why)
  }

  /** The `full_lane` answer as every branch's changed count and toolchain flag. */
  static changedLines(answer: string) {
    const map = new Map<string, { readonly changed: number; readonly toolchain: boolean }>()
    for (const line of answer.split('\n')) {
      const [branch = '', changed = '0', toolchain = '0'] = line.trim().split(/\s+/u)
      if (branch === '') continue
      map.set(branch, { changed: Number(changed) || 0, toolchain: toolchain === '1' })
    }

    return map
  }

  /**
   * The batch: `alone <why>` and the head by itself when the head is heavy (same budget, sharded), else `selected` and the prefix up to a heavy line,
   * cut where the lines' predicted gate times pass the budget (one line always goes, so an over-budget line still lands).
   */
  static batch(candidates: ReadonlyArray<string>, heavy: ReadonlyMap<string, string>, budget: BatchBudget) {
    const head = candidates[0]
    if (head === undefined) return ''
    const branchOf = (line: string) => line.slice(line.indexOf(':') + 1)
    const why = heavy.get(branchOf(head))
    if (why !== undefined) return `alone ${why}\n${head}\n`
    const until = candidates.findIndex(line => heavy.has(branchOf(line)))
    let lines = until === -1 ? candidates : candidates.slice(0, until)
    if (budget.capSeconds > 0) {
      const shared = budget.sharedSeconds ?? 0
      let total = shared
      const withinBudget: Array<string> = []
      for (const line of lines) {
        const predicted = Math.max(0, (budget.seconds.get(branchOf(line)) ?? budget.fallbackSeconds) - shared)
        if (withinBudget.length > 0 && total + predicted > budget.capSeconds) break
        total += predicted
        withinBudget.push(line)
      }
      lines = withinBudget
    }

    return `selected\n${lines.map(line => `${line}\n`).join('')}`
  }
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export const makeLandingLanes = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly landers: ReadonlyArray<string>
  readonly settings: LaneSettings
  readonly transport: LaneTransport
  /** Every lane's text, when the lanes are kept in plugin storage (R3b-3); absent, each `lane<n>` file is read. */
  readonly lanes?: Effect.Effect<ReadonlyArray<string>> | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { settings } = input
  const read = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(Option.some),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
  const probeOk = (host: string) =>
    Effect.map(read(path.join(input.directory, 'probe', host)), text => Option.exists(text, line => line.slice(line.indexOf('|') + 1).trim() === 'ok'))
  const down = (host: string) =>
    Effect.zipWith(read(path.join(input.directory, 'down', host)), Clock.currentTimeMillis, (mark, now) =>
      Option.exists(mark, text => DownRules.holds(text, Math.floor(now / 1000), settings.downTtlSeconds)),
    )
  const clone = (host: string) =>
    Effect.map(read(path.join(input.directory, 'probe', `${host}.env`)), text =>
      Option.flatMap(text, env =>
        Array.findLast(env.split('\n'), line => line.startsWith('LANDER_CLONE=')).pipe(Option.map(line => line.slice('LANDER_CLONE='.length))),
      ),
    )
  const candidates = (first: Option.Option<string>) => Array.dedupe([...Option.toArray(first), ...input.landers]).filter(host => host !== 'local')

  const laneTexts = Effect.fnUntraced(function* () {
    if (input.lanes !== undefined) return yield* input.lanes
    const names = yield* fs.readDirectory(input.directory).pipe(Effect.orElseSucceed(() => []))
    return yield* Effect.forEach(Array.filter(names, name => /^lane\d+$/u.test(name)).sort(), lane =>
      Effect.map(
        read(path.join(input.directory, lane)),
        Option.getOrElse(() => ''),
      ),
    )
  })

  /** `running_branches`: the lines the lanes gate now, from each lane's text. */
  const running = Effect.fnUntraced(function* () {
    const out: Array<string> = []
    for (const text of yield* laneTexts()) {
      for (const line of text.split('\n')) {
        const [host = '', , lines = ''] = line.split('\t')
        if (host === '' || host === 'idle' || lines === '') continue
        for (const entry of lines.split(' ')) if (entry !== '') out.push(entry.replace(/^\d+:/u, ''))
      }
    }

    return out
  })

  /** `line_files`: the files a line changes against main, from a lander's clone, cached for the TTL. */
  const lineFiles = Effect.fn('landing lanes files')(function* (host: string, branch: string) {
    const cache = path.join(input.directory, 'lanefiles', branch.replaceAll('/', '_'))
    const info = yield* fs.stat(cache).pipe(Effect.option)
    const now = yield* Clock.currentTimeMillis
    const ttl = Math.max(60, Math.floor(settings.filesTtlSeconds / 60) * 60) * 1000
    const fresh = Option.exists(info, stat => Number(stat.size) > 0 && Option.exists(stat.mtime, mtime => now - mtime.getTime() <= ttl))
    if (fresh) return yield* read(cache)
    const dir = yield* clone(host)
    if (Option.isNone(dir)) return Option.none<string>()
    const answer = yield* input.transport.run(
      host,
      `cd ${quoted(dir.value)} && git fetch -q origin 2>/dev/null; git diff --name-only origin/main...origin/${quoted(branch)} 2>/dev/null`,
    )
    if (Option.isNone(answer)) return Option.none<string>()
    yield* fs.makeDirectory(path.dirname(cache), { recursive: true }).pipe(Effect.ignore)
    yield* fs.writeFileString(cache, answer.value === '' ? '' : `${answer.value}\n`).pipe(Effect.ignore)

    return Option.some(answer.value)
  })

  /**
   * `related_branch`: those of `branches` that are an ancestor or a descendant of a running line in that lander's clone,
   * asked in one command: the lanes compose every few seconds, and one ssh per pair of lines keeps the queue's host
   * busy starting processes. A branch the clone lacks is related to nothing.
   */
  const related = Effect.fn('landing lanes related')(function* (host: string, branches: ReadonlyArray<string>, busy: ReadonlyArray<string>) {
    if (Array.isReadonlyArrayEmpty(branches) || Array.isReadonlyArrayEmpty(busy)) return new Set<string>()
    const dir = yield* clone(host)
    if (Option.isNone(dir)) return new Set<string>()
    const refs = (names: ReadonlyArray<string>) => names.map(name => quoted(`refs/remotes/origin/${name}`)).join(' ')
    const answer = yield* input.transport.run(
      host,
      `cd ${quoted(dir.value)} && for a in ${refs(busy)}; do for how in --merged --contains; do git for-each-ref --format='%(refname:strip=3)' "$how=$a" ${refs(branches)} 2>/dev/null; done; done; true`,
    )

    return new Set(Option.match(answer, { onNone: () => Array.empty<string>(), onSome: text => text.split('\n') }).filter(name => branches.includes(name)))
  })

  /**
   * The first of `branches` that merges with every line of `onTopOf` without a conflict, from that lander's clone, and the
   * ones before it that conflict, each with the line it conflicts with. A conflict still prints the merged
   * tree; a branch the clone lacks exits 1 as well but prints none, and like a host that did not answer it says nothing.
   */
  const mergesOnTop = Effect.fn('landing lanes merges on top')(function* (host: string, branches: ReadonlyArray<string>, onTopOf: ReadonlyArray<string>) {
    const dir = yield* clone(host)
    if (Option.isNone(dir)) return { fits: Option.none<string>(), clashes: [] }
    const refs = (names: ReadonlyArray<string>) => names.map(name => quoted(`origin/${name}`)).join(' ')
    const answer = yield* input.transport.run(
      host,
      `cd ${quoted(dir.value)} && for b in ${refs(branches)}; do for a in ${refs(onTopOf)}; do t=$(git merge-tree --write-tree "$a" "$b" 2>/dev/null) || { [ -z "$t" ] || echo "clash $b $a"; continue 2; }; done; echo "fits $b"; break; done`,
    )
    const said = Option.match(answer, { onNone: () => Array.empty<string>(), onSome: text => text.split('\n') })

    return {
      fits: Array.findFirst(branches, branch => said.includes(`fits origin/${branch}`)),
      clashes: Array.flatMap(branches, branch =>
        Array.map(
          Array.filter(onTopOf, other => said.includes(`clash origin/${branch} origin/${other}`)),
          other => ({ branch, other }),
        ),
      ),
    }
  })

  /** `full_lane`: every picked line's changed count and toolchain flag, asked of the first healthy clone. */
  const fullLane = Effect.fnUntraced(function* (first: Option.Option<string>, branches: ReadonlyArray<string>) {
    for (const host of candidates(first)) {
      if ((yield* down(host)) || !(yield* probeOk(host))) continue
      const dir = yield* clone(host)
      if (Option.isNone(dir)) continue
      const loop = `for b in ${branches.map(quoted).join(' ')}; do f=$(git diff --name-only origin/main...origin/$b 2>/dev/null); t=0; [ -n "$f" ] && printf '%s\\n' "$f" | grep -qE ${quoted(settings.fullPattern)} && t=1; echo "$b $(printf '%s\\n' "$f" | grep -c .) $t"; done`
      const answer = yield* input.transport.run(host, `cd ${quoted(dir.value)} && ${loop}`)
      if (Option.isNone(answer)) continue
      return LaneRules.changedLines(answer.value)
    }

    return new Map<string, { readonly changed: number; readonly toolchain: boolean }>()
  })

  const askedAt = new Map<string, number>()
  /**
   * The queued lines whose content is already on main@origin (it landed another way: a combined landing, a rebase, a
   * direct push), asked of the first healthy clone in one command. Gating them only burns a lane: GitHub's
   * merge queue and bors drop such an entry instead.
   */
  const landed = Effect.fn('landing lanes landed')(function* (options: { readonly queued: ReadonlyArray<string>; readonly lander: Option.Option<string> }) {
    const now = yield* Clock.currentTimeMillis
    // Each line is asked once per files TTL: the lanes compose every few seconds, and one ssh with a fetch each time is waste.
    const due = options.queued.slice(0, settings.scan).filter(line => now - (askedAt.get(line) ?? Number.NEGATIVE_INFINITY) >= settings.filesTtlSeconds * 1000)
    if (Array.isReadonlyArrayEmpty(due)) return new Set<string>()
    for (const line of due) askedAt.set(line, now)
    const branches = due.map(line => line.slice(line.indexOf(':') + 1))
    for (const host of candidates(options.lander)) {
      if ((yield* down(host)) || !(yield* probeOk(host))) continue
      const dir = yield* clone(host)
      if (Option.isNone(dir)) continue
      // Landed: every commit has a patch-equivalent on main (git cherry: a rebased or re-stacked landing), or the merge
      // into main leaves main's tree as it is (a squashed one). A branch origin does not have is never landed.
      const loop = `m=$(git rev-parse 'origin/main^{tree}') && for l in ${branches.map(quoted).join(' ')}; do git rev-parse -q --verify "origin/$l" >/dev/null || continue; if [ -z "$(git cherry origin/main "origin/$l" 2>/dev/null | grep '^+')" ] || [ "$(git merge-tree --write-tree origin/main "origin/$l" 2>/dev/null)" = "$m" ]; then echo "$l"; fi; done`
      const answer = yield* input.transport.run(host, `cd ${quoted(dir.value)} && git fetch -q origin 2>/dev/null; ${loop}`)
      if (Option.isNone(answer)) continue
      return new Set(answer.value.split('\n').filter(branch => branches.includes(branch)))
    }

    return new Set<string>()
  })

  /**
   * `next_batch_filtered`: the batch text (`alone <why>` / `selected`, then `<seq>:<branch>` lines), and after them one
   * `clash <branch> <other>` line per queued line that conflicts with a line of the batch it would gate on top of.
   */
  const next = Effect.fn('landing lanes next')(function* (options: {
    readonly queued: ReadonlyArray<string>
    readonly lander: Option.Option<string>
    readonly exclude: Option.Option<string>
    /** The excluded files themselves, kept in memory instead of an `exclude` file (`fleet.state: storage`). */
    readonly excludeFiles?: Option.Option<ReadonlyArray<string>> | undefined
    /**
     * The running batch's branches, when the picked lines will gate on top of it: with no line that shares nothing, one
     * that shares files with it and merges with each of them is taken, alone.
     */
    readonly onTopOf?: ReadonlyArray<string> | undefined
    readonly filesHost: Option.Option<string>
  }) {
    let readHost = options.filesHost
    if (Option.isNone(readHost)) {
      for (const host of candidates(options.lander)) {
        if (yield* probeOk(host)) {
          readHost = Option.some(host)
          break
        }
      }
    }
    const listed = Option.isSome(options.exclude)
      ? Option.some(Option.getOrElse(yield* read(options.exclude.value), () => '').split('\n'))
      : Option.none<ReadonlyArray<string>>()
    const named = Option.orElse(options.excludeFiles ?? Option.none(), () => listed)
    const excluded = Option.isSome(named) ? new Set(Array.filter(named.value, line => line !== '')) : undefined
    const busy = Option.isSome(readHost) ? yield* running() : []
    const scanned = options.queued.slice(0, settings.scan).map(line => line.slice(line.indexOf(':') + 1))
    const besideRunning = Option.isSome(readHost)
      ? yield* related(
          readHost.value,
          scanned.filter(branch => !busy.includes(branch)),
          busy,
        )
      : new Set<string>()
    let picked: Array<string> = []
    const sharing: Array<string> = []
    let clashes = ''
    let seen = 0
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- FIFO: the scan stops at the batch size, so later lines are never asked about
    for (const line of options.queued) {
      const branch = line.slice(line.indexOf(':') + 1)
      seen++
      if (seen > settings.scan) break
      if (busy.includes(branch) || besideRunning.has(branch)) continue
      if (excluded !== undefined) {
        if (Option.isNone(options.filesHost)) break
        const files = yield* lineFiles(options.filesHost.value, branch)
        if (Option.isNone(files)) continue
        if (excluded.size > 0 && Array.some(files.value.split('\n'), file => excluded.has(file))) {
          sharing.push(line)
          continue
        }
      }
      picked.push(line)
      if (picked.length >= settings.batch) break
    }
    if (Array.isReadonlyArrayEmpty(picked) && options.onTopOf !== undefined && Option.isSome(options.filesHost) && !Array.isReadonlyArrayEmpty(sharing)) {
      const names = sharing.map(line => line.slice(line.indexOf(':') + 1))
      const merged = yield* mergesOnTop(options.filesHost.value, names, options.onTopOf)
      const fits = Option.getOrUndefined(merged.fits)
      if (fits !== undefined) picked = sharing.filter(line => line.endsWith(`:${fits}`)).slice(0, 1)
      clashes = merged.clashes.map(clash => `clash ${clash.branch} ${clash.other}\n`).join('')
    }
    if (Array.isReadonlyArrayEmpty(picked)) return clashes === '' ? '' : `selected\n${clashes}`
    const rows = LedgerFormat.rows(Option.getOrElse(yield* read(path.join(input.directory, 'ledger.tsv')), () => ''))
    picked = LaneRules.splitCapped(picked, rows)
    const records = Option.getOrElse(yield* read(path.join(input.directory, 'gates.jsonl')), () => '')
    const heavy = new Map<string, string>()
    const note = (branch: string, why: string) => {
      if (!heavy.has(branch)) heavy.set(branch, why)
    }
    for (const line of picked) {
      const branch = line.slice(line.indexOf(':') + 1)
      Option.map(LaneRules.recorded(records, branch, settings.heavySelected), why => note(branch, why))
    }
    const seconds = new Map<string, number>()
    const changed = yield* fullLane(
      options.lander,
      picked.map(line => line.slice(line.indexOf(':') + 1)),
    )
    for (const [branch, info] of changed) {
      if (info.toolchain) note(branch, 'toolchain files')
      else if (info.changed > settings.heavyChanged) note(branch, `${String(info.changed)} changed files`)
    }
    // A fresh line has no record of its own: price it from the fitted book, and its own size past what the fit saw.
    const book = Option.getOrElse(yield* GateFits.load(input.directory), () => ({ at: 0, all: GateFitRules.nothing(), hosts: new Map<string, GateFit>() }))
    const fit = GateFitRules.pick(book, options.lander)
    for (const line of picked) {
      const branch = line.slice(line.indexOf(':') + 1)
      seconds.set(branch, GateFitRules.price(fit, changed.get(branch)?.changed ?? 0, LaneRules.gateSeconds(records, branch)))
    }

    const batch = LaneRules.batch(picked, heavy, {
      seconds,
      fallbackSeconds: GateFitRules.price(GateFitRules.nothing(), 0),
      capSeconds: settings.batchSeconds,
      sharedSeconds: fit.samples >= 5 ? Math.max(0, Math.round(fit.intercept)) : 0,
    })

    return `${batch}${clashes}`
  })

  return { next, running, lineFiles, landed }
})
