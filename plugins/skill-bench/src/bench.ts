import { type EvalConfig, type EvalResult, evalsAsk, evalsEstimate, evalsRoutes, evalsRun, evalsTasks, type EvalTask } from '@notrecode/evals/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsList } from '@notrecode/models/contracts'
import { skillsGet } from '@notrecode/skills/contracts'
import { Clock, Effect, type FileSystem, Option, type Path, Random, Schema } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import {
  type Match,
  type PairVerdict,
  type Side,
  SkillBenchFailure,
  SkillBenchRefused,
  type SkillSource,
  type skillbenchEstimate,
  type skillbenchLeaderboard,
  type skillbenchLint,
  type skillbenchMatches,
  type skillbenchRun,
} from './contracts.ts'
import { lintSkill } from './lint.ts'
import { makePairwise, type PairwisePick, pairwiseGuessMicros, JudgeReason } from './pairwise.ts'
import { Stats } from './stats.ts'
import type { makeStore } from './store.ts'

type Plan = typeof skillbenchEstimate.input.Type

/** A side as the match plays it: no skill, or a skill's folder with its content hash. */
type Player =
  | { readonly kind: 'none' }
  | { readonly kind: 'skill'; readonly name: string; readonly path: string; readonly files: Readonly<Record<string, string>>; readonly hash: string }

/** The names evals accepts for a skill, which is also the folder an installed run puts it in. */
const skillName = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** A folder read for a match or a lint: enough for any real skill, never a repository by mistake. */
const folderCap = { files: 200, characters: 2_000_000 }

/** Folders a skill's own files never come from. */
const ignored = ['.git/', '.jj/', 'node_modules/']

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Json))

const playerId = (player: Player) => (player.kind === 'none' ? 'none' : `${player.name}@${player.hash.slice(0, 8)}`)

type Judge = NonNullable<Plan['judge']>

/** A judge as a reader names it: the API model, or `model on account`. */
const judgeLabel = (judge: { readonly model: string; readonly account?: string | undefined }) =>
  judge.account === undefined ? judge.model : `${judge.model} on ${judge.account}`

/**
 * A council's pick of a pair: the side more than half the judges that answered picked, else a tie. One judge decides
 * alone, as before; three split one each, or two ties against one side, call it a tie.
 */
/** The judge that also grades rubric scorers: the plan's one judge, or its council's first. */
const chairOf = (plan: Plan) => plan.judges?.[0] ?? plan.judge

const majorityOf = (picks: ReadonlyArray<'a' | 'b' | 'tie' | null>) => {
  const cast = picks.filter(pick => pick !== null)
  if (cast.length === 0) return null
  const count = (side: 'a' | 'b') => cast.filter(pick => pick === side).length

  return count('a') * 2 > cast.length ? 'a' : count('b') * 2 > cast.length ? 'b' : 'tie'
}

/** A task only `skill-loaded` scorers grade asks whether the skill was picked, not how good the work was: no pair to judge. */
const isTrigger = (task: EvalTask) => task.scorers.every(scorer => scorer.type === 'skill-loaded')

/** The first `skill-loaded` scorer naming the seat: whether the task says the skill should load (`true`) or stay out. */
const shouldLoad = (task: EvalTask, seat: string) => {
  const scorer = task.scorers.find(each => each.type === 'skill-loaded' && each.name === seat)
  return scorer === undefined || scorer.type !== 'skill-loaded' ? null : scorer.not !== true
}

const fromEval = (error: { readonly _tag: string; readonly message: string; readonly hint?: string | undefined }) =>
  error._tag === 'EvalRefused'
    ? new SkillBenchRefused({ message: error.message, hint: error.hint ?? '' })
    : new SkillBenchFailure({ message: error.message, hint: error.hint ?? 'Check that the evals plugin is on (`notre plugins enable evals`), then retry.' })

interface BenchServices {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly store: ReturnType<typeof makeStore>
}

/**
 * Skill matches on top of evals: two sides play the same tasks through `evals.run` (each run isolated, budgeted and
 * kept), a judge compares each pair of runs blind in both orders, and the match stores what it found. No second runner:
 * everything a run does is an eval's run.
 */
