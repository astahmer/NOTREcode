import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import {
  PromptLinkInvalid,
  promptLinksMake,
  promptLinksOpen,
  type PromptLinkDraft,
  type PromptLinkModel,
  type PromptLinkNote,
  type PromptLinkParams,
} from './contracts.ts'
import { projectRepoIdentities, repoIdentityOfParam } from './repo.ts'
import { defaultMaxPromptLength, type PromptLinksOptions } from './settings.ts'
import { promptLinkUrl } from './url.ts'
import { promptLinksEntries } from './ui-metadata.ts'

/**
 * Prompt links (`promptLinks.open`, `promptLinks.make`): resolve a link’s URL parameters into new-thread draft fields
 * and build links back from draft fields. Opening reads only: it resolves the project by matching the known projects’
 * git remotes and the model against `models.list` (and an external CLI’s catalog through `agent.external.models`), and
 * leaves the page to fill a draft that nothing sends. Off by default: the NOTREt3 pack turns it on.
 */

const Invisible = /\p{Cf}/gu

/** Removes invisible formatting characters (zero-width and hidden tag characters) and counts them. */
const cleanPrompt = (text: string) => {
  const matches = text.match(Invisible)
  const removed = matches?.length ?? 0
  return { text: removed === 0 ? text : text.replace(Invisible, ''), removed }
}

const KnownProjects = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      name: Schema.optionalKey(Schema.String),
      lastUsedAt: Schema.optionalKey(Schema.Number),
    }),
  ),
})
type KnownProject = (typeof KnownProjects.Type)['projects'][number]

const ListedModels = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    provider: Schema.String,
    available: Schema.Boolean,
  }),
)

const ExternalModels = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      resolves: Schema.optionalKey(Schema.String),
      available: Schema.Boolean,
    }),
  ),
})

const PublicOrigin = Schema.Struct({ origin: Schema.NullOr(Schema.String) })

const has = (kernel: KernelShape, id: string) => kernel.operation(id).pipe(Effect.option, Effect.map(Option.isSome))

const invokeOptional = Effect.fn('prompt links invoke optional')(function* <A>(
  kernel: KernelShape,
  id: string,
  input: Schema.Json,
  decode: (value: Schema.Json) => Option.Option<A>,
): Effect.fn.Return<Option.Option<A>> {
  if (!(yield* has(kernel, id))) return Option.none()
  const answer = yield* kernel.invokeEncoded(id, input).pipe(Effect.option)
  if (Option.isNone(answer)) return Option.none()

  return decode(answer.value)
})

const decodeProjects = Schema.decodeUnknownOption(KnownProjects)
const decodeModels = Schema.decodeUnknownOption(ListedModels)
const decodeExternal = Schema.decodeUnknownOption(ExternalModels)
const decodeOrigin = Schema.decodeUnknownOption(PublicOrigin)

const projectOf = (row: KnownProject, folderName: (path: string) => string) => ({
  path: row.path,
  name: row.name ?? folderName(row.path),
})

const matchesModel = (row: { readonly id: string; readonly provider: string }, provider: string, model: string): boolean => {
  const wanted = model.toLowerCase()
  const id = row.id.toLowerCase()
  const prefix = `${provider.toLowerCase()}/`
  return id === wanted || id === `${prefix}${wanted}` || (id.startsWith(prefix) && id.slice(prefix.length) === wanted)
}

const modelNote = (code: PromptLinkNote['code'], message: string, hint: string): PromptLinkNote => ({ code, message, hint })

const validateFields = Effect.fn('prompt links validate fields')(function* (fields: PromptLinkParams, maxPromptLength: number) {
  const raw = fields.prompt ?? ''
  const cleaned = cleanPrompt(raw)
  if (cleaned.text.trim() === '' && fields.pr === undefined) {
    return yield* new PromptLinkInvalid({
      message: 'this prompt link has no prompt',
      hint: 'Add `?prompt=<text>` to the link (URL-encoded), or build one with `notre prompt-links make --prompt "…"`.',
    })
  }
  if (cleaned.text.length > maxPromptLength) {
    return yield* new PromptLinkInvalid({
      message: `the prompt is ${cleaned.text.length} characters; a link carries at most ${maxPromptLength}`,
      hint: `Shorten the prompt to ${maxPromptLength} characters or fewer and open the link again.`,
    })
  }
  if (fields.repo !== undefined && fields.repo.trim() !== '' && repoIdentityOfParam(fields.repo) === null) {
    return yield* new PromptLinkInvalid({
      message: `repo "${fields.repo}" is not a repository`,
      hint: 'Use `owner/name` (as on GitHub) or a repository URL in `repo=`, or remove `repo=` to open a draft with no project.',
    })
  }
  if (fields.pr !== undefined) {
    const pr = fields.pr.trim()
    const valid = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\d+$/u.test(pr) || (URL.canParse(pr) && /\/pull\/\d+\/?$/u.test(new URL(pr).pathname))
    if (!valid)
      return yield* new PromptLinkInvalid({
        message: `pr "${fields.pr}" is not a pull request`,
        hint: 'Use `owner/name/123` or a pull request URL in `pr=`, or remove `pr=` from the link.',
      })
  }
  if ((fields.provider?.length ?? 0) > 200 || (fields.model?.length ?? 0) > 200)
    return yield* new PromptLinkInvalid({
      message: 'provider or model is too long',
      hint: 'Use a provider id and model id of at most 200 characters each, or remove them to use the default model.',
    })

  return { prompt: cleaned.text, hidden: cleaned.removed }
})

