import { contribute } from '@notrecode/kernel/contribution'
import { callerRootedAtOwner, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadOrProject } from '@notrecode/runtime-contracts/registered-project'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { FsFailure, PathOutsideWorkspace } from '@notrecode/tools-core/contracts'
import { insideRoot, makeResolver } from '@notrecode/tools-core/workspace'
import { Config, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { Host } from '@notrecode/host'
import { editorById, editorLabels, EditorId } from './editors.ts'
import { detectEditors, detectionKey, type FoundEditor } from './detect.ts'
import { EditorNotFound, hostEditors, hostOpen, hostOpenUrl, hostWhere, OpenRefused } from './contracts.ts'
import { launchBrowser, launchEditor } from './open.ts'
import { HostOpenOptions } from './settings.ts'
import { folderName } from './folder-name.ts'
import {
  linksInDefaultBrowser,
  openFileMenuItem,
  openInEditorCommand,
  openInEditorPicker,
  openProjectCommand,
  openPathCommand,
  openPathOpener,
  whereCard,
  copyFolderCommand,
} from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
/** The reads `registeredProject` makes: the installation's own project and the registered ones. */
const projectReads = { info: 'runtime.info', list: 'projects.list' } as const


/**
 * `host-open`: the thread header's Open split button, server side. `machine.editors` lists the editors this machine has
 * (PATH, plus macOS app bundles a Finder-launched server misses) and `machine.open` starts one on the thread's own workspace
 * folder. A window opens on the server's screen, so `machine.open` follows `fs.reveal`: only the installation's own user may
 * run it, and the target comes from the thread, never from a path the browser names.
 */

/** What the plugin's config carries, plus the seams a test (or another entry point) sets instead of reading the machine. */
export interface HostOpenPluginOptions extends HostOpenOptions {
  /** The installation home the preferred editor is stored under. Default `$NOTRECODE_HOME`, else `~/.notrecode`. */
  readonly home?: string | undefined
}

const defaultCacheMillis = 60_000
const defaultLaunchTimeoutMillis = 3_000
/** The preferred editor, remembered between calls and restarts: the last one opened, so the next press repeats it. */
const State = Schema.Struct({ editor: Schema.optionalKey(EditorId) })
type State = typeof State.Type

interface DetectionCache {
  readonly at: number
  /** `detectionKey` when it ran: the folders it searched, unchanged since, found the same editors. */
  readonly key: string
  readonly found: ReadonlyArray<FoundEditor>
}

/** The state file of one installation: `<home>/host-open/state.json`, absent before the first open. */
const statePath = (path: Path.Path, home: string) => path.join(home, 'host-open', 'state.json')

const readPreferred = (deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly home: string }) =>
  deps.fs.readFileString(statePath(deps.path, deps.home)).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(State))),
    Effect.map(state => state.editor),
    // A missing, unreadable or hand-edited file is no preference: opening an editor still works.
    Effect.orElseSucceed(() => undefined),
  )

const writePreferred = (deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly home: string; readonly editor: EditorId }) =>
  Effect.gen(function* () {
    const file = statePath(deps.path, deps.home)
    yield* deps.fs.makeDirectory(deps.path.dirname(file), { recursive: true })
    yield* deps.fs.writeFileString(file, JSON.stringify({ editor: deps.editor } satisfies State))
  }).pipe(
    // A read-only home must not turn an editor that did open into an error: the preference is a convenience.
    Effect.catch(error => Effect.logWarning('host-open: the preferred editor was not saved', { reason: error.message })),
  )