export const makeBench = (services: BenchServices) => {
  const { fs, path, store } = services

  const sha256 = (text: string) =>
    Effect.gen(function* () {
      const digest = yield* Digest.Digest
      return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text))
    }).pipe(Effect.provide(Digest.layerWebCrypto))

  // Sorted by path, so the same folder always hashes the same (the evals runner hashes a skill the same way).
  const hashOf = (files: Readonly<Record<string, string>>) =>
    sha256(
      encodeJson(
        Object.keys(files)
          .toSorted()
          .map(file => [file, files[file] ?? '']),
      ),
    )

  /** Every text file of a folder, by forward-slash path, capped. */
  const readFolder = (dir: string) =>
    Effect.gen(function* () {
      const listed = yield* fs.readDirectory(dir, { recursive: true })
      const names = listed
        .map(name => name.split(path.sep).join('/'))
        .filter(name => !ignored.some(prefix => `${name}/`.startsWith(prefix)))
        .toSorted()
      const read = yield* Effect.forEach(names, name =>
        Effect.flatMap(fs.stat(path.join(dir, name)), info =>
          info.type === 'File' ? Effect.map(fs.readFileString(path.join(dir, name)), text => [[name, text] as const]) : Effect.succeed([]),
        ),
      )
      const files = read.flat()
      if (files.length > folderCap.files || files.reduce((total, [, text]) => total + text.length, 0) > folderCap.characters)
        return yield* new SkillBenchRefused({
          message: `${dir} holds more than ${folderCap.files} files or ${folderCap.characters} characters: not a skill folder`,
          hint: 'Point `dir` at the folder that holds SKILL.md.',
        })

      return Object.fromEntries(files)
    }).pipe(
      Effect.catchTag('PlatformError', error =>
        Effect.fail(new SkillBenchRefused({ message: `could not read ${dir}: ${error.message}`, hint: 'Check the path is a folder you can read.' })),
      ),
    )

  /** A skill from its source: installed by name (`skills.get`), or a folder on this machine. */
  const resolveSource = (source: SkillSource) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      if ('skill' in source) {
        const read = yield* kernel.invoke(skillsGet, { name: source.skill, files: true }).pipe(
          Effect.mapError(
            error =>
              new SkillBenchRefused({
                message: `no skill is called ${source.skill}: ${error.message}`,
                hint: '`notre skills list` lists the skills (the skills plugin must be on); a folder is `{ "dir": "/abs/path" }`.',
              }),
          ),
        )
        const files = read.contents ?? { 'SKILL.md': read.instructions }
        return { name: read.name, path: read.path, files, hash: yield* hashOf(files) }
      }
      const files = yield* readFolder(source.dir)
      if (files['SKILL.md'] === undefined)
        return yield* new SkillBenchRefused({ message: `${source.dir} holds no SKILL.md`, hint: 'Point `dir` at the folder that holds SKILL.md.' })
      const name = path.basename(source.dir)

      return { name, path: source.dir, files, hash: yield* hashOf(files) }
    })

  const resolveSide = (side: Side): Effect.Effect<Player, SkillBenchRefused | SkillBenchFailure, Kernel> =>
    side === 'none' ? Effect.succeed({ kind: 'none' }) : Effect.map(resolveSource(side), read => ({ kind: 'skill', ...read }))

  const lint = Effect.fn('skillbench lint')(function* (input: typeof skillbenchLint.input.Type) {
    if ((input.skill === undefined) === (input.dir === undefined))
      return yield* new SkillBenchRefused({
        message: 'lint takes one skill',
        hint: 'Give `skill` (an installed name) or `dir` (an absolute folder path), not both.',
      })
    const read = yield* resolveSource(input.dir === undefined ? { skill: input.skill ?? '' } : { dir: input.dir })

    return lintSkill(read)
  })

  /** The installation's model prices: what an estimate prices a model or judge `notre models list` knows. */
  const listedPrices = Effect.gen(function* () {
    const kernel = yield* Kernel
    const listed = yield* kernel.invoke(modelsList, {}).pipe(Effect.orElseSucceed(() => []))

    return (model: string) => listed.find(each => each.id === model)?.price ?? null
  })

  /**
   * Everything a match decides before it spends: the two players, the seat both sit in, the tasks, the eval plan and its
   * estimate, the pairwise judging's estimate, and every reason to refuse.
   */
  const prepare = (input: Plan) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const a = yield* resolveSide(input.a)
      const b = yield* resolveSide(input.b ?? 'none')
      if (a.kind === 'none' && b.kind === 'none')
        return yield* new SkillBenchRefused({
          message: 'neither side has a skill',
          hint: 'Give `a` a skill: `{ "skill": "<name>" }` or `{ "dir": "/abs/path" }`.',
        })
      if (a.kind === 'skill' && b.kind === 'skill' && a.hash === b.hash)
        return yield* new SkillBenchRefused({
          message: `both sides are the same skill (${playerId(a)})`,
          hint: 'Play it against another version, another skill, or "none".',
        })
      // Both sides sit in one seat: the folder name the agent loads a skill by. Routing then reads only each side's
      // description, the tasks' trigger cases name one skill for both, and the judge never sees which side is which.
      const seat = a.kind === 'skill' ? a.name : b.kind === 'skill' ? b.name : ''
      if (!skillName.test(seat))
        return yield* new SkillBenchRefused({
          message: `${seat} is not a skill name a run can install`,
          hint: 'Name the skill folder with lower case letters, digits, dots, dashes or underscores.',
        })
      const names = new Set([a, b].flatMap(player => (player.kind === 'skill' ? [player.name] : [])))

      const listed = yield* kernel.invoke(evalsTasks, {}).pipe(Effect.mapError(fromEval))
      const entries = input.tasks === undefined ? listed.tasks.filter(entry => entry.task.skill !== undefined && names.has(entry.task.skill)) : listed.tasks
      const missing = (input.tasks ?? []).filter(id => !listed.tasks.some(entry => entry.task.id === id))
      if (missing.length > 0)
        return yield* new SkillBenchRefused({ message: `no eval task is called ${missing.join(', ')}`, hint: '`notre evals tasks` lists them.' })
      const chosen =
        input.tasks === undefined ? entries.map(entry => entry.task) : input.tasks.flatMap(id => listed.tasks.filter(e => e.task.id === id)).map(e => e.task)
      if (chosen.length === 0)
        return yield* new SkillBenchRefused({
          message: `no eval task names the skill ${[...names].join(' or ')}`,
          hint: `Draft some for review: \`notre skill-bench draft --source '{"skill":"${seat}"}' …\`, or pass \`tasks\`.`,
        })

      if (input.judge !== undefined && input.judges !== undefined)
        return yield* new SkillBenchRefused({ message: 'the plan names both `judge` and `judges`', hint: 'Give one judge, or a council in `judges`.' })
      // The first judge (the chair) also grades rubric scorers inside the eval; every judge compares pairs.
      const judges: ReadonlyArray<Judge> = input.judges ?? (input.judge === undefined ? [] : [input.judge])
      const chair = judges[0]
      const mode = input.mode ?? 'installed'
      const configOf = (label: 'a' | 'b', player: Player): EvalConfig => ({
        label,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.preset === undefined ? {} : { preset: input.preset }),
        ...(input.agent === undefined ? {} : { agent: input.agent }),
        ...(input.price === undefined ? {} : { price: input.price }),
        ...(input.account === undefined ? {} : { account: input.account }),
        skill: player.kind === 'none' ? 'none' : { name: seat, files: player.files, mode },
      })
      const repeats = input.repeats ?? 3
      const evalPlan = {
        tasks: chosen.map(task => task.id),
        configs: [configOf('a', a), configOf('b', b)],
        repeats,
        budgetMicros: input.budgetMicros,
        keep: true,
        ...(input.dry === undefined ? {} : { dry: input.dry }),
        ...(chair === undefined ? {} : { judge: chair }),
        ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
      }
      const estimate = yield* kernel.invoke(evalsEstimate, evalPlan).pipe(Effect.mapError(fromEval))

      const judged = chosen.filter(task => !isTrigger(task))
      const comparisons = judges.length === 0 ? 0 : judged.length * repeats * 2
      const priceOf = yield* listedPrices
      // Accounts a judge names must be ones evals can sign in as a judge: a typo refuses here, not mid-match.
      const routes = yield* kernel.invoke(evalsRoutes, {}).pipe(Effect.option)
      const judging = (account: string) =>
        Option.match(routes, { onNone: () => true, onSome: read => read.accounts.some(each => each.id === account && each.judges) })
      // A subscription judge bills no tokens: priced at zero, as evals prices it.
      const seats = judges.map(judge => ({
        judge,
        price: judge.account !== undefined ? { inputPerMillion: 0, outputPerMillion: 0 } : (judge.price ?? priceOf(judge.model)),
      }))
      const refusals = [...estimate.refusals]
      for (const seat of seats) {
        const label = judgeLabel(seat.judge)
        const perCall = seat.price === null ? 0 : pairwiseGuessMicros(seat.price)
        if (seat.judge.account !== undefined && !judging(seat.judge.account))
          refusals.push(
            `the judge account ${seat.judge.account} is not a claude or codex account of evals.accounts: \`notre evals routes\` lists the ones that can judge`,
          )
        if (seat.price === null && comparisons > 0)
          refusals.push(`the judge ${label} has no known price, so its pairwise budget cannot be held: give the judge a \`price\``)
        if (comparisons > 0 && perCall * comparisons > seat.judge.budgetMicros)
          refusals.push(
            `${comparisons} pairwise comparisons by ${label} are estimated at ${perCall * comparisons} µ$, over its budget of ${seat.judge.budgetMicros} µ$: raise its budgetMicros or run fewer repeats`,
          )
      }
      const pairwiseMicros = seats.reduce((total, seat) => total + (seat.price === null ? 0 : pairwiseGuessMicros(seat.price) * comparisons), 0)

      return {
        a,
        b,
        seat,
        mode,
        chosen,
        evalPlan,
        seats,
        estimate: {
          tasks: chosen.map(task => task.id),
          runs: estimate.runs.length,
          evalMicros: estimate.totalMicros,
          pairwiseMicros,
          totalMicros: estimate.totalMicros + pairwiseMicros,
          refusals,
        },
      }
    })

  const estimate = Effect.fn('skillbench estimate')(function* (input: Plan) {
    const prepared = yield* prepare(input)

    return prepared.estimate
  })

  const run = Effect.fn('skillbench run')(function* (input: typeof skillbenchRun.input.Type) {
    const kernel = yield* Kernel
    const prepared = yield* prepare(input)
    const shown = prepared.estimate
    if (shown.refusals.length > 0) return yield* new SkillBenchRefused({ message: shown.refusals.join('; '), hint: 'Fix each reason, then estimate again.' })
    if (shown.totalMicros > input.acceptTotalMicros)
      return yield* new SkillBenchRefused({
        message: `the match is estimated at ${shown.totalMicros} µ$, over the ${input.acceptTotalMicros} µ$ accepted`,
        hint: 'Show the estimate (`notre skill-bench estimate …`) and accept its total, or play fewer tasks or repeats.',
      })

    const ran = yield* kernel.invoke(evalsRun, { ...prepared.evalPlan, acceptTotalMicros: shown.evalMicros }).pipe(Effect.mapError(fromEval))
    const byCell = (label: 'a' | 'b') => new Map(ran.results.filter(row => row.config === label).map(row => [`${row.task}#${row.attempt}`, row] as const))
    const aRows = byCell('a')
    const bRows = byCell('b')
    const tasks = new Map(prepared.chosen.map(task => [task.id, task] as const))

    // One pairwise judge per seat that has a price (a priceless one was refused above).
    const panel = yield* Effect.forEach(
      prepared.seats.flatMap(seat => (seat.price === null ? [] : [{ judge: seat.judge, price: seat.price }])),
      seat =>
        Effect.map(
          makePairwise({
            ask: request => kernel.invoke(evalsAsk, request),
            model: seat.judge.model,
            account: seat.judge.account,
            budgetMicros: seat.judge.budgetMicros,
            price: seat.price,
          }),
          pairwise => ({ label: judgeLabel(seat.judge), pairwise }),
        ),
    )
    const other = { a: 'b', b: 'a' } as const
    const toSide = (pick: PairwisePick, first: 'a' | 'b') => {
      if (pick.winner === null || pick.winner === 'tie') return pick.winner

      return pick.winner === '1' ? first : other[first]
    }
    const paired = [...aRows.entries()].flatMap(([key, aRow]) => {
      const bRow = bRows.get(key)
      const task = tasks.get(aRow.task)
      return bRow === undefined || task === undefined || isTrigger(task) ? [] : [{ task, aRow, bRow }]
    })
    const pairs = yield* Effect.forEach(paired, ({ task, aRow, bRow }) =>
      Effect.gen(function* () {
        const base = { task: task.id, attempt: aRow.attempt, aScore: aRow.score, bScore: bRow.score }
        if (panel.length === 0 || aRow.submission === null || bRow.submission === null)
          return { ...base, firstOrder: null, secondOrder: null, winner: null, reason: 'not judged' } satisfies PairVerdict
        const prompt = task.prompt
        // The rubric is the task's definition of done: without it the judge cannot credit a convention the prompt leaves unsaid.
        const rubrics = task.scorers.flatMap(scorer => (scorer.type === 'judge' ? [scorer.rubric] : []))
        const requires = rubrics.length === 0 ? null : rubrics.join('\n\n')
        // Which side is shown first is drawn per pair, and the second call swaps them: the judge never learns a side's place.
        const aFirst = yield* Random.nextBoolean
        const first = aFirst ? 'a' : 'b'
        const second = aFirst ? 'b' : 'a'
        const sub = { a: aRow.submission, b: bRow.submission }
        // Every judge reads the pair in the same two orders, side by side in time.
        const votes = yield* Effect.forEach(
          panel,
          ({ label, pairwise }) =>
            Effect.gen(function* () {
              const one = yield* pairwise.compare({ prompt, requires, first: sub[first], second: sub[second] })
              const two = yield* pairwise.compare({ prompt, requires, first: sub[second], second: sub[first] })
              const firstOrder = toSide(one, first)
              const secondOrder = toSide(two, second)
              const pick = firstOrder === null || secondOrder === null ? null : firstOrder === secondOrder ? firstOrder : 'tie'
              // The judge names what it was shown ("Submission 1"); a reader knows the sides as A and B.
              const oneReason = JudgeReason.sideNamed(one.reason, first)
              const twoReason = JudgeReason.sideNamed(two.reason, second)
              const reason =
                firstOrder !== null && secondOrder !== null && firstOrder !== secondOrder
                  ? `Tie: the judge flipped its pick when the order was swapped (${oneReason} / ${twoReason}).`
                  : (firstOrder === null ? oneReason : twoReason) || oneReason

              return {
                judge: label,
                firstOrder: aFirst ? firstOrder : secondOrder,
                secondOrder: aFirst ? secondOrder : firstOrder,
                pick,
                reason,
              }
            }),
          { concurrency: 'unbounded' },
        )
        const chairVote = votes[0]
        if (chairVote === undefined) return { ...base, firstOrder: null, secondOrder: null, winner: null, reason: 'not judged' } satisfies PairVerdict
        if (votes.length === 1)
          return {
            ...base,
            firstOrder: chairVote.firstOrder,
            secondOrder: chairVote.secondOrder,
            winner: chairVote.pick,
            reason: chairVote.reason,
          } satisfies PairVerdict
        const winner = majorityOf(votes.map(vote => vote.pick))
        const tally = (pick: 'a' | 'b' | 'tie') => votes.filter(vote => vote.pick === pick).length
        const cast = votes.filter(vote => vote.pick !== null).length
        const backing = votes.find(vote => vote.pick === winner)
        const reason =
          winner === null
            ? `No judge answered: ${chairVote.reason}`
            : winner === 'tie' && backing === undefined
              ? `Split council: A ${tally('a')}, B ${tally('b')}, tie ${tally('tie')}.`
              : `${tally(winner)} of ${cast} judges ${winner === 'tie' ? 'called a tie' : `picked ${winner.toUpperCase()}`}: ${backing?.reason ?? ''}`

        return {
          ...base,
          firstOrder: chairVote.firstOrder,
          secondOrder: chairVote.secondOrder,
          winner,
          reason,
          votes,
        } satisfies PairVerdict
      }),
    )

    const deltas = pairs.map(pair => pair.aScore - pair.bScore)
    const delta = Stats.pairedDelta(deltas)
    const judgedPairs = pairs.filter(pair => pair.winner !== null)
    const aPoints = judgedPairs.reduce((total, pair) => total + (pair.winner === 'a' ? 1 : pair.winner === 'tie' ? 0.5 : 0), 0)
    const win = Stats.wilson(aPoints, judgedPairs.length)
    const verdict = Stats.verdict({ delta, win })

    const summaryOf = (label: 'a' | 'b', player: Player, side: Side) => {
      const rows = ran.results.filter(row => row.config === label)
      const line = ran.summary.find(each => each.config === label)
      return {
        player: playerId(player),
        skill: player.kind === 'none' ? null : player.name,
        hash: player.kind === 'none' ? null : player.hash,
        // Kept so a rematch can play the same sides again.
        ...(side === 'none' ? {} : { source: 'skill' in side ? side.skill : side.dir }),
        runs: line?.runs ?? 0,
        passed: line?.passed ?? 0,
        score: line?.score ?? 0,
        costMicros: line?.costMicros ?? 0,
        inputTokens: line?.inputTokens ?? 0,
        outputTokens: line?.outputTokens ?? 0,
        millis: line?.millis ?? 0,
        loaded: rows.filter(row => row.skillsLoaded.includes(prepared.seat)).length,
      }
    }
    const triggersOf = (label: 'a' | 'b', player: Player) => {
      const rows = ran.results.filter(row => row.config === label)
      const cases = rows.flatMap(row => {
        const want = Option.fromNullishOr(tasks.get(row.task)).pipe(Option.flatMapNullishOr(task => shouldLoad(task, prepared.seat)))
        return Option.toArray(Option.map(want, load => ({ load, loaded: row.skillsLoaded.includes(prepared.seat) })))
      })
      const rate = (load: boolean) => {
        const of = cases.filter(each => each.load === load)
        return player.kind === 'none' || of.length === 0 ? null : of.filter(each => each.loaded === load).length / of.length
      }
      return { recall: rate(true), specificity: rate(false), cases: cases.length }
    }
    const aSummary = summaryOf('a', prepared.a, input.a)
    const bSummary = summaryOf('b', prepared.b, input.b ?? 'none')
    const pct = (value: number) => `${Math.round(value * 100)} %`
    const signed = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}`
    const evidence = [
      `score ${signed(delta.mean)} [${signed(delta.low)}, ${signed(delta.high)}] over ${deltas.length} ${deltas.length === 1 ? 'pair' : 'pairs'}`,
      ...(win === null ? [] : [`A won ${pct(win.rate)} of ${judgedPairs.length} judged pairs [${pct(win.low)}, ${pct(win.high)}]`]),
    ].join('; ')
    const summary =
      verdict === 'unclear'
        ? `No side wins beyond chance: ${evidence}.${deltas.length < 3 ? ' Play more tasks or repeats: under three pairs nothing is decided.' : ''}`
        : `${verdict === 'a' ? aSummary.player : bSummary.player} wins: ${evidence}.`
    const at = yield* Clock.currentTimeMillis
    const chair = chairOf(input)
    const panelSpent = (yield* Effect.forEach(panel, seat => seat.pairwise.spent)).reduce((total, spent) => total + spent, 0)
    const match: Match = {
      id: `match-${ran.evalId}`,
      at,
      evalId: ran.evalId,
      dry: input.dry === true,
      mode: prepared.mode,
      model: input.model ?? null,
      ...(input.account === undefined ? {} : { account: input.account }),
      ...(chair?.account === undefined ? {} : { judgeAccount: chair.account }),
      judgeModel: chair === undefined ? null : judgeLabel(chair),
      ...(prepared.seats.length === 0
        ? {}
        : {
            judges: prepared.seats.map(seat =>
              seat.judge.account === undefined ? { model: seat.judge.model } : { model: seat.judge.model, account: seat.judge.account },
            ),
          }),
      a: aSummary,
      b: bSummary,
      triggers: { a: triggersOf('a', prepared.a), b: triggersOf('b', prepared.b) },
      pairs,
      scoreDelta: delta.mean,
      scoreDeltaLow: delta.low,
      scoreDeltaHigh: delta.high,
      winRate: win?.rate ?? null,
      winRateLow: win?.low ?? null,
      winRateHigh: win?.high ?? null,
      judgeCostMicros: panelSpent + ran.results.reduce((total, row: EvalResult) => total + row.judgeCostMicros, 0),
      verdict,
      summary,
    }
    yield* store.record(match)

    return match
  })

  const matches = Effect.fn('skillbench matches')(function* (input: typeof skillbenchMatches.input.Type) {
    const rows = yield* store.list({ skill: input.skill ?? null, limit: input.limit ?? 50, includeDry: true })

    return rows.map(match => ({
      id: match.id,
      at: match.at,
      a: match.a.player,
      b: match.b.player,
      verdict: match.verdict,
      scoreDelta: match.scoreDelta,
      scoreDeltaLow: match.scoreDeltaLow,
      scoreDeltaHigh: match.scoreDeltaHigh,
      winRate: match.winRate,
      judgeOpen: match.winRate !== null && (match.winRateLow ?? 0) <= 0.5 && (match.winRateHigh ?? 1) >= 0.5,
      runs: match.a.runs + match.b.runs,
      dry: match.dry,
    }))
  })

  const match = (input: { readonly id?: string }) => store.one(input.id ?? null)

  /**
   * Elo over every pair of every stored match, oldest first: the judge's verdict where there is one, else the higher
   * score, so a match played without a judge still ranks.
   */
  const leaderboard = Effect.fn('skillbench leaderboard')(function* (input: typeof skillbenchLeaderboard.input.Type) {
    const all = yield* store.list({ skill: null, limit: 100_000, includeDry: input.includeDry === true })
    const played = all.toReversed()
    const games = played.map(each => ({
      id: each.id,
      outcomes: each.pairs.map(pair => ({
        a: each.a.player,
        b: each.b.player,
        winner: pair.winner ?? (pair.aScore > pair.bScore ? 'a' : pair.aScore < pair.bScore ? 'b' : 'tie'),
      })),
    }))
    const outcomes = games.flatMap(game => game.outcomes)
    const skills = new Map(played.flatMap(each => [[each.a.player, each.a.skill] as const, [each.b.player, each.b.skill] as const]))
    const counts = new Map<string, number>()
    for (const each of played) for (const player of new Set([each.a.player, each.b.player])) counts.set(player, (counts.get(player) ?? 0) + 1)

    // A skill's versions numbered by the first match each played, oldest first: `release-notes v2` reads better than a hash.
    const versions = new Map<string, number>()
    const seen = new Map<string, number>()
    for (const each of played)
      for (const side of [each.a, each.b])
        if (side.skill !== null && !versions.has(side.player)) {
          const next = (seen.get(side.skill) ?? 0) + 1
          seen.set(side.skill, next)
          versions.set(side.player, next)
        }
    const versionOf = (player: string) => {
      const skill = skills.get(player) ?? null
      const version = versions.get(player)
      return skill === null || version === undefined || (seen.get(skill) ?? 0) < 2 ? {} : { version }
    }

    // Each match's rating move per player, newest first, with the match's result for that player: settled as the card
    // settles it (the score clears chance, the judge's interval clears 50 %, not dry), else open.
    const byMatch = new Map(played.map(each => [each.id, each] as const))
    const recent = new Map<string, Array<{ match: string; change: number; result: 'win' | 'loss' | 'open' }>>()
    const changes = Stats.eloChanges(games)
    for (const change of changes.toReversed()) {
      const each = byMatch.get(change.id)
      const list = recent.get(change.player) ?? []
      if (each === undefined || list.length >= 10) continue
      const seat = each.a.player === change.player ? 'a' : 'b'
      const judgeOpen = each.winRate !== null && (each.winRateLow ?? 0) <= 0.5 && (each.winRateHigh ?? 1) >= 0.5
      const settled = each.verdict !== 'unclear' && !judgeOpen && !each.dry
      list.push({ match: change.id, change: change.change, result: settled ? (each.verdict === seat ? 'win' : 'loss') : 'open' })
      recent.set(change.player, list)
    }

    return Stats.elo(outcomes).map(row => ({
      ...row,
      skill: skills.get(row.player) ?? null,
      ...versionOf(row.player),
      matches: counts.get(row.player) ?? 0,
      recent: recent.get(row.player) ?? [],
    }))
  })

  return { lint, resolveSource, estimate, run, matches, match, leaderboard }
}