const resolveProject = Effect.fn('prompt links resolve project')(function* (options: {
  readonly kernel: KernelShape
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly repo: string | undefined
  readonly folderName: (path: string) => string
}): Effect.fn.Return<{ readonly project: PromptLinkDraft['project']; readonly note: PromptLinkNote | null }> {
  const repo = options.repo?.trim() ?? ''
  if (repo === '') return { project: null, note: null }
  const wanted = repoIdentityOfParam(repo)
  if (wanted === null) return { project: null, note: null }
  const listed = yield* invokeOptional(options.kernel, 'projects.list', { images: false }, decodeProjects)
  const projects = Option.match(listed, { onNone: () => [], onSome: answer => answer.projects })
  const ranked = projects.toSorted((left, right) => (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0))
  for (const row of ranked) {
    const identities = yield* projectRepoIdentities(options.fs, options.path, row.path)
    if (!identities.includes(wanted)) continue
    return { project: projectOf(row, options.folderName), note: null }
  }

  return {
    project: null,
    note: modelNote(
      'project-unknown',
      `No project here matches repository ${repo}, so this draft has no project.`,
      `Add the project (\`notre projects add <folder>\`) or clone it, then open the link again; the draft is ready to send as a plain chat.`,
    ),
  }
})

const resolveModel = Effect.fn('prompt links resolve model')(function* (options: {
  readonly kernel: KernelShape
  readonly provider: string | undefined
  readonly model: string | undefined
}): Effect.fn.Return<{ readonly model: PromptLinkModel | null; readonly note: PromptLinkNote | null }> {
  const provider = options.provider?.trim() ?? ''
  const model = options.model?.trim() ?? ''
  if (provider === '' && model === '') return { model: null, note: null }
  const listed = yield* invokeOptional(options.kernel, 'models.list', {}, decodeModels)
  if (Option.isNone(listed)) {
    return {
      model: null,
      note: modelNote(
        'model-unknown',
        `The link asked for ${provider === '' ? model : `${provider}/${model}`}, but the models plugin is not loaded here, so the default model is used.`,
        'Enable the models plugin (`notre plugins enable models`), or open the draft on the default model.',
      ),
    }
  }
  const rows = listed.value
  const candidates = rows.filter(row => {
    if (provider !== '' && row.provider.toLowerCase() !== provider.toLowerCase()) return false
    if (model === '') return true
    return matchesModel(row, provider, model)
  })
  const chosen = (provider === '' ? candidates.find(row => matchesModel(row, row.provider, model)) : candidates.find(row => row.available)) ?? candidates[0]
  if (chosen !== undefined) {
    if (chosen.available) return { model: { model: chosen.id, provider: chosen.provider, agent: '' }, note: null }
    const label = provider === '' ? chosen.id : model === '' ? provider : `${provider}/${model}`
    return {
      model: null,
      note: modelNote(
        'model-unavailable',
        `The link asked for ${label}, which is not set up on this installation, so the default model is used.`,
        `Add an account with \`notre setup\` (\`notre accounts add\`), or open the draft on the default model.`,
      ),
    }
  }
  if (provider !== '' && model !== '') {
    const external = yield* invokeOptional(options.kernel, 'agent.external.models', { agent: provider }, decodeExternal)
    if (Option.isSome(external)) {
      const choice = external.value.choices.find(
        row =>
          row.id.toLowerCase() === model.toLowerCase() ||
          row.resolves?.toLowerCase() === model.toLowerCase() ||
          row.id.toLowerCase() === `${provider.toLowerCase()}/${model.toLowerCase()}`,
      )
      if (choice !== undefined) {
        if (choice.available) {
          const id = choice.id.includes('/') ? choice.id : `${provider}/${choice.id}`
          return { model: { model: id, provider, agent: provider }, note: null }
        }
        return {
          model: null,
          note: modelNote(
            'model-unavailable',
            `The link asked for ${provider}/${model}, which has no signed-in account here, so the default model is used.`,
            `Sign in with \`notre accounts login ${provider}\`, or open the draft on the default model.`,
          ),
        }
      }
    }
  }
  const label = provider === '' ? model : model === '' ? provider : `${provider}/${model}`

  return {
    model: null,
    note: modelNote(
      'model-unknown',
      `No model ${label} is available here, so the default model is used.`,
      `\`notre models list\` shows what can run; add an account with \`notre setup\`, or open the draft on the default model.`,
    ),
  }
})

