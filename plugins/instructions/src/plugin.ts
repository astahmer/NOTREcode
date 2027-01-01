import { Host } from '@notrecode/host'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { InstallationDirectories } from '@notrecode/runtime-contracts/installation-directories'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { entries as catalogRows, ownEntries } from './exposures.ts'
import { instructionsInitCommand, instructionsPanel } from './ui-metadata.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type InstructionDocument, InstructionsError, instructionsInit, instructionsList, instructionsResolve, type ResolveInput } from './contracts.ts'
import { type DiscoveryOptions, type DiscoveryView, makeDiscovery, type ProjectTrust } from './discovery.ts'
import { environmentBlock } from './environment.ts'
import { nativeHarnessOf, nativeRulesFile } from './native-rules.ts'

export interface InstructionsOptions extends Partial<Omit<DiscoveryOptions, 'nativeRules' | 'globalRules'>> {
  /**
   * The OS whose config layout the default `globalRoots` follow (`darwin`, `linux`, `win32`). Default: this runtime's
   * `Host`. A test passes it to prove the layout it asserts.
   */
  readonly platform?: string | undefined
  /**
   * Whether a native turn also reads the global rules file of the harness whose model it runs on
   * (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`). Default `true`: the model already
   * follows that file in its own harness, and a turn that ignored it would contradict what the person configured there.
   */
  readonly nativeRules?: boolean | undefined
  /** The shared rules file every agent reads. Default `~/.agents/AGENTS.md`; another path moves it; `false` turns it off. */
  readonly globalRules?: string | false | undefined
  /**
   * Whether every turn also carries the environment block: the model, the CLI, the reasoning effort and the thread's
   * workspace root, in at most five lines. Default `false`: it adds text to every turn.
   */
  readonly environment?: boolean | undefined
}

const defaults: Omit<DiscoveryOptions, 'home' | 'globalRoots' | 'globalRules' | 'nativeRules'> = {
  fileNames: ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md'],
  ruleDirectories: ['.claude/rules'],
  workspaceMarkers: ['.jj', '.git'],
  maxImportDepth: 4,
  externalImports: 'deny',
  maxBytes: 1024 * 1024,
  cacheCapacity: 512,
  racyWindowMillis: 2_000,
}

/** The part of the runtime's `trust.status` report an external import reads. */
const TrustVerdict = Schema.Struct({ status: Schema.Literals(['trusted', 'untrusted', 'changed']) })
const decodeTrustVerdict = Schema.decodeUnknownOption(TrustVerdict)

const WorkspaceRootAnswer = Schema.Struct({ root: Schema.String })
const ThreadProjectAnswer = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const AgentRunAnswer = Schema.Struct({ runId: Schema.String, messageId: Schema.optionalKey(Schema.String) })
const decodeWorkspaceRoot = Schema.decodeUnknownOption(WorkspaceRootAnswer)
const decodeThreadProject = Schema.decodeUnknownOption(ThreadProjectAnswer)
const decodeAgentRun = Schema.decodeUnknownOption(AgentRunAnswer)

