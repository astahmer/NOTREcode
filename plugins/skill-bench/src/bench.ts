import {
  type EvalConfig,
  type EvalResult,
  evalsAsk,
  evalsEstimate,
  evalsProgress,
  evalsRoutes,
  evalsRun,
  evalsTasks,
  type EvalTask,
} from '@notrecode/evals/contracts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsList } from '@notrecode/models/contracts'
import { skillsGet } from '@notrecode/skills/contracts'
import { Clock, Effect, Fiber, type FileSystem, Option, type Path, Random, Schema, Stream, SubscriptionRef } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ContestRanking } from './contest.ts'
import {
  type LiveMatch,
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
import { lintSkill, outsideReferences } from './lint.ts'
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

/** A player's key in a match: A and B, then the rest of a contest. */
const entrantKeys = ['a', 'b', 'c', 'd', 'e', 'f'] as const
type EntrantKey = (typeof entrantKeys)[number]

/** One who plays: its key, its place in the plan, what it was asked as and what that resolved to. */
interface Entrant {
  readonly key: EntrantKey
  readonly index: number
  readonly from: Side
  readonly player: Player
}

/** The most configurations one eval takes: every player on every agent. */
const maxConfigs = 8

type Judge = NonNullable<Plan['judge']>

/** A judge as a reader names it: the API model, or `model on account`. */
const judgeLabel = (judge: { readonly model: string; readonly account?: string | undefined }) =>
  judge.account === undefined ? judge.model : `${judge.model} on ${judge.account}`

/**
 * A council's pick of a pair: the side more than half the judges that answered picked, else a tie. One judge decides
 * alone, as before; three split one each, or two ties against one side, call it a tie.
 */
type AgentRoute = NonNullable<Plan['agents']>[number]

/**
 * An agent as a reader and the leaderboard name it: its model (or its CLI's default) and the account it runs on, else
 * the agent it runs with. A match stored before agents were named is read through the same name from its `model` and
 * `account`.
 */
const agentLabel = (route: { readonly model?: string | null | undefined; readonly account?: string | undefined; readonly agent?: string | undefined }) => {
  const model = route.model ?? (route.account === undefined ? 'default model' : 'CLI default')
  return route.account !== undefined ? `${model} on ${route.account}` : route.agent === undefined ? model : `${model} · ${route.agent}`
}

/** The one agent of a match stored before pairs named theirs. */
const matchAgent = (match: Match) => agentLabel({ model: match.model, account: match.account })

/** The agent a pair was played on. */
const pairAgent = (match: Match, pair: PairVerdict) => pair.agent ?? matchAgent(match)

/** The agents a match was played on, in plan order. */
const agentsOf = (match: Match) => match.agents?.map(each => each.label) ?? [matchAgent(match)]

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
  /** The match in play, or the last one played, for skillbench.live. */
  readonly live: SubscriptionRef.SubscriptionRef<LiveMatch | null>
}