export const promptLinksPlugin = (options: PromptLinksOptions = {}) =>
  definePlugin({
    id: 'notret3-prompt-links',
    version: '0.1.0',
    operations: [promptLinksOpen, promptLinksMake],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const maxPromptLength = options.maxPromptLength ?? defaultMaxPromptLength
      const folderName = (folder: string) =>
        folder
          .split(/[\\/]/u)
          .filter(part => part !== '')
          .at(-1) ?? folder
      const cleanLabel = (input: string) => input.trim()

      const open = Effect.fn('prompt link open')(function* (input: PromptLinkParams) {
        const kernel = yield* Kernel
        const checked = yield* validateFields(input, maxPromptLength)
        const project = yield* resolveProject({ kernel, fs, path, repo: input.repo, folderName })
        const model = yield* resolveModel({ kernel, provider: input.provider, model: input.model })
        const notes: Array<PromptLinkNote> = []
        if (checked.hidden > 0)
          notes.push(
            modelNote(
              'hidden-characters',
              `Removed ${checked.hidden} hidden character${checked.hidden === 1 ? '' : 's'} from the prompt. Read it before you send it.`,
              'Read the draft in the message box; nothing runs until you press Send.',
            ),
          )
        if (project.note !== null) notes.push(project.note)
        if (model.note !== null) notes.push(model.note)
        if (input.pr !== undefined)
          notes.push(
            modelNote(
              'pr-unsupported',
              `Pull request links are not checked out by a draft yet (${input.pr.trim()}). The draft opened without changing a branch or worktree.`,
              'Open the pull request from the Pull requests panel, or paste its link into the draft, then check it out there.',
            ),
          )

        return {
          prompt: checked.prompt,
          project: project.project,
          model: model.model,
          notes,
          hiddenCharacters: checked.hidden,
        }
      })

      const make = Effect.fn('prompt link make')(function* (input: typeof promptLinksMake.input.Type) {
        const kernel = yield* Kernel
        const checked = yield* validateFields(
          {
            prompt: input.prompt,
            ...(input.repo === undefined ? {} : { repo: input.repo }),
            ...(input.provider === undefined ? {} : { provider: input.provider }),
            ...(input.model === undefined ? {} : { model: input.model }),
            ...(input.pr === undefined ? {} : { pr: input.pr }),
          },
          maxPromptLength,
        )
        let origin = input.origin?.trim() ?? ''
        if (origin !== '') {
          if (!URL.canParse(origin) || !/^https?:\/\//iu.test(origin)) {
            return yield* new PromptLinkInvalid({
              message: `origin "${input.origin ?? ''}" is not an http or https address`,
              hint: 'Pass an `http://` or `https://` origin (for example `https://notre.example`), or leave `origin` out for a root-relative link.',
            })
          }
          origin = new URL(origin).origin
        } else {
          const publicOrigin = yield* invokeOptional(kernel, 'web.publicOrigin', {}, decodeOrigin)
          origin = Option.match(publicOrigin, { onNone: () => '', onSome: answer => answer.origin ?? '' })
        }

        return {
          url: promptLinkUrl(
            {
              prompt: checked.prompt,
              ...(input.repo === undefined || cleanLabel(input.repo) === '' ? {} : { repo: cleanLabel(input.repo) }),
              ...(input.provider === undefined || cleanLabel(input.provider) === '' ? {} : { provider: cleanLabel(input.provider) }),
              ...(input.model === undefined || cleanLabel(input.model) === '' ? {} : { model: cleanLabel(input.model) }),
              ...(input.pr === undefined || cleanLabel(input.pr) === '' ? {} : { pr: cleanLabel(input.pr) }),
            },
            origin,
          ),
        }
      })

      return [
        contribute(promptLinksOpen).impl({ name: 'links', strength: 'default', run: open }),
        contribute(promptLinksMake).impl({ name: 'links', strength: 'default', run: make }),
        whenLoaded(
          exposeTools({
            name: 'notret3-prompt-links',
            entries: [
              {
                _tag: 'Tool',
                operation: promptLinksOpen.id,
                title: 'Open a prompt link',
                readOnly: true,
                cli: { path: ['prompt-links', 'open'], positional: ['prompt'] },
                render: {
                  _tag: 'Text',
                  lines: [
                    '{prompt}',
                    {
                      each: 'notes',
                      lines: ['note: {message}', { status: '{hint}' }],
                    },
                  ],
                },
              },
              {
                _tag: 'Tool',
                operation: promptLinksMake.id,
                title: 'Build a prompt link',
                readOnly: true,
                cli: { path: ['prompt-links', 'make'], positional: ['prompt'] },
                render: { _tag: 'Text', lines: ['{url}'] },
              },
            ],
          }),
        ),
        contributeUi({ plugin: 'notret3-prompt-links', entries: promptLinksEntries }),
      ]
    }),
  })