const DefectShape = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const WireFailure = Schema.Struct({
  _tag: Schema.String,
  error: Schema.optionalKey(Schema.Unknown),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const InnerFailure = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const decodeDefect = Schema.decodeUnknownOption(DefectShape)
const decodeWireFailure = Schema.decodeUnknownOption(WireFailure)
const decodeInnerFailure = Schema.decodeUnknownOption(InnerFailure)

/** One call's failure in the caller's words: the operation's own error when it crossed the kernel, else the wire error. */
const wireFailure = (what: string, fallbackHint: string) => (error: unknown) => {
  const wire = Option.getOrUndefined(decodeWireFailure(error))
  const inner = decodeInnerFailure(wire?.error ?? error)
  const described = Option.match(inner, {
    onNone: () => wire?.message ?? wire?._tag ?? 'failed',
    onSome: value => `${value._tag}${value.message === undefined ? '' : `: ${value.message}`}`,
  })
  const hint = Option.match(inner, {
    onNone: () => wire?.hint ?? fallbackHint,
    onSome: value => value.hint ?? fallbackHint,
  })

  return new InstructionsError({ message: `${what} failed: ${described}`, hint })
}

/**
 * Adapted from OpenAI Codex's `/init` prompt (`codex-rs/tui/assets/prompt_for_init_command.md`, openai/codex `cfbdbdc`,
 * 2026-12-28; Apache-2.0, with the repository's NOTICE). Codex asks the model to check for an existing AGENTS.md; here
 * `instructions.init` does that check and returns the preview instead of starting a turn unless `overwrite: true` is given,
 * so the turn this prompt starts always writes the guide.
 */
const initPrompt = [
  'Generate a file named AGENTS.md that serves as a contributor guide for this repository.',
  'Write it at the root of the workspace you are working in.',
  'Your goal is to produce a clear, concise, and well-structured document with descriptive headings and actionable explanations for each section.',
  'Follow the outline below, but adapt as needed — add sections if relevant, and omit those that do not apply to this project.',
  '',
  'Document Requirements',
  '',
  '- Title the document "Repository Guidelines".',
  '- Use Markdown headings (#, ##, etc.) for structure.',
  '- Keep the document concise. 200-400 words is optimal.',
  '- Keep explanations short, direct, and specific to this repository.',
  '- Provide examples where helpful (commands, directory paths, naming patterns).',
  '- Maintain a professional, instructional tone.',
  '',
  'Recommended Sections',
  '',
  'Project Structure & Module Organization',
  '',
  '- Outline the project structure, including where the source code, tests, and assets are located.',
  '',
  'Build, Test, and Development Commands',
  '',
  '- List key commands for building, testing, and running locally (e.g., npm test, make build).',
  '- Briefly explain what each command does.',
  '',
  'Coding Style & Naming Conventions',
  '',
  '- Specify indentation rules, language-specific style preferences, and naming patterns.',
  '- Include any formatting or linting tools used.',
  '',
  'Testing Guidelines',
  '',
  '- Identify testing frameworks and coverage requirements.',
  '- State test naming conventions and how to run tests.',
  '',
  'Commit & Pull Request Guidelines',
  '',
  '- Summarize commit message conventions found in the project’s Git history.',
  '- Outline pull request requirements (descriptions, linked issues, screenshots, etc.).',
  '',
  '(Optional) Add other sections if relevant, such as Security & Configuration Tips, Architecture Overview, or Agent-Specific Instructions.',
].join('\n')

/**
 * The project-trust floor `externalImports: 'trusted'` consults, through the kernel: the runtime's own `trust.status`,
 * about its own project — the repository a human trusted, not `cwd`, which is usually a subdirectory whose `.notrecode/`
 * holds nothing and would therefore read as trusted. An unreadable verdict trusts nothing. A kernel with no
 * `trust.status` has no trust model at all (a plugin test, an embedding) and also trusts nothing: the import stays
 * skipped with the recovery path that opens it.
 */
const projectTrust = Effect.fn('project trust')(function* (): Effect.fn.Return<ProjectTrust, never, Kernel> {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('trust.status')))) return () => Effect.succeed(false)

  return () =>
    kernel.invokeEncoded('trust.status', {}).pipe(
      Effect.map(report =>
        Option.match(decodeTrustVerdict(report), {
          onNone: () => false,
          onSome: verdict => verdict.status === 'trusted',
        }),
      ),
      Effect.orElseSucceed(() => false),
    )
})

/**
 * The environment the default directories read: an explicit `home` is a whole person — a test's scratch home — so the
 * layout follows it and the real environment's directories are never read.
 */
const environmentOf = Effect.fn('installation environment')(function* (input: {
  readonly home: string | undefined
  readonly platform: string | undefined
  readonly path: Path.Path
}) {
  const host = yield* Host
  const env = input.home === undefined ? yield* InstallationDirectories.environment : { HOME: input.home }

  return { env, platform: input.platform ?? host.platform, path: input.path }
})

/**
 * The default global roots: this installation's own config directory for the platform (`~/.config/notrecode` on Linux,
 * `~/Library/Application Support/notrecode` on macOS, `%APPDATA%\notrecode` on Windows). A root no environment names is
 * skipped.
 */
const defaultGlobalRoots = Effect.fn('installation config roots')(function* (input: {
  readonly home: string | undefined
  readonly platform: string | undefined
  readonly path: Path.Path
}) {
  const { env, platform, path } = yield* environmentOf(input)
  const config = InstallationDirectories.configOf({ env, platform, path })

  return config === undefined ? [] : [config]
})

/**
 * `instructions.resolve`, `instructions.list` and `instructions.init` over the files on disk. `FileSystem` and `Path` are requirements of the
 * setup, resolved once here: a host without them does not load the plugin, rather than answering that it found no
 * instruction files. The parse cache lives in the plugin's generation, so a reload starts from fresh parses.
 */
