import { evalsAsk, EvalTask } from '@notrecode/evals/contracts'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { modelsInvoke, modelsList } from '@notrecode/models/contracts'
import { Effect, type FileSystem, Option, type Path, Schema, Stream } from 'effect'
import { SkillBenchFailure, SkillBenchRefused, type skillbenchDraft, type SkillSource } from './contracts.ts'

/**
 * Drafting eval tasks from a skill: one model call reads SKILL.md and proposes work the skill should help with (each
 * graded by a judge rubric) and requests it should and should not be loaded for. The call runs on a priced API model, or
 * as one turn of a claude or codex subscription account (`evals.ask`, the judge's own route). The tasks are written as
 * files for a person to read and edit before anything paid runs; a draft never overwrites a file.
 */
const system = [
  'You write evaluation tasks for an AI agent skill (a SKILL.md the agent loads when its description matches the request).',
  'Read the skill, then propose:',
  '- "tasks": realistic requests the skill should make the agent do better, each with a short "id" (lower case, dashes),',
  '  a "title", a self-contained "prompt", optional starting "files" (path → text, small), and a "rubric": the checkable',
  '  points a good result meets, specific to this skill’s guidance, one per line.',
  '- "triggers": user requests, each with "id", "prompt" and "load": true when the skill should be loaded for it, false',
  '  when a nearby request must not load it (a neighbour skill’s job, or a general question).',
  'Prompts read like a real user’s message and never name the skill. Answer with one JSON object and nothing else:',
  '{"tasks": [{"id", "title", "prompt", "files"?, "rubric"}], "triggers": [{"id", "prompt", "load"}]}',
].join('\n')

const Drafted = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      prompt: Schema.String,
      files: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      rubric: Schema.String,
    }),
  ),
  triggers: Schema.Array(Schema.Struct({ id: Schema.String, prompt: Schema.String, load: Schema.Boolean })),
})
const readDraft = (answer: string) => {
  const start = answer.indexOf('{')
  const end = answer.lastIndexOf('}')
  return start === -1 || end < start ? Option.none() : Schema.decodeUnknownOption(Schema.fromJsonString(Drafted))(answer.slice(start, end + 1))
}
const decodeTask = Schema.decodeUnknownExit(EvalTask)
const decodeWhere = Schema.decodeUnknownEffect(
  Schema.Struct({
    home: Schema.String,
    project: Schema.NullOr(Schema.String),
    trust: Schema.optionalKey(Schema.NullOr(Schema.Struct({ status: Schema.String }))),
  }),
)

/** Room for a dozen drafted tasks with their rubrics; a reasoning model thinks from the same cap. */
const maxOutputTokens = 12_000

/** A task id from the skill and the model's own id, inside the 48 characters evals takes: `skill-<name>-<id>`. */
const idOf = (skill: string, raw: string) => {
  const clean = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
  const head = `skill-${clean(skill)}`.slice(0, 30).replace(/-$/, '')
  const tail = clean(raw).slice(0, 47 - head.length - 1) || 'case'

  return `${head}-${tail}`.replace(/-$/, '')
}

/** The draft call on a priced API model, refused when its guess passes the budget. */
const draftOnApi = Effect.fn('skillbench draft on api')(function* (kernel: KernelShape, input: typeof skillbenchDraft.input.Type, content: string) {
  const listed = yield* kernel.invoke(modelsList, {}).pipe(Effect.orElseSucceed(() => []))
  const price = input.price ?? listed.find(model => model.id === input.model)?.price ?? null
  if (price === null)
    return yield* new SkillBenchRefused({
      message: `${input.model} has no known price, so the draft call’s budget cannot be held`,
      hint: 'Give a `price`, pick a priced model (`notre models list`), or draft on a subscription `account`.',
    })
  const guess = Math.ceil(((content.length / 4 + 600) * price.inputPerMillion + maxOutputTokens * price.outputPerMillion) / 1_000_000)
  if (guess > input.budgetMicros)
    return yield* new SkillBenchRefused({
      message: `the draft call is estimated at ${guess} µ$, over its budget of ${input.budgetMicros} µ$`,
      hint: `Raise budgetMicros to ${guess}, or draft fewer tasks.`,
    })

  const parts = yield* kernel
    .stream(modelsInvoke, { model: input.model, system, messages: [{ role: 'user', content }], maxOutputTokens, reasoningEffort: 'low' })
    .pipe(
      Stream.runCollect,
      Effect.mapError(error => new SkillBenchFailure({ message: `the model ${input.model} failed: ${error.message}`, hint: 'Retry, or pick another model.' })),
    )
  const finish = parts.find(part => part._tag === 'Finish')

  return { text: parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), costMicros: finish?.costMicros ?? 0 }
})

/** The draft call as one turn of a subscription account's CLI: it spends quota, so there is no price to hold. */
const draftOnAccount = (kernel: KernelShape, model: string, account: string, content: string) =>
  kernel.invoke(evalsAsk, { judge: { model, account }, system, content }).pipe(
    Effect.map(answered => ({ text: answered.text, costMicros: answered.costMicros })),
    Effect.mapError(
      error =>
        new SkillBenchFailure({
          message: `the draft on ${account} failed: ${error.message}`,
          hint: 'Check the account is a claude or codex account of evals.accounts or AI accounts (`notre evals routes`), then retry.',
        }),
    ),
  )

