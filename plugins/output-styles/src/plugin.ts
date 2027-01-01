import { Host } from '@notrecode/host'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { OutputStyleNotFound, outputStylesGet, outputStylesList, type OutputStyleDetail, type OutputStyleSummary } from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { builtinStyles, loadStyles, type LoadedOutputStyle, type OutputStyleDefinition } from './styles.ts'

export interface OutputStylesOptions {
  /** The picked style’s name; empty, `none` or `default` applies no style. */
  readonly style?: string | undefined
  /** The person’s home; defaults to the runtime environment (`HOME`, and `CLAUDE_CONFIG_DIR` for the Claude folder). A test passes a scratch home. */
  readonly home?: string | undefined
  /** The OS whose home layout applies. Default: this runtime’s `Host`; a test passes it. */
  readonly platform?: string | undefined
  /** Default project for the queries when the caller names none. Default: the runtime’s project; a test passes one. */
  readonly project?: string | null | undefined
  /** Built-in styles; defaults to the ones this plugin ships, and `[]` turns them off. */
  readonly builtins?: ReadonlyArray<OutputStyleDefinition> | undefined
}

/** The part of the runtime’s `trust.status` report this plugin reads. */
const TrustVerdict = Schema.Struct({ status: Schema.Literals(['trusted', 'untrusted', 'changed']) })
const decodeTrustVerdict = Schema.decodeUnknownOption(TrustVerdict)

const noStyle = new Set(['', 'none', 'default'])

/** The style the setting names, or `undefined` when it names none. */
const pickedStyle = (value: string | undefined) => {
  const trimmed = (value ?? '').trim()
  return noStyle.has(trimmed.toLowerCase()) ? undefined : trimmed
}

/**
 * Whether the runtime trusts a project, through its own `trust.status`. Untrusted, changed or an unreadable store is
 * untrusted; so is a kernel with no trust model at all (a plugin test, an embedding): a project’s files are never read
 * into the prompt without a human’s grant.
 */
const projectTrusted = Effect.fn('project trust')(function* (project: string) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('trust.status')))) return false
  const report = yield* kernel.invokeEncoded('trust.status', { project }).pipe(Effect.option)
  if (Option.isNone(report)) return false

  return Option.match(decodeTrustVerdict(report.value), {
    onNone: () => false,
    onSome: verdict => verdict.status === 'trusted',
  })
})

/** Where this person keeps Claude Code’s folder: `~/.claude`, or the documented variable that moves it. */
const claudeHomeOf = Effect.fn('claude home')(function* (input: { readonly home: string | undefined; readonly platform: string | undefined }) {
  const path = yield* Path.Path
  const env = input.home === undefined ? yield* InstallationDirectories.environment : { HOME: input.home }
  const platform = input.platform ?? (yield* Host).platform

  return InstallationDirectories.harnessesOf({ env, platform, path }).claude
})

const summaryOf = (style: LoadedOutputStyle): OutputStyleSummary => ({
  name: style.name,
  description: style.description,
  origin: style.origin,
  path: style.path,
})

const notFound = (name: string) =>
  new OutputStyleNotFound({
    name,
    message: `no output style named ${name}`,
    hint: 'output-styles list (notre output-styles list) shows the available styles; add a Markdown file under ~/.claude/output-styles or the project’s .claude/output-styles, then set output-styles.style.',
  })

/** The part of `instructions.resolve`’s output this plugin appends a document to. */
interface ResolveOutputLike {
  readonly workspaceRoot: string
  readonly documents: ReadonlyArray<{
    readonly path: string
    readonly scope: string
    readonly content: string
    readonly reason: unknown
    readonly hash: string
  }>
}

/**
 * Output styles: named system-prompt blocks that change how the agent writes. The `style` setting picks one; its body
 * becomes a `Contributed` document on `instructions.resolve`, the seam the instructions plugin already fills, so the
 * agent loop puts it in the system prompt with the project’s instructions and needs to know nothing about this plugin.
 * Queries `outputStyles.list` and `outputStyles.get` show the built-in, user and project styles.
 */
