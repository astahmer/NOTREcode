import { Duration, Effect, type FileSystem, JsonSchema, Option, type Path, Schema, SchemaRepresentation, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { EvalTask, ScoreLine, Scorer } from './options.ts'

/** What a judge is asked and answers; the runner binds it to a model and a budget. */
interface JudgeRequest {
  readonly prompt: string
  readonly rubric: string
  readonly submission: string
}
export type Judge = (request: JudgeRequest) => Effect.Effect<{ readonly score: number; readonly reason: string }>

/** What a run left for its scorers: its workspace, its final reply and the skills its turn loaded. */
interface ScoreInput {
  readonly workspace: string
  readonly task: EvalTask
  readonly reply: string
  readonly judge: Judge
  readonly skillsLoaded: ReadonlyArray<string>
}

interface ScorerServices {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}

const labelOf = (scorer: Scorer) => {
  switch (scorer.type) {
    case 'file-equals':
      return `${scorer.path} equals`
    case 'file-contains':
      return `${scorer.path} ${scorer.not === true ? 'lacks' : 'contains'} ${JSON.stringify(scorer.text)}`
    case 'file-matches':
      return `${scorer.path} matches /${scorer.pattern}/${scorer.flags ?? ''}`
    case 'command':
      return `\`${scorer.run}\``
    case 'json-schema':
      return `${scorer.path} fits its schema`
    case 'skill-loaded':
      return `${scorer.not === true ? 'skips' : 'loads'} skill ${scorer.name}`
    case 'judge':
      return 'judge'
  }
}

const verdict = (ok: boolean, reason: string) => ({ score: ok ? 1 : 0, reason: ok ? '' : reason })

/** A JSON Schema document as an Effect Schema; patterns are skipped, as task data may carry any regular expression. */
const schemaOf = (document: Readonly<Record<string, Schema.Json>>) =>
  Schema.make<Schema.Codec<unknown, unknown>>(
    SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(document), { patterns: 'ignore' }).ast,
  )

/**
 * Grades what a run left in its workspace: every scorer of the task scores 0 to 1, the task's score is their mean
 * weighted by `weight` (default 1), and the run passes when it reaches `threshold` (default 1). A check that cannot run
 * (a missing file, a command that does not start) scores 0 with the reason instead of failing the eval.
 */
export const makeScorers = (services: ScorerServices) => {
  const fs = services.fs
  const path = services.path

  const read = (workspace: string, file: string) => fs.readFileString(path.join(workspace, file)).pipe(Effect.option)

  const command = (workspace: string, scorer: Extract<Scorer, { readonly type: 'command' }>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* services.spawner.spawn(
          ChildProcess.make('sh', ['-c', scorer.run], { cwd: workspace, extendEnv: true, stdout: 'pipe', stderr: 'pipe', forceKillAfter: '1 second' }),
        )
        const [output, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(Stream.merge(handle.stdout, handle.stderr))), handle.exitCode], {
          concurrency: 'unbounded',
        })

        return { output, exitCode: Number(exitCode) }
      }),
    ).pipe(
      Effect.timeoutOption(Duration.seconds(scorer.timeoutSeconds ?? 120)),
      Effect.map(ran => {
        if (Option.isNone(ran)) return verdict(false, `timed out after ${scorer.timeoutSeconds ?? 120} s`)
        const expected = scorer.exitCode ?? 0
        const tail = ran.value.output.trim().split('\n').slice(-3).join(' / ')
        return verdict(ran.value.exitCode === expected, `exited ${ran.value.exitCode}, expected ${expected}${tail === '' ? '' : `: ${tail}`}`)
      }),
      Effect.catch(error => Effect.succeed(verdict(false, `did not start: ${error.message}`))),
    )

  const scoreOne = (input: ScoreInput, scorer: Scorer) =>
    Effect.gen(function* () {
      const missing = (file: string) => verdict(false, `${file} is missing`)
      switch (scorer.type) {
        case 'file-equals': {
          const actual = yield* read(input.workspace, scorer.path)
          return Option.isNone(actual) ? missing(scorer.path) : verdict(actual.value === scorer.content, `${scorer.path} differs from the expected contents`)
        }
        case 'file-contains': {
          const actual = yield* read(input.workspace, scorer.path)
          if (Option.isNone(actual)) return missing(scorer.path)
          const found = actual.value.includes(scorer.text)
          return scorer.not === true
            ? verdict(!found, `${scorer.path} still contains ${JSON.stringify(scorer.text)}`)
            : verdict(found, `${scorer.path} does not contain ${JSON.stringify(scorer.text)}`)
        }
        case 'file-matches': {
          const actual = yield* read(input.workspace, scorer.path)
          if (Option.isNone(actual)) return missing(scorer.path)
          const pattern = yield* Effect.try(() => new RegExp(scorer.pattern, `${(scorer.flags ?? '').replace('m', '')}m`)).pipe(Effect.option)
          if (Option.isNone(pattern)) return verdict(false, `/${scorer.pattern}/ is not a valid regular expression`)
          return verdict(pattern.value.test(actual.value), `${scorer.path} does not match /${scorer.pattern}/`)
        }
        case 'command':
          return yield* command(input.workspace, scorer)
        case 'json-schema': {
          const actual = yield* read(input.workspace, scorer.path)
          if (Option.isNone(actual)) return missing(scorer.path)
          const decoded = yield* Effect.try(() => schemaOf(scorer.schema)).pipe(
            Effect.flatMap(schema => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(actual.value)),
            Effect.result,
          )
          return decoded._tag === 'Success' ? verdict(true, '') : verdict(false, `${scorer.path} does not fit its schema: ${decoded.failure.message}`)
        }
        case 'skill-loaded': {
          const loaded = input.skillsLoaded.includes(scorer.name)
          return scorer.not === true
            ? verdict(!loaded, `the turn loaded skill ${scorer.name}, which this case must not need`)
            : verdict(
                loaded,
                `the turn never loaded skill ${scorer.name}${input.skillsLoaded.length === 0 ? '' : ` (it loaded ${input.skillsLoaded.join(', ')})`}`,
              )
        }
        case 'judge': {
          const files = yield* Effect.forEach(scorer.files ?? [], file =>
            Effect.map(read(input.workspace, file), content => `--- ${file}\n${Option.getOrElse(content, () => '(missing)')}`),
          )
          const reply = scorer.reply === false ? [] : [`--- the agent's final reply\n${input.reply === '' ? '(none)' : input.reply}`]
          const judged = yield* input.judge({ prompt: input.task.prompt, rubric: scorer.rubric, submission: [...files, ...reply].join('\n\n') })
          return { score: Math.min(1, Math.max(0, judged.score)), reason: judged.reason }
        }
      }
    })

  const score = (input: ScoreInput) =>
    Effect.gen(function* () {
      const lines = yield* Effect.forEach(input.task.scorers, scorer =>
        Effect.map(scoreOne(input, scorer), (scored): ScoreLine => ({ type: scorer.type, label: labelOf(scorer), weight: scorer.weight ?? 1, ...scored })),
      )

      const total = lines.reduce((sum, line) => sum + line.weight, 0)
      const value = total === 0 ? 0 : lines.reduce((sum, line) => sum + line.score * line.weight, 0) / total
      return { lines, score: value, pass: value >= (input.task.threshold ?? 1) }
    })

  return { score }
}