export const makeDraft = (services: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly resolve: (
    source: SkillSource,
  ) => Effect.Effect<{ readonly name: string; readonly files: Readonly<Record<string, string>> }, SkillBenchRefused | SkillBenchFailure, Kernel>
}) =>
  Effect.fn('skillbench draft')(function* (input: typeof skillbenchDraft.input.Type) {
    const { fs, path } = services
    const kernel = yield* Kernel
    const skill = yield* services.resolve(input.source)
    const taskCount = input.tasks ?? 3
    const triggerCount = input.triggers ?? 3

    const info = yield* kernel.invokeEncoded('runtime.info', {}).pipe(Effect.flatMap(decodeWhere), Effect.option)
    const at = Option.getOrElse(info, () => ({ home: null, project: null, trust: null }))
    // Evals loads a project's tasks only once it is trusted: drafting into an untrusted one would write tasks no match finds.
    const place = input.where ?? (at.project === null || at.trust?.status !== 'trusted' ? 'installation' : 'project')
    const root = place === 'project' ? at.project : at.home
    if (root === null)
      return yield* new SkillBenchRefused({
        message: place === 'project' ? 'no project is open, so there is no .notrecode/evals to write to' : 'this installation has no home directory',
        hint: place === 'project' ? 'Run it inside the project, or pass `where: "installation"`.' : 'Set NOTRECODE_HOME, or write to the project.',
      })
    const directory = place === 'project' ? path.join(root, '.notrecode', 'evals') : path.join(root, 'evals')

    const skillText = Object.entries(skill.files)
      .map(([file, text]) => `### ${file}\n${text.slice(0, 20_000)}`)
      .join('\n\n')
      .slice(0, 60_000)
    const content = `Skill name: ${skill.name}\nWrite ${taskCount} tasks and ${triggerCount} triggers of each kind (load true, load false).\n\n${skillText}`
    const answered =
      input.account === undefined ? yield* draftOnApi(kernel, input, content) : yield* draftOnAccount(kernel, input.model, input.account, content)
    const answer = answered.text
    const drafted = readDraft(answer)
    if (Option.isNone(drafted))
      return yield* new SkillBenchFailure({
        message: `the model answered no draft: ${answer.slice(0, 200)}`,
        hint: 'Retry, or pick a model that follows a JSON answer format.',
      })

    const tasks = drafted.value.tasks.slice(0, taskCount).map(task => ({
      kind: 'task' as const,
      raw: {
        id: idOf(skill.name, task.id),
        title: task.title,
        prompt: task.prompt,
        ...(task.files === undefined ? {} : { files: task.files }),
        skill: skill.name,
        scorers: [{ type: 'judge', rubric: task.rubric.split('\n') }],
        threshold: 0.7,
        tokenGuess: { input: 30_000, output: 4_000 },
        script: [{ text: ['Dry run: the scripted model does no work.'] }],
      },
    }))
    const triggers = (load: boolean) =>
      drafted.value.triggers
        .filter(trigger => trigger.load === load)
        .slice(0, triggerCount)
        .map(trigger => ({
          kind: load ? ('trigger' as const) : ('no-trigger' as const),
          raw: {
            id: idOf(skill.name, `${load ? 'loads' : 'skips'}-${trigger.id}`),
            title: `${load ? 'Loads' : 'Leaves out'} ${skill.name}: ${trigger.prompt.slice(0, 60)}`,
            prompt: trigger.prompt,
            skill: skill.name,
            scorers: [{ type: 'skill-loaded', name: skill.name, ...(load ? {} : { not: true }) }],
            tokenGuess: { input: 15_000, output: 1_000 },
            script: load ? [{ toolCalls: [{ id: 'c1', name: 'skills_get', params: { name: skill.name } }] }, { text: ['Done.'] }] : [{ text: ['Done.'] }],
          },
        }))

    yield* fs
      .makeDirectory(directory, { recursive: true })
      .pipe(
        Effect.mapError(error => new SkillBenchFailure({ message: `could not make ${directory}: ${error.message}`, hint: 'Check the directory is writable.' })),
      )
    const outcomes = yield* Effect.forEach([...tasks, ...triggers(true), ...triggers(false)], each =>
      Effect.gen(function* () {
        const id = each.raw.id
        const decoded = decodeTask(each.raw)
        if (decoded._tag === 'Failure') return { _tag: 'skipped' as const, id, reason: `not a valid eval task: ${String(decoded.cause)}` }
        const file = path.join(directory, `${id}.eval.json`)
        if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => true))) return { _tag: 'skipped' as const, id, reason: `${file} exists already` }
        const written = yield* fs.writeFileString(file, `${JSON.stringify(each.raw, null, 2)}\n`).pipe(Effect.result)

        return written._tag === 'Failure'
          ? { _tag: 'skipped' as const, id, reason: `could not write ${file}: ${written.failure.message}` }
          : { _tag: 'written' as const, id, file, kind: each.kind }
      }),
    )

    return {
      skill: skill.name,
      written: outcomes.flatMap(each => (each._tag === 'written' ? [{ id: each.id, file: each.file, kind: each.kind }] : [])),
      skipped: outcomes.flatMap(each => (each._tag === 'skipped' ? [{ id: each.id, reason: each.reason }] : [])),
      costMicros: answered.costMicros,
    }
  })