export const outputStylesPlugin = (options: OutputStylesOptions = {}) =>
  definePlugin({
    id: 'output-styles',
    version: '0.1.0',
    operations: [outputStylesList, outputStylesGet],
    setup: Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const claudeHome = yield* claudeHomeOf({ home: options.home, platform: options.platform })
      const userDirectory = claudeHome === undefined ? undefined : path.join(claudeHome, 'output-styles')
      const locations = Option.getOrNull(yield* Effect.serviceOption(RuntimeLocations))
      const defaultProject = options.project !== undefined ? options.project : (locations?.project ?? null)
      const builtins = options.builtins ?? builtinStyles
      const selected = pickedStyle(options.style)

      /** Reads the styles for one query, turning a project trust verdict into a note when it is not trusted. */
      const load = (projectInput: string | undefined) =>
        Effect.gen(function* () {
          const diagnostics = new Array<string>()
          const project = projectInput ?? defaultProject ?? undefined
          let projectDirectory: string | undefined
          if (project !== undefined && project !== null && project !== '') {
            if (!path.isAbsolute(project)) {
              diagnostics.push(`project "${project}" is not an absolute path; its .claude/output-styles are skipped.`)
            } else if (yield* projectTrusted(project)) {
              projectDirectory = path.join(project, '.claude', 'output-styles')
            } else {
              diagnostics.push(
                `project output styles in ${project} are not loaded because the project is not trusted. Run \`notre trust\` in the project to trust it.`,
              )
            }
          }
          const loaded = yield* loadStyles({ fs, path, builtins, userDirectory, projectDirectory })

          return { styles: loaded.styles, diagnostics: [...diagnostics, ...loaded.diagnostics] }
        })

      const styleContribution =
        selected === undefined
          ? []
          : [
              contributeEach({
                only: 'instructions.resolve',
                select: operation => operation.id === 'instructions.resolve',
                build: () => ({
                  phase: 'finalize' as const,
                  name: 'output-style',
                  map: (output: ResolveOutputLike) =>
                    Effect.gen(function* () {
                      const trusted = output.workspaceRoot === '' ? false : yield* projectTrusted(output.workspaceRoot)
                      const loaded = yield* loadStyles({
                        fs,
                        path,
                        builtins,
                        userDirectory,
                        projectDirectory: trusted ? path.join(output.workspaceRoot, '.claude', 'output-styles') : undefined,
                      })
                      const found = loaded.styles.find(style => style.name === selected)
                      if (found === undefined) return output

                      return {
                        ...output,
                        documents: [
                          ...output.documents,
                          {
                            path: `notrecode:output-style:${found.name}`,
                            scope: found.origin === 'project' ? 'project' : 'global',
                            content: found.content,
                            reason: { _tag: 'Contributed', plugin: 'output-styles' },
                            hash: ContentHash.short(found.content),
                          },
                        ],
                      }
                    }),
                }),
              }),
            ]

      return [
        ...styleContribution,
        whenLoaded(exposeTools({ name: 'output-styles', entries: catalogRows })),
        contribute(outputStylesList).impl({
          name: 'styles',
          run: input =>
            Effect.map(load(input.project), ({ styles, diagnostics }) => {
              const query = input.query?.trim().toLowerCase() ?? ''
              const notes = [...diagnostics]
              if (selected !== undefined && !styles.some(style => style.name === selected))
                notes.push(
                  `the configured output style "${selected}" was not found; the next turn runs with no output style. outputStyles.list shows the available styles.`,
                )

              return {
                styles: styles.map(summaryOf).filter(style => query === '' || `${style.name} ${style.description}`.toLowerCase().includes(query)),
                diagnostics: notes,
              }
            }),
        }),
        contribute(outputStylesGet).impl({
          name: 'styles',
          run: input =>
            Effect.gen(function* () {
              const { styles } = yield* load(input.project)
              const found = styles.find(style => style.name === input.name)
              if (found === undefined) return yield* notFound(input.name)
              const detail: OutputStyleDetail = { ...summaryOf(found), content: found.content }

              return detail
            }),
        }),
      ]
    }),
  })