export const makeHostOpenPlugin = (options: HostOpenPluginOptions = {}) =>
  definePlugin({
    id: 'host-open',
    version: '0.1.0',
    operations: [hostEditors, hostOpen, hostOpenUrl, hostWhere],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const host = yield* Host
      const platform = host.platform
      const managerLabel = platform === 'darwin' ? 'Finder' : platform === 'win32' ? 'Explorer' : 'File manager'
      const configuredHome = yield* Config.option(Config.String('NOTRECODE_HOME'))
      const userHome = Option.getOrElse(yield* Config.option(Config.String('HOME')), () => path.sep)
      const home = options.home ?? Option.getOrElse(configuredHome, () => path.join(userHome, '.notrecode'))
      const env = {
        PATH: Option.getOrUndefined(yield* Config.option(Config.String('PATH'))),
        HOME: Option.getOrUndefined(yield* Config.option(Config.String('HOME'))),
      }
      const browser = Option.getOrUndefined(yield* Config.option(Config.String('BROWSER')))
      const cacheMillis = options.cacheMillis ?? defaultCacheMillis
      const launchTimeoutMillis = options.launchTimeoutMillis ?? defaultLaunchTimeoutMillis
      const cache = yield* Ref.make<DetectionCache | undefined>(undefined)
      const deps = { fs, path, home }

      const detectOptions = { platform, env, applicationsDirs: options.applicationsDirs }
      /**
       * `machine.editors`' list: the same array within a cache window, and after it while the searched folders are unchanged
       * (the context column's Where card asks every 30 s; a cold detection took 1.66 s on the owner's server).
       */
      const detect = Effect.gen(function* () {
        const cached = yield* Ref.get(cache)
        const now = yield* Effect.sync(() => WallClock.currentTimeMillis())
        if (cached !== undefined && cacheMillis > 0 && now - cached.at < cacheMillis) return cached.found
        const key = yield* detectionKey(detectOptions).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
        if (cached !== undefined && cached.key === key) {
          yield* Ref.set(cache, { ...cached, at: now })
          return cached.found
        }
        const found = yield* detectEditors(detectOptions).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))
        yield* Ref.set(cache, { at: now, key, found })

        return found
      })

      /** The preferred editor: the configured one wins, else the last opened, and only when this machine still has it. */
      const preferredOf = (found: ReadonlyArray<FoundEditor>) =>
        Effect.gen(function* () {
          const chosen = options.editor ?? (yield* readPreferred(deps))

          return chosen !== undefined && found.some(editor => editor.id === chosen) ? chosen : null
        })

      /**
       * The folder (or a path inside it) a thread or a registered project names. A thread's goes through the tools' own
       * resolver; a project's is its registered folder, and a path is confined to it lexically and by its real path.
       */
      const targetOf = (input: { readonly thread?: string | undefined; readonly project?: string | undefined }, relative: string) =>
        Effect.gen(function* () {
          const on = yield* threadOrProject(projectReads, input).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          if (on.kind === 'thread') {
            const invocation = yield* CurrentInvocation
            const resolve = yield* makeResolver.pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path))

            return (yield* resolve(relative).pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread: on.thread } }))).absolute
          }
          const root = on.folder
          const outside = new PathOutsideWorkspace({ path: relative, root, hint: `Use a path inside ${root}, relative to the project folder.` })
          const absolute = path.resolve(root, relative)
          if (insideRoot(path, root, absolute) === undefined) return yield* outside
          const realRoot = yield* fs.realPath(root).pipe(
            Effect.mapError(
              () =>
                new FsFailure({
                  path: root,
                  message: `the project folder ${root} does not exist`,
                  hint: 'Put the folder back, or add it where it is now: notre projects add <folder>',
                }),
            ),
          )
          const real = yield* fs.realPath(absolute).pipe(Effect.orElseSucceed(() => undefined))
          if (real !== undefined && insideRoot(path, realRoot, real) === undefined) return yield* outside

          return absolute
        })

      return [
        contribute(hostEditors).impl({
          name: 'host-editors',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const found = yield* detect

              return {
                editors: found.map(editor => ({
                  id: editor.id,
                  label: editor.id === 'file-manager' ? managerLabel : editor.label,
                })),
                preferred: yield* preferredOf(found),
              }
            }).pipe(Effect.withSpan('editors list')),
        }),
        contribute(hostOpen).impl({
          name: 'host-open',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // The owner at this machine, over the CLI or their own browser session, or what they started (an agent);
              // never a paired device, a guest or a peer, whose screen is not this one.
              const caller = (yield* CurrentInvocation).participant
              if (!(yield* callerRootedAtOwner))
                return yield* new OpenRefused({
                  reason: 'remote-caller',
                  message: `${caller.kind} caller ${caller.id} is not a person of this installation, so no editor opens for it`,
                  hint: 'Open in editor works from the web page or the CLI of the machine notrecode runs on.',
                })
              const found = yield* detect
              const detected = found.filter(editor => editor.id !== 'file-manager').map(editor => editor.id)
              // None named (a file an answer links to): the preferred editor, else the first this machine has.
              const chosen = input.editor ?? (yield* preferredOf(found)) ?? detected[0]
              const definition = chosen === undefined ? undefined : editorById(chosen)
              const selected = found.find(editor => editor.id === chosen)
              if (chosen === undefined || definition === undefined || selected === undefined) {
                return yield* new EditorNotFound({
                  editor: chosen ?? null,
                  detected,
                  message: chosen === undefined ? 'No editor was found on this machine' : `${definition?.label ?? chosen} was not found on this machine`,
                  hint:
                    detected.length === 0
                      ? `No editor command was found on this machine: install one of ${editorLabels(['vscode', 'cursor', 'zed', 'idea'])} (or start notrecode from a shell whose PATH has it), then run \`notre machine editors\` to check.`
                      : `Use one of the editors notrecode found: ${editorLabels(detected)}. \`notre machine editors\` lists them.`,
                })
              }
              const target = yield* targetOf(input, input.path ?? '.')
              const directory = yield* fs.stat(target).pipe(
                Effect.map(metadata => metadata.type === 'Directory'),
                Effect.orElseSucceed(() => false),
              )
              yield* launchEditor({
                spawner,
                editor: definition,
                found: selected,
                target,
                line: directory ? undefined : input.line,
                timeoutMillis: launchTimeoutMillis,
              })
              yield* writePreferred({ ...deps, editor: chosen })
              yield* Effect.annotateCurrentSpan({ editor: chosen })

              return { editor: chosen, target }
            }).pipe(Effect.withSpan('editor open')),
        }),
        contribute(hostOpenUrl).impl({
          name: 'host-open-url',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (!(yield* callerRootedAtOwner))
                return yield* new OpenRefused({
                  reason: 'remote-caller',
                  message: `${caller.kind} caller ${caller.id} is not a person of this installation, so no browser opens for it`,
                  hint: 'Open the address in the browser of the machine you are reading this on.',
                })
              const url = yield* launchBrowser({ spawner, url: input.url, platform, browser, timeoutMillis: launchTimeoutMillis })

              return { url }
            }).pipe(Effect.withSpan('url open')),
        }),
        contribute(hostWhere).impl({
          name: 'host-where',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const folder = yield* targetOf(input, '.')
              const found = yield* detect
              const chosen = (yield* preferredOf(found)) ?? found.find(editor => editor.id !== 'file-manager')?.id

              return {
                machine: (yield* host.hostname) ?? null,
                folder,
                name: folderName(folder),
                editor: chosen === undefined ? null : (editorById(chosen)?.label ?? chosen),
              }
            }).pipe(Effect.withSpan('host where')),
        }),
        contributeUi({
          plugin: 'host-open',
          entries: [
            openInEditorPicker,
            openInEditorCommand,
            openProjectCommand,
            openPathCommand,
            openPathOpener,
            openFileMenuItem,
            whereCard,
            copyFolderCommand,
            ...(options.linksInDefaultBrowser === false ? [] : [linksInDefaultBrowser]),
          ],
        }),
      ]
    }),
  })
