import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerSession, type CallerSessionShape, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { type TerminalAppDefinition, terminalApps } from '../src/apps.ts'
import { terminalAppsQuery, terminalOpenApp } from '../src/contracts.ts'
import { terminalPlugin } from '../src/index.ts'
import type { TerminalAppId } from '../src/terminal-app.ts'
import { pageCodeBlockActions } from '@notrecode/web-plugin/code-block-actions'
import { openCodeBlockInApp } from '../src/ui-metadata.ts'

describe('Open in a terminal app on a code block', () => {
  const buttons = () => pageCodeBlockActions.buttons({ language: 'sh', threadId: 't', text: 'echo hello' })
  it('hides the app on another device or before the page knows its location', () => {
    pageCodeBlockActions.provide(() => [openCodeBlockInApp('Ghostty', 'studio')])
    assert.deepStrictEqual(buttons(), [])
    pageCodeBlockActions.answer('terminal.apps', false)
    assert.deepStrictEqual(buttons(), [])
    pageCodeBlockActions.provide(() => [])
  })
  it('names the destination on a local connection, including a tunnel that looks local', () => {
    pageCodeBlockActions.provide(() => [openCodeBlockInApp('Ghostty', 'studio')])
    pageCodeBlockActions.answer('terminal.apps', true)
    try {
      assert.deepStrictEqual(
        buttons().map(button => button.title),
        ['Open in Ghostty on studio'],
      )
    } finally {
      pageCodeBlockActions.answer('terminal.apps', false)
      pageCodeBlockActions.provide(() => [])
    }
  })
})

/**
 * `terminal.openApp` (Open in <app>): starts the desktop terminal this machine has, at the thread's workspace folder, and
 * nothing else. The app is a stub whole bundle on a scratch folder — a `Ghostty.app` whose `Contents/MacOS/ghostty`
 * records the argv it was given and exits — so no window opens, nothing is run, and the arguments are read back as they
 * were passed. The refusals (a caller that is not a person, a page from another machine, a machine that is not macOS, no
 * app, a folder that is not there) all happen before any program starts.
 */

/**
 * An app as the table declares one (`/usr/bin/open -a <the bundle found> <folder>`), with a stub program recording the
 * very arguments the real one would receive.
 */
const app = (options: { readonly id: 'ghostty'; readonly title: string; readonly bundle: string; readonly program: string }): TerminalAppDefinition => ({
  id: options.id,
  title: options.title,
  bundle: options.bundle,
  command: ({ bundle, folder }) => ({ program: options.program, args: ['-a', bundle, folder] }),
})

const ghostty = (bundle: string, program: string) => app({ id: 'ghostty', title: 'Ghostty', bundle, program })

/** A scratch workspace with one folder, a HOME, and a `Ghostty.app` bundle whose program records its argv. */
const scratch = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-app-root-' })
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'terminal-app-home-' })
    yield* fs.makeDirectory(path.join(root, 'packages/web'), { recursive: true })
    const bundle = path.join(home, 'Ghostty.app')
    yield* fs.makeDirectory(path.join(bundle, 'Contents/MacOS'), { recursive: true })
    // The stub stands where `/usr/bin/open` does: it records what it was handed, and hands nothing to any app.
    const program = path.join(home, 'open')
    const argv = path.join(home, 'argv.txt')
    yield* fs.writeFileString(program, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argv}"\nexit 0\n`)
    yield* fs.chmod(program, 0o755)

    return { root, home, bundle, program, argv }
  })

const noFolder = definePlugin({
  id: 'no-folder',
  version: '1.0.0',
  setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'none', strength: 'force', run: () => Effect.die('no project resolves') })]),
})

const kernelWith = (options: {
  readonly root: string
  readonly home: string
  readonly apps?: ReadonlyArray<TerminalAppDefinition> | undefined
  readonly platform?: string | undefined
  readonly app?: TerminalAppId | undefined
  /** No project resolves for the thread: `workspace.root` says so by dying. */
  readonly folderless?: boolean | undefined
}) =>
  makeKernel(
    [
      terminalPlugin({
        apps: options.apps,
        app: options.app,
        platform: options.platform ?? 'darwin',
        launchTimeoutMillis: 3_000,
      }),
      toolsCorePlugin(),
      personOnlyPlugin,
      ...(options.folderless === true ? [noFolder] : []),
    ],
    {},
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        Workspace.layer(options.root),
        ShellJobs.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: options.home } })),
      ),
    ),
  )

/** The live session a page on this machine has: `local` says so; a page served from elsewhere, or none at all, says nothing. */
const pageSession = (local: boolean | undefined, owner = true): CallerSessionShape => ({
  source: {},
  connection: undefined,
  local,
  check: () => Effect.succeed({ participant: { id: 'local', kind: 'human' }, scope: {}, owner, grant: undefined }),
})

const caller = (kind: 'human' | 'agent', project: string) => ({
  participant: { id: kind === 'human' ? 'local' : 'agent', kind },
  scope: { project },
  correlationId: 'open-app',
})

const open = (
  kernel: KernelShape,
  options: { readonly root: string; readonly kind?: 'human' | 'agent'; readonly local?: boolean | undefined; readonly owner?: boolean },
) =>
  kernel
    .invoke(terminalOpenApp, { thread: 't1' })
    .pipe(
      withInvocation(caller(options.kind ?? 'human', options.root)),
      options.local === undefined ? identity : Effect.provideService(CallerSession, pageSession(options.local, options.owner)),
    )

const identity = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect

const argvOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

    return text.split('\n').filter(line => line !== '')
  })