export const instructionsPlugin = (options: InstructionsOptions = {}) =>
  definePlugin({
    id: 'instructions',
    version: '1.0.0',
    operations: [instructionsResolve, instructionsList, instructionsInit],
    setup: Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const home = options.home ?? Option.getOrUndefined(yield* Config.option(Config.String('HOME')))
      const configured = options.globalRoots
      // An explicit `home` isolates the whole installation (a test's scratch home); without one, the environment's own
      // variables are read, so a harness's `CLAUDE_CONFIG_DIR` or `CODEX_HOME` reaches the native rules lookup.
      const environment = yield* environmentOf({ home: options.home, platform: options.platform, path })
      const globalRoots = configured ?? (yield* defaultGlobalRoots({ home: options.home, platform: options.platform, path }))
      const configuredGlobalRules: string | false = options.globalRules ?? '~/.agents/AGENTS.md'
      const globalRules =
        configuredGlobalRules === false
          ? undefined
          : configuredGlobalRules === '~' || configuredGlobalRules.startsWith('~/')
            ? home === undefined
              ? undefined
              : path.join(home, configuredGlobalRules.slice(1))
            : path.resolve(configuredGlobalRules)
      // The account that serves a model call is chosen later, per call, so the harness's home is read from the
      // environment here: the native global file of the model's harness lives in that harness's own directory.
      const homes = InstallationDirectories.harnessesOf(environment)
      const nativeRules = (model: string) => {
        if (options.nativeRules === false) return undefined
        const harness = nativeHarnessOf(model)
        if (harness === undefined) return undefined
        const file = nativeRulesFile(harness, homes, path)
        return file === undefined ? undefined : { harness, file }
      }
      const settings: DiscoveryOptions = { ...defaults, ...options, globalRoots, globalRules, home, nativeRules }
      const { discover } = yield* makeDiscovery(settings)

      /**
       * The environment block, contributed last like every plugin's own text, so it reads after the rules. Turned off it
       * contributes nothing at all: the documents, and so the prompt built from them, are byte for byte what they are
       * without the setting. The facts are the caller's — the resolution's own workspace root, and the model and effort
       * the turn named — so two turns on the same ones send the same bytes.
       */
      const environmentContribution =
        options.environment === true
          ? [
              contribute(instructionsResolve).finalize({
                name: 'environment',
                map: (output, input) => {
                  const block = environmentBlock({ workspace: output.workspaceRoot, model: input.model, reasoningEffort: input.reasoningEffort })

                  return Effect.succeed(
                    block === null
                      ? output
                      : {
                          ...output,
                          documents: [
                            ...output.documents,
                            {
                              path: 'notrecode:environment',
                              scope: 'global' as const,
                              content: block,
                              reason: { _tag: 'Contributed' as const, plugin: 'instructions' },
                              hash: ContentHash.short(block),
                            },
                          ],
                        },
                  )
                },
              }),
            ]
          : []

      /**
       * One discovery. `externalImports: 'trusted'` asks the runtime's trust floor first; the other policies never reach
       * the kernel, and discovery asks the thunk it gets at most once, only when an import leaves the workspace.
       */
      const run = (input: ResolveInput): Effect.Effect<DiscoveryView, InstructionsError, Kernel> =>
        settings.externalImports === 'trusted' ? Effect.flatMap(projectTrust(), trust => discover(input, trust)) : discover(input)

      /**
       * The folder AGENTS.md belongs in: the thread's workspace root when a workspace plugin serves it, else the
       * project folder `threads.get` records. A thread with no folder is refused with the command that gives it one.
       */
      const rootOf = Effect.fn('instructions init root')(function* (threadId: string) {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread: threadId } })
        const missingFolderHint = `Pick a folder for this thread: \`notre threads set-project ${threadId} <folder>\`.`
        if (Option.isSome(yield* Effect.option(kernel.operation('workspace.root')))) {
          const answer = yield* kernel.invokeEncoded('workspace.root', {}).pipe(
            inThread,
            Effect.catchDefect(defect => {
              const shape = Option.getOrUndefined(decodeDefect(defect))
              return Effect.fail(
                new InstructionsError({
                  message: `could not resolve the thread’s workspace folder: ${shape?.message ?? String(defect)}`,
                  hint: shape?.hint ?? missingFolderHint,
                }),
              )
            }),
            Effect.mapError(error => (error instanceof InstructionsError ? error : wireFailure('workspace.root', missingFolderHint)(error))),
          )
          const root = decodeWorkspaceRoot(answer)
          if (Option.isNone(root)) {
            return yield* new InstructionsError({
              message: `workspace.root answered without a folder for thread ${threadId}`,
              hint: 'Check the workspace plugin with `notre plugins list`, then retry.',
            })
          }
          return root.value.root
        }
        if (Option.isNone(yield* Effect.option(kernel.operation('threads.get')))) {
          return yield* new InstructionsError({
            message: 'neither workspace.root nor threads.get is loaded, so instructions.init cannot find the thread’s folder',
            hint: 'Load a workspace plugin (tools-core or workspace) and the threads plugin, then retry.',
          })
        }
        const answer = yield* kernel
          .invokeEncoded('threads.get', { thread: threadId })
          .pipe(Effect.mapError(wireFailure('threads.get', `Check the thread id with \`notre threads list\` (${threadId}).`)))
        const thread = decodeThreadProject(answer)
        if (Option.isNone(thread)) {
          return yield* new InstructionsError({
            message: `threads.get answered without the project of thread ${threadId}`,
            hint: 'Check the threads plugin with `notre plugins list`, then retry.',
          })
        }
        const project = thread.value.project
        if (project === null || !path.isAbsolute(project)) {
          return yield* new InstructionsError({
            message: `thread ${threadId} has no project folder to write AGENTS.md in`,
            hint: missingFolderHint,
          })
        }

        return project
      })
      return [
        ...environmentContribution,
        whenLoaded(exposeTools({ name: 'instructions-catalog', defaults: true, entries: catalogRows })),
        whenLoaded(exposeTools({ name: 'instructions', entries: ownEntries })),
        contributeUi({ plugin: 'instructions', entries: [instructionsPanel, instructionsInitCommand] }),
        contribute(instructionsResolve).impl({
          name: 'files',
          run: input => {
            // Plugins add their documents after this (`finalize`), so a caller that wants those alone costs no file call.
            if (input.files === false)
              return Effect.succeed({
                workspaceRoot: input.workspaceRoot === undefined ? input.cwd : path.resolve(input.cwd, input.workspaceRoot),
                documents: [],
              })
            return run(input).pipe(
              Effect.map(found => ({
                workspaceRoot: found.workspaceRoot,
                documents: found.entries.flatMap(({ entry, content }): Array<InstructionDocument> => {
                  if (content === undefined || entry.hash === undefined) return []
                  const optional: { -readonly [Key in 'applyTo' | 'matched']?: InstructionDocument[Key] } = {}
                  if (entry.applyTo !== undefined) optional.applyTo = entry.applyTo
                  if (entry.matched !== undefined) optional.matched = entry.matched
                  return [{ path: entry.path, scope: entry.scope, content, reason: entry.reason, hash: entry.hash, ...optional }]
                }),
              })),
            )
          },
        }),
        contribute(instructionsList).impl({
          name: 'files',
          run: input =>
            run(input).pipe(
              Effect.map(found => ({ workspaceRoot: found.workspaceRoot, entries: found.entries.map(item => item.entry), diagnostics: found.diagnostics })),
            ),
        }),
        contribute(instructionsInit).impl({
          name: 'turn',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const root = yield* rootOf(input.threadId)
              const target = path.join(root, 'AGENTS.md')
              const exists = yield* fs.exists(target).pipe(
                Effect.mapError(
                  error =>
                    new InstructionsError({
                      message: `could not check ${target}: ${error.message}`,
                      hint: 'Check that the folder is readable, then retry.',
                    }),
                ),
              )
              if (exists && input.overwrite !== true) {
                return {
                  threadId: input.threadId,
                  path: target,
                  status: 'preview' as const,
                  hint: `AGENTS.md already exists at ${target}, so no turn was started and nothing was written. Pass overwrite: true (\`notre instructions init ${input.threadId} --overwrite\`, or \`/init --overwrite\`) to start a turn that rewrites it.`,
                }
              }
              const text = exists ? `An AGENTS.md already exists at ${target} and the person explicitly asked to overwrite it.\n\n${initPrompt}` : initPrompt
              const answer = yield* kernel
                .invokeEncoded('agent.run', {
                  threadId: input.threadId,
                  message: { parts: [{ _tag: 'Text', text }] },
                })
                .pipe(
                  Effect.mapError(wireFailure('agent.run', `Start the turn yourself with \`notre chat ${input.threadId}\`, or check \`notre agents list\`.`)),
                )
              const started = decodeAgentRun(answer)
              if (Option.isNone(started)) {
                return yield* new InstructionsError({
                  message: 'agent.run answered without a run id',
                  hint: 'Check the agent loop plugin with `notre plugins list`, then retry.',
                })
              }

              return {
                threadId: input.threadId,
                path: target,
                status: 'started' as const,
                runId: started.value.runId,
                ...(started.value.messageId === undefined ? {} : { messageId: started.value.messageId }),
              }
            }),
        }),
      ]
    }),
  })