/**
 * Skill matches on top of evals: two sides (or the three to six of a contest) play the same tasks through `evals.run` (each run isolated, budgeted and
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

    const found = yield* Effect.filter(outsideReferences(read.files), target =>
      fs.exists(path.resolve(read.path, target.replace(/\\/g, '/').split('#')[0] ?? '')).pipe(Effect.orElseSucceed(() => false)),
    )

    return lintSkill({ ...read, outside: new Set(found) })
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
      const sides = [input.a, input.b ?? 'none', ...(input.more ?? [])]
      const entrants: ReadonlyArray<Entrant> = yield* Effect.forEach(
        entrantKeys.flatMap((key, index) => (sides[index] === undefined ? [] : [{ key, index, from: sides[index] }])),
        entrant => Effect.map(resolveSide(entrant.from), player => ({ ...entrant, player })),
      )
      const skills = entrants.flatMap(({ player }) => (player.kind === 'skill' ? [player] : []))
      const [first] = skills
      if (first === undefined)
        return yield* new SkillBenchRefused({
          message: 'neither side has a skill',
          hint: 'Give `a` a skill: `{ "skill": "<name>" }` or `{ "dir": "/abs/path" }`.',
        })
      const same = skills.find((skill, index) => skills.findIndex(other => other.hash === skill.hash) !== index)
      if (same !== undefined)
        return yield* new SkillBenchRefused({
          message: entrants.length === 2 ? `both sides are the same skill (${playerId(same)})` : `two players are the same skill (${playerId(same)})`,
          hint: 'Play it against another version, another skill, or "none".',
        })
      if (entrants.length - skills.length > 1)
        return yield* new SkillBenchRefused({ message: 'the baseline "none" is in the contest twice', hint: 'Give "none" once: `b` is "none" when left out.' })
      // Every player sits in one seat: the folder name the agent loads a skill by. Routing then reads only each player's
      // description, the tasks' trigger cases name one skill for all, and the judge never sees which player is which.
      const seat = first.name
      if (!skillName.test(seat))
        return yield* new SkillBenchRefused({
          message: `${seat} is not a skill name a run can install`,
          hint: 'Name the skill folder with lower case letters, digits, dots, dashes or underscores.',
        })
      const names = new Set(skills.map(skill => skill.name))
      // Every two players meet once.
      const duels = entrants.flatMap((x, at) => entrants.slice(at + 1).map(y => ({ a: x, b: y })))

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
      const single = [input.model, input.preset, input.agent, input.price, input.account].some(field => field !== undefined)
      if (input.agents !== undefined && single)
        return yield* new SkillBenchRefused({
          message: 'the plan names both `agents` and a single agent’s `model`, `account`, `agent`, `preset` or `price`',
          hint: 'Put every agent in `agents`, or play one agent with the single fields.',
        })
      const routes: ReadonlyArray<AgentRoute> = input.agents ?? [
        {
          ...(input.model === undefined ? {} : { model: input.model }),
          ...(input.preset === undefined ? {} : { preset: input.preset }),
          ...(input.agent === undefined ? {} : { agent: input.agent }),
          ...(input.price === undefined ? {} : { price: input.price }),
          ...(input.account === undefined ? {} : { account: input.account }),
        },
      ]
      const labels = routes.map(agentLabel)
      const twice = labels.find((label, index) => labels.indexOf(label) !== index)
      if (twice !== undefined)
        return yield* new SkillBenchRefused({ message: `${twice} is in the plan twice`, hint: 'Give each agent once; repeats play it more.' })
      if (routes.length * entrants.length > maxConfigs)
        return yield* new SkillBenchRefused({
          message: `${entrants.length} players on ${routes.length} agents is ${routes.length * entrants.length} configurations, over the ${maxConfigs} one eval takes`,
          hint: 'Play fewer agents, or fewer players.',
        })
      // One agent keeps the configurations `a` and `b`; several number theirs, `a-1`, `b-1`, `a-2` …
      const lineup = routes.map((route, index) => ({
        route,
        label: labels[index] ?? '',
        config: (side: EntrantKey) => (routes.length === 1 ? side : `${side}-${index + 1}`),
      }))
      const mode = input.mode ?? 'installed'
      const configOf = ({ key, player }: Entrant, agent: (typeof lineup)[number]): EvalConfig => ({
        label: agent.config(key),
        ...agent.route,
        skill: player.kind === 'none' ? 'none' : { name: seat, files: player.files, mode },
      })
      const repeats = input.repeats ?? 3
      const evalPlan = {
        tasks: chosen.map(task => task.id),
        configs: lineup.flatMap(agent => entrants.map(entrant => configOf(entrant, agent))),
        repeats,
        budgetMicros: input.budgetMicros,
        keep: true,
        ...(input.dry === undefined ? {} : { dry: input.dry }),
        ...(chair === undefined ? {} : { judge: chair }),
        ...(input.timeoutSeconds === undefined ? {} : { timeoutSeconds: input.timeoutSeconds }),
        ...(input.parallel === undefined ? {} : { parallel: input.parallel }),
      }
      const estimate = yield* kernel.invoke(evalsEstimate, evalPlan).pipe(Effect.mapError(fromEval))

      const judged = chosen.filter(task => !isTrigger(task))
      const comparisons = judges.length === 0 ? 0 : judged.length * repeats * 2 * lineup.length * duels.length
      const priceOf = yield* listedPrices
      // Accounts a judge names must be ones evals can sign in as a judge: a typo refuses here, not mid-match.
      const accountRoutes = yield* kernel.invoke(evalsRoutes, {}).pipe(Effect.option)
      const judging = (account: string) =>
        Option.match(accountRoutes, { onNone: () => true, onSome: read => read.accounts.some(each => each.id === account && each.judges) })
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
            `the judge account ${seat.judge.account} is not a claude or codex account of evals.accounts or AI accounts: \`notre evals routes\` lists the ones that can judge`,
          )
        if (seat.price === null && comparisons > 0)
          refusals.push(`the judge ${label} has no known price, so its pairwise budget cannot be held: give the judge a \`price\``)
        if (comparisons > 0 && perCall * comparisons > seat.judge.budgetMicros)
          refusals.push(
            `${comparisons} pairwise comparisons by ${label} are estimated at ${perCall * comparisons} µ$, over its budget of ${seat.judge.budgetMicros} µ$: raise its budgetMicros, or play fewer repeats${entrants.length === 2 ? '' : ' or players'}`,
          )
      }
      const pairwiseMicros = seats.reduce((total, seat) => total + (seat.price === null ? 0 : pairwiseGuessMicros(seat.price) * comparisons), 0)

      return {
        entrants,
        duels,
        seat,
        mode,
        chosen,
        evalPlan,
        seats,
        lineup,
        estimate: {
          tasks: chosen.map(task => task.id),
          runs: estimate.runs.length,
          duels: duels.length,
          comparisons,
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

    // The live board: each config label is one player on one agent, so a graded run lands in its player's lane.
    const startedAt = yield* Clock.currentTimeMillis
    const key = `live-${startedAt.toString(36)}-${(yield* Random.nextIntBetween(0, 36 ** 4)).toString(36)}`
    const seatOf = new Map(
      prepared.lineup.flatMap(agent => prepared.entrants.map(({ key, index }) => [agent.config(key), { player: index, agent: agent.label }] as const)),
    )
    const placed = <T extends { readonly config: string }>(row: T) => {
      const seat = seatOf.get(row.config)
      return seat === undefined ? [] : [{ ...row, ...seat }]
    }
    const setLive = (change: (current: LiveMatch) => LiveMatch) =>
      SubscriptionRef.update(services.live, current => (current === null || current.key !== key ? current : change(current)))
    yield* SubscriptionRef.set(services.live, {
      key,
      startedAt,
      players: prepared.entrants.map(entrant => playerId(entrant.player)),
      agents: prepared.lineup.map(agent => agent.label),
      phase: 'playing',
      runs: { total: shown.runs, done: [], running: [] },
      pairs: { total: 0, done: [] },
      matchId: null,
      winner: null,
      summary: '',
    })
    const follower = yield* kernel.stream(evalsProgress, { key }).pipe(
      Stream.runForEach(progress =>
        progress === null
          ? Effect.void
          : setLive(current => ({
              ...current,
              runs: {
                total: progress.total,
                done: progress.done.flatMap(row =>
                  placed(row).map(each => ({
                    task: each.task,
                    player: each.player,
                    agent: each.agent,
                    attempt: each.attempt,
                    pass: each.pass,
                    score: each.score,
                  })),
                ),
                running: progress.running.flatMap(row =>
                  placed(row).map(each => ({ task: each.task, player: each.player, agent: each.agent, attempt: each.attempt })),
                ),
              },
            })),
      ),
      // The board is a view: a feed that breaks leaves the match playing.
      Effect.ignore,
      Effect.forkChild,
    )
    const failed = (message: string) => setLive(current => ({ ...current, phase: 'failed', summary: message }))

    const ran = yield* kernel.invoke(evalsRun, { ...prepared.evalPlan, acceptTotalMicros: shown.evalMicros, progressKey: key }).pipe(
      Effect.mapError(fromEval),
      Effect.ensuring(Fiber.interrupt(follower)),
      Effect.tapError(error => failed(error.message)),
    )
    const byCell = (label: string) => new Map(ran.results.filter(row => row.config === label).map(row => [`${row.task}#${row.attempt}`, row] as const))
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
    // A pair is one task and attempt on one agent: both players' runs there, never one agent's run against another's.
    // Each player ran once; its runs are read again in every duel it plays.
    const bouts = prepared.duels.map(duel => ({
      duel,
      paired: prepared.lineup.flatMap(agent => {
        const bRows = byCell(agent.config(duel.b.key))
        return [...byCell(agent.config(duel.a.key)).entries()].flatMap(([cell, aRow]) => {
          const bRow = bRows.get(cell)
          const task = tasks.get(aRow.task)
          return bRow === undefined || task === undefined || isTrigger(task) ? [] : [{ agent: agent.label, task, aRow, bRow }]
        })
      }),
    }))
    type Bout = (typeof bouts)[number]
    yield* setLive(current => ({
      ...current,
      phase: 'judging',
      runs: {
        total: ran.results.length,
        done: ran.results.flatMap(row =>
          placed(row).map(each => ({ task: each.task, player: each.player, agent: each.agent, attempt: each.attempt, pass: each.pass, score: each.score })),
        ),
        running: [],
      },
      pairs: { total: bouts.reduce((total, bout) => total + bout.paired.length, 0), done: [] },
    }))
    const judgePair = (duel: Bout['duel'], { agent, task, aRow, bRow }: Bout['paired'][number]) =>
      Effect.gen(function* () {
        const base = { agent, task: task.id, attempt: aRow.attempt, aScore: aRow.score, bScore: bRow.score }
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
      }).pipe(
        Effect.tap(verdict =>
          setLive(current => ({
            ...current,
            pairs: {
              ...current.pairs,
              done: [
                ...current.pairs.done,
                {
                  a: duel.a.index,
                  b: duel.b.index,
                  task: verdict.task,
                  agent: verdict.agent,
                  attempt: verdict.attempt,
                  winner: verdict.winner,
                  aScore: verdict.aScore,
                  bScore: verdict.bScore,
                },
              ],
            },
          })),
        ),
      )

    // The score difference, the win rate and the verdict of some pairs: every pair, or one agent's.
    const resultOf = (some: ReadonlyArray<PairVerdict>) => {
      const deltas = some.map(pair => pair.aScore - pair.bScore)
      const delta = Stats.pairedDelta(deltas)
      const judgedPairs = some.filter(pair => pair.winner !== null)
      const aPoints = judgedPairs.reduce((total, pair) => total + (pair.winner === 'a' ? 1 : pair.winner === 'tie' ? 0.5 : 0), 0)
      const win = Stats.wilson(aPoints, judgedPairs.length)
      return { deltas, delta, judgedPairs, win, verdict: Stats.verdict({ delta, win }) }
    }
    const configsOf = ({ key }: Entrant) => new Set(prepared.lineup.map(agent => agent.config(key)))
    /** A player's runs and summary lines over every agent: counts add up, the score is the mean over all its runs. */
    const pooled = (labels: ReadonlySet<string>) => {
      const lines = ran.summary.filter(each => labels.has(each.config))
      const sum = (pick: (line: (typeof lines)[number]) => number) => lines.reduce((total, line) => total + pick(line), 0)
      const runs = sum(line => line.runs)
      return {
        runs,
        passed: sum(line => line.passed),
        score: runs === 0 ? 0 : sum(line => line.score * line.runs) / runs,
        costMicros: sum(line => line.costMicros),
        inputTokens: sum(line => line.inputTokens),
        outputTokens: sum(line => line.outputTokens),
        millis: sum(line => line.millis),
      }
    }
    const summaryOf = (entrant: Entrant) => {
      const { player, from } = entrant
      const labels = configsOf(entrant)
      const rows = ran.results.filter(row => labels.has(row.config))
      const line = pooled(labels)
      return {
        player: playerId(player),
        skill: player.kind === 'none' ? null : player.name,
        hash: player.kind === 'none' ? null : player.hash,
        // Kept so a rematch can play the same sides again.
        ...(from === 'none' ? {} : { source: 'skill' in from ? from.skill : from.dir }),
        ...line,
        loaded: rows.filter(row => row.skillsLoaded.includes(prepared.seat)).length,
      }
    }
    const triggersOf = (entrant: Entrant) => {
      const { player } = entrant
      const labels = configsOf(entrant)
      const rows = ran.results.filter(row => labels.has(row.config))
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
    const pct = (value: number) => `${Math.round(value * 100)} %`
    const signed = (value: number) => `${value >= 0 ? '+' : ''}${value.toFixed(2)}`
    const chair = chairOf(input)
    const spentSoFar = Effect.map(
      Effect.forEach(panel, seat => seat.pairwise.spent),
      spent => spent.reduce((total, each) => total + each, 0),
    )
    const matchOf = (at: number, duel: Bout['duel'], pairs: ReadonlyArray<PairVerdict>, judgingMicros: number) => {
      const { deltas, delta, judgedPairs, win, verdict } = resultOf(pairs)
      const aSummary = summaryOf(duel.a)
      const bSummary = summaryOf(duel.b)
      const graded = new Set([...configsOf(duel.a), ...configsOf(duel.b)])
      const evidence = [
        `score ${signed(delta.mean)} [${signed(delta.low)}, ${signed(delta.high)}] over ${deltas.length} ${deltas.length === 1 ? 'pair' : 'pairs'}`,
        ...(win === null ? [] : [`A won ${pct(win.rate)} of ${judgedPairs.length} judged pairs [${pct(win.low)}, ${pct(win.high)}]`]),
      ].join('; ')
      const summary =
        verdict === 'unclear'
          ? `No side wins beyond chance: ${evidence}.${deltas.length < 3 ? ' Play more tasks or repeats: under three pairs nothing is decided.' : ''}`
          : `${verdict === 'a' ? aSummary.player : bSummary.player} wins: ${evidence}.`
      const match: Match = {
        // A match of two is its eval; a contest's duels say who met.
        id: prepared.duels.length === 1 ? `match-${ran.evalId}` : `match-${ran.evalId}-${duel.a.key}${duel.b.key}`,
        at,
        evalId: ran.evalId,
        dry: input.dry === true,
        mode: prepared.mode,
        model: input.agents === undefined ? (input.model ?? null) : null,
        ...(input.account === undefined ? {} : { account: input.account }),
        ...(prepared.lineup.length < 2
          ? {}
          : {
              agents: prepared.lineup.map(agent => {
                const own = resultOf(pairs.filter(pair => pair.agent === agent.label))
                const sideOf = ({ key }: Entrant) => {
                  const line = pooled(new Set([agent.config(key)]))
                  return { runs: line.runs, passed: line.passed, score: line.score }
                }
                return {
                  label: agent.label,
                  model: agent.route.model ?? null,
                  ...(agent.route.account === undefined ? {} : { account: agent.route.account }),
                  ...(agent.route.agent === undefined ? {} : { agent: agent.route.agent }),
                  a: sideOf(duel.a),
                  b: sideOf(duel.b),
                  scoreDelta: own.delta.mean,
                  scoreDeltaLow: own.delta.low,
                  scoreDeltaHigh: own.delta.high,
                  winRate: own.win?.rate ?? null,
                  winRateLow: own.win?.low ?? null,
                  winRateHigh: own.win?.high ?? null,
                  verdict: own.verdict,
                }
              }),
            }),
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
        triggers: { a: triggersOf(duel.a), b: triggersOf(duel.b) },
        pairs,
        scoreDelta: delta.mean,
        scoreDeltaLow: delta.low,
        scoreDeltaHigh: delta.high,
        winRate: win?.rate ?? null,
        winRateLow: win?.low ?? null,
        winRateHigh: win?.high ?? null,
        judgeCostMicros: judgingMicros + ran.results.reduce((total, row: EvalResult) => total + (graded.has(row.config) ? row.judgeCostMicros : 0), 0),
        verdict,
        summary,
      }

      return match
    }
    const judged = yield* Effect.forEach(bouts, ({ duel, paired }) =>
      Effect.gen(function* () {
        const before = yield* spentSoFar
        const pairs = yield* Effect.forEach(paired, pair => judgePair(duel, pair))

        return { duel, pairs, judgingMicros: (yield* spentSoFar) - before }
      }),
    )
    const at = yield* Clock.currentTimeMillis
    const played = judged.map(({ duel, pairs, judgingMicros }) => matchOf(at, duel, pairs, judgingMicros))
    const [only] = played
    if (only === undefined) return yield* new SkillBenchFailure({ message: 'the match had no duel to judge', hint: 'Estimate the match again, then play it.' })
    const contest = played.length === 1 ? undefined : ContestRanking.of({ id: ran.evalId, duels: played })
    const headline = contest === undefined ? only : { ...(ContestRanking.headline(contest, played) ?? only), contest }
    // The headline is written last, so it is the newest match a reader opens.
    yield* store.record([...played.filter(each => each.id !== headline.id).map(each => (contest === undefined ? each : { ...each, contest })), headline])
    const winner = contest === undefined ? (headline.verdict === 'unclear' ? null : headline[headline.verdict].player) : contest.winner
    yield* setLive(current => {
      const at_ = winner === null ? -1 : current.players.indexOf(winner)
      return { ...current, phase: 'done', matchId: headline.id, winner: at_ < 0 ? null : at_, summary: contest?.summary ?? headline.summary }
    })

    return headline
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
      judgeOpen: Stats.judgeOpen(match),
      runs: match.a.runs + match.b.runs,
      dry: match.dry,
      agents: agentsOf(match),
      ...(match.contest === undefined ? {} : { contest: { id: match.contest.id, players: match.contest.ranking.length } }),
    }))
  })

  const match = (input: { readonly id?: string }) => store.one(input.id ?? null)

  /**
   * Elo over every pair of every stored match, oldest first: the judge's verdict where there is one, else the higher
   * score, so a match played without a judge still ranks.
   */
  const leaderboard = Effect.fn('skillbench leaderboard')(function* (input: typeof skillbenchLeaderboard.input.Type) {
    const all = yield* store.list({ skill: null, limit: 100_000, includeDry: input.includeDry === true })
    const everyMatch = all.toReversed()
    // On one agent: each match cut to the pairs played there, with that agent's own verdict; a match it sat out drops.
    const played =
      input.agent === undefined
        ? everyMatch
        : everyMatch.flatMap(each => {
            const own = each.pairs.filter(pair => pairAgent(each, pair) === input.agent)
            const result = each.agents?.find(agent => agent.label === input.agent)
            if (own.length === 0) return []
            return [
              {
                ...each,
                pairs: own,
                ...(result === undefined
                  ? {}
                  : { verdict: result.verdict, winRate: result.winRate, winRateLow: result.winRateLow, winRateHigh: result.winRateHigh }),
              },
            ]
          })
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
    // Numbered over every match, so a version reads the same on every agent's board.
    for (const each of everyMatch)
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
      const settled = each.verdict !== 'unclear' && !Stats.judgeOpen(each) && !each.dry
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