describe('terminal.openApp', () => {
  it.effect("starts the app at the thread's workspace folder, with no code of any block", () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({ root: directories.root, home: directories.home, apps: [ghostty(directories.bundle, directories.program)] })
      const opened = yield* open(kernel, { root: directories.root, local: true })
      assert.strictEqual(opened.app, 'ghostty')
      assert.strictEqual(opened.title, 'Ghostty')
      assert.strictEqual(opened.folder, directories.root)
      // One form for every app: the bundle found is handed the folder as an argument of its own, and nothing else.
      assert.deepStrictEqual(yield* argvOf(directories.argv), ['-a', directories.bundle, directories.root])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a page that is not on this machine, and one that says nothing about where it is', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({ root: directories.root, home: directories.home, apps: [ghostty(directories.bundle, directories.program)] })
      const elsewhere = yield* open(kernel, { root: directories.root, local: false }).pipe(Effect.flip)
      assert.strictEqual(elsewhere._tag, 'TerminalAppRefused')
      const unknown = yield* open(kernel, { root: directories.root }).pipe(Effect.flip)
      assert.strictEqual(unknown._tag, 'TerminalAppRefused')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [], 'no program started for either')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses an agent, with the step a person takes instead', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({ root: directories.root, home: directories.home, apps: [ghostty(directories.bundle, directories.program)] })
      const refused = yield* open(kernel, { root: directories.root, kind: 'agent', local: true }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'OperationDenied')
      if (refused._tag !== 'OperationDenied') return
      assert.include(refused.reason, 'only a person may')
      assert.include(refused.reason, 'Ask the person to open the terminal app')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a machine that is not macOS, naming it', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({
        root: directories.root,
        home: directories.home,
        apps: [ghostty(directories.bundle, directories.program)],
        platform: 'linux',
      })
      const refused = yield* open(kernel, { root: directories.root, local: true }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'TerminalAppRefused')
      assert.include(refused.message, 'macOS only')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('names the setting when this machine has no app, so it is no dead end', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({ root: directories.root, home: directories.home, apps: [ghostty(`${directories.home}/Nope.app`, directories.program)] })
      const refused = yield* open(kernel, { root: directories.root, local: true }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'TerminalAppRefused')
      assert.include(refused.hint, 'plugins.builtin.terminal.config.app')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('starts the app the setting names, when this machine has it, over the first one found', () =>
    Effect.gen(function* () {
      const first = yield* scratch()
      const second = yield* scratch()
      const apps = [ghostty(first.bundle, first.program), { ...ghostty(second.bundle, second.program), id: 'iterm' as const, title: 'iTerm2' }]
      const kernel = yield* kernelWith({ root: first.root, home: first.home, apps, app: 'iterm' })
      const opened = yield* open(kernel, { root: first.root, local: true })
      assert.strictEqual(opened.app, 'iterm')
      assert.strictEqual(opened.title, 'iTerm2')
      assert.deepStrictEqual(yield* argvOf(second.argv), ['-a', second.bundle, first.root])
      assert.deepStrictEqual(yield* argvOf(first.argv), [], 'the first found was not started')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it("prefers Ghostty when it is installed, else the system's own Terminal, and iTerm2 only when the setting names it", () => {
    // The owner, 2026-12-29: "open in ghostty should only be there if ghostty is there; otherwise have the default mac terminal".
    assert.deepStrictEqual(
      terminalApps.map(app => app.id),
      ['ghostty', 'terminal', 'iterm'],
    )
  })

  it('hands every app its own bundle and the folder, through `/usr/bin/open`, in one form', () => {
    assert.deepStrictEqual(
      terminalApps.map(app => app.command({ bundle: app.bundle, folder: '/w' })),
      terminalApps.map(app => ({ program: '/usr/bin/open', args: ['-a', app.bundle, '/w'] })),
    )
    assert.deepStrictEqual(
      terminalApps.map(app => app.bundle),
      ['/Applications/Ghostty.app', '/System/Applications/Utilities/Terminal.app', '/Applications/iTerm.app'],
    )
    assert.deepStrictEqual(
      terminalApps.map(app => app.title),
      ['Ghostty', 'Terminal', 'iTerm2'],
      'the order a machine with all three starts: Ghostty, then Terminal',
    )
  })

  it.effect('loads, and refuses, on a machine with no app: the rest of the plugin still works', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({ root: directories.root, home: directories.home, apps: [] })
      // The refusal comes from the operation, not from a plugin that failed to load.
      const refused = yield* open(kernel, { root: directories.root, local: true }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'TerminalAppRefused')
      assert.include(refused.hint, 'plugins.builtin.terminal.config.app')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses when the thread has no folder, instead of opening the home folder', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({
        root: directories.root,
        home: directories.home,
        apps: [ghostty(directories.bundle, directories.program)],
        folderless: true,
      })
      const refused = yield* open(kernel, { root: directories.root, local: true }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'TerminalAppRefused')
      assert.include(refused.message, 'folder')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [], 'no program started')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('answers the owner only, as every other terminal operation does', () =>
    Effect.gen(function* () {
      const directories = yield* scratch()
      const kernel = yield* kernelWith({ root: directories.root, home: directories.home, apps: [ghostty(directories.bundle, directories.program)] })
      const refused = yield* open(kernel, { root: directories.root, local: true, owner: false }).pipe(Effect.flip)
      assert.strictEqual(refused._tag, 'TerminalRefused')
      const asked = yield* kernel
        .invoke(terminalAppsQuery, {})
        .pipe(withInvocation(caller('human', directories.root)), Effect.provideService(CallerSession, pageSession(true, false)), Effect.flip)
      assert.strictEqual(asked._tag, 'TerminalRefused')
      assert.deepStrictEqual(yield* argvOf(directories.argv), [], 'no program started')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
