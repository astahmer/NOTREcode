import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { OnboardingStep } from '@notrecode/runtime'
import { Config, Effect, FileSystem, Option, Path, Schema, Scope, Stream } from 'effect'
import { onboardingRun, onboardingRunEnd, onboardingStatus, pluginsConfigure, pluginsInstall } from '../src/contracts.ts'
import { scratch, session, writeFixture } from './harness.ts'

/**
 * Run on a setup step: the card offers it only for a command this machine can do here, and the server — never the page —
 * reads that command from the loaded manifest. A step may declare the package it installs instead of a finished command,
 * and then prints one line per package manager this computer has.
 */

const boots = 30_000

/** A step that installs a pinned package: its command is built here, not written in the manifest. */
const toolStep: OnboardingStep = {
  id: 'tool',
  title: 'Install the demo tool',
  hint: 'Press Run to install it.',
  check: { operation: 'plugins.info', input: { id: 'ran' }, path: 'config.done' },
  package: { name: 'demo-tool', version: '1.2.3', bin: 'demo' },
  firstRun: false,
}

/** A command still to be filled in: Run would type the hole, so it offers Copy alone. */
const holesStep: OnboardingStep = {
  id: 'holes',
  title: 'Enable it on one project',
  hint: 'Copy it and put your project id in.',
  check: { operation: 'plugins.info', input: { id: 'ran' }, path: 'config.enabled' },
  command: 'notre plugins enable <id>',
  firstRun: false,
}

const caller = (participant: Invocation['participant']): Invocation => ({ participant, scope: {}, correlationId: 'setup-run' })
const person = caller({ id: 'local', kind: 'human' })

type RunInput = { readonly plugin: string; readonly step: string; readonly manager?: 'npm' | 'pnpm' | 'bun' }

describe('Run on a setup step', () => {
  it.live(
    'builds the command from the package, says why it cannot run here, and refuses a hole',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeFixture({
          directory: `${dirs.sources}/ran`,
          id: 'ran',
          manifest: { config: 'configSchema', onboarding: [toolStep, holesStep] },
          source: 'export const configSchema = Schema.Struct({ done: Schema.optionalKey(Schema.Boolean), enabled: Schema.optionalKey(Schema.Boolean) })',
        })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(pluginsInstall, { source: `${dirs.sources}/ran`, enable: true })
            const report = yield* kernel.invoke(onboardingStatus, { plugin: 'ran' })
            const tool = report.steps.find(step => step.id === 'tool')
            // The manifest names a package and a version, and the server writes the line: pinned, one per manager this
            // machine has (a manager it has but cannot reach keeps its tab, marked unusable).
            assert.strictEqual(tool?.command, 'npm install -g demo-tool@1.2.3')
            const offered = tool?.run?.managers ?? []
            assert.isAtLeast(offered.length, 1, `this machine has at least npm: ${JSON.stringify(offered)}`)
            assert.deepStrictEqual(
              offered.map(each => each.command),
              offered.map(each => (each.id === 'npm' ? 'npm install -g demo-tool@1.2.3' : `${each.id} add -g demo-tool@1.2.3`)),
              'each tab builds its own line, with the version pinned',
            )
            assert.strictEqual(tool?.run?.manager, offered.find(each => each.usable)?.id ?? offered[0]?.id)
            // This profile runs no terminal, so the card offers Copy alone and says why in one sentence.
            assert.include(tool?.run?.blocked, 'terminal plugin is off')

            const holes = report.steps.find(step => step.id === 'holes')
            assert.deepStrictEqual(holes?.run?.managers, [])
            assert.include(holes?.run?.blocked, 'part to fill in')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'refuses an unknown step, a step already done, a command that cannot run here, and anyone but a person',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeFixture({
          directory: `${dirs.sources}/ran`,
          id: 'ran',
          manifest: { config: 'configSchema', onboarding: [toolStep, holesStep] },
          source: 'export const configSchema = Schema.Struct({ done: Schema.optionalKey(Schema.Boolean), enabled: Schema.optionalKey(Schema.Boolean) })',
        })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(pluginsInstall, { source: `${dirs.sources}/ran`, enable: true })
            /** The refusal one press gets, whoever presses. */
            const refusal = (input: RunInput, as: Invocation = person) => kernel.invoke(onboardingRun, input).pipe(withInvocation(as), Effect.flip)

            assert.include((yield* refusal({ plugin: 'ran', step: 'nowhere' })).message, 'there is no setup step ran/nowhere')
            assert.include((yield* refusal({ plugin: 'ran', step: 'holes' })).message, 'cannot run here')
            const step = { plugin: 'ran', step: 'tool' }
            const follow = (as: Invocation) =>
              kernel.stream(onboardingRunEnd, { ...step, name: 'terminal:here:missing' }).pipe(Stream.runDrain, withInvocation(as), Effect.flip)
            const agent = caller({ id: 'claude-code', kind: 'agent' })
            const mcp = caller({ id: 'mcp:claude', kind: 'mcp', onBehalfOf: person.participant })
            assert.include((yield* refusal(step, agent)).message, 'only a person at this installation')
            assert.include((yield* follow(agent)).message, 'only a person at this installation')
            const denied = yield* follow(mcp)
            if (denied._tag !== 'OperationDenied') assert.include(denied.message, 'only a person at this installation', denied._tag)
            // A person gets through to the terminal lookup. This session has no such terminal.
            assert.include((yield* follow(person)).message, 'the terminal could not be followed')
            // A step already done is not run again.
            yield* kernel.invoke(pluginsConfigure, { id: 'ran', config: { done: true } })
            assert.include((yield* refusal({ plugin: 'ran', step: 'tool' })).message, 'is already done')
          }),
        })
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'reads the command from the manifest, never from the caller',
    () =>
      Effect.sync(() => {
        // The input a page may send: a plugin, a step and a manager. No field carries a command.
        const typed = Schema.decodeUnknownOption(onboardingRun.input)
        assert.isTrue(Option.isSome(typed({ plugin: 'browser-use', step: 'browse' })))
        assert.isTrue(Option.isSome(typed({ plugin: 'browser-use', step: 'browse', manager: 'pnpm' })))
        // Anything else is refused or dropped before an operation runs.
        assert.isTrue(Option.isNone(typed({ plugin: 'browser-use', step: 'browse', manager: 'yarn' })))
        const sent = Option.getOrThrow(typed({ plugin: 'browser-use', step: 'browse', command: 'rm -rf /' }))
        assert.deepStrictEqual(Object.keys(sent).sort(), ['plugin', 'step'], 'a command in the page’s message is dropped')
        // The other half takes the terminal's name, and nothing else either.
        const typedEnd = Schema.decodeUnknownOption(onboardingRunEnd.input)
        assert.isTrue(Option.isSome(typedEnd({ plugin: 'browser-use', step: 'browse', name: 'terminal:here:run-1' })))
        assert.isTrue(Option.isNone(typedEnd({ plugin: 'browser-use', step: 'browse' })), 'the terminal it follows is named')
      }),
    10_000,
  )
})

/**
 * The card's package-manager tabs on a machine with all three: the managers come from the toolchain plugin's own query,
 * which answers the folder each installs into and whether this server's PATH reaches it, so the card offers a tab for each
 * one a command can be typed for — and keeps the tab of one whose programs the server cannot find, saying why.
 *
 * The three managers here are scripts that answer `--version` and their global folder the way npm, pnpm and bun do, so the
 * real `toolchain.packageManagers` runs on them: nothing is installed and nothing touches this machine's own managers.
 */

type ManagerName = 'npm' | 'pnpm' | 'bun'

/** One manager's own answers, as npm, pnpm and bun print them for `--version` and their global folder. */
const managerScript = (options: { readonly folder: string; readonly globalArgs: string }) => `#!/bin/sh
case "$*" in
  "--version") echo "9.9.9" ;;
  "${options.globalArgs}") echo "${options.folder}" ;;
  *) exit 0 ;;
esac
`

/**
 * Writes the three managers into a folder of their own and answers what a session needs to run them: the folder on `PATH`,
 * and each manager's global folder (npm answers a prefix whose `bin` holds its programs).
 */
const managers = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = path.join(directory, 'bin')
    const folders = {
      npm: path.join(directory, 'npm-prefix'),
      pnpm: path.join(directory, 'pnpm-bin'),
      bun: path.join(directory, 'bun-bin'),
    } satisfies Record<ManagerName, string>
    const programs = { npm: `${folders.npm}/bin`, pnpm: folders.pnpm, bun: folders.bun } satisfies Record<ManagerName, string>
    const answers = { npm: 'prefix -g', pnpm: 'bin -g', bun: 'pm bin -g' } as const
    yield* fs.makeDirectory(bin, { recursive: true })
    for (const id of ['npm', 'pnpm', 'bun'] as const) {
      yield* fs.makeDirectory(programs[id], { recursive: true })
      const file = path.join(bin, id)
      yield* fs.writeFileString(file, managerScript({ folder: folders[id], globalArgs: answers[id] }))
      yield* fs.chmod(file, 0o755)
    }

    return { bin, folders, programs }
  })

/**
 * Runs `body` with this process's `PATH` set to `value`: a manager is found by the process that spawns it, and the PATH a
 * session's answers are judged against is the same one, so both read what the stub folder holds. Restored afterwards.
 */
const withPath = <A, E, R>(value: string, body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = globalThis.process.env['PATH']
      globalThis.process.env['PATH'] = value
      return before
    }),
    before =>
      Effect.sync(() => {
        if (before === undefined) delete globalThis.process.env['PATH']
        else globalThis.process.env['PATH'] = before
      }),
  ).pipe(Effect.flatMap(() => body))

const toolFixture = (directory: string) => writeFixture({ directory, id: 'ran', manifest: { onboarding: [toolStep] } })

const basePath = Config.String('PATH')

describe('the package managers a setup card offers', () => {
  it.live(
    'offers a tab per manager this machine has, and shows the one that installed the tool',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        const fs = yield* FileSystem.FileSystem
        const made = yield* managers(dirs.root)
        const base = yield* basePath
        const search = [made.bin, ...Object.values(made.programs), base].join(':')
        // pnpm's folder holds the program this step installs, so pnpm is the manager that wrote it.
        yield* fs.writeFileString(path.join(made.programs.pnpm, 'demo'), '#!/bin/sh\n')
        yield* toolFixture(`${dirs.sources}/ran`)
        yield* withPath(
          search,
          session({
            home: dirs.home,
            profile: { project: dirs.project },
            env: { PATH: search },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(pluginsInstall, { source: `${dirs.sources}/ran`, enable: true })
              const report = yield* kernel.invoke(onboardingStatus, { plugin: 'ran' })
              const tool = report.steps.find(step => step.id === 'tool')
              const offered = tool?.run?.managers ?? []
              assert.deepStrictEqual(
                offered.map(each => [each.id, each.usable, each.binDir]),
                [
                  ['npm', true, made.programs.npm],
                  ['pnpm', true, made.programs.pnpm],
                  ['bun', true, made.programs.bun],
                ],
                `a tab per manager this machine has, in order, each reachable here (PATH ${search})`,
              )
              assert.deepStrictEqual(
                offered.map(each => each.command),
                ['npm install -g demo-tool@1.2.3', 'pnpm add -g demo-tool@1.2.3', 'bun add -g demo-tool@1.2.3'],
                'each tab builds its own line, with the version pinned',
              )
              assert.strictEqual(tool?.run?.manager, 'pnpm', 'the manager that wrote the program the step installs is shown first')
              // This profile loads no terminal, so Run stays out of reach whatever the managers are: the reason is said once.
              assert.include(tool?.run?.blocked, 'terminal plugin is off')
            }),
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )

  it.live(
    'keeps the tab of an installed manager this server’s PATH does not reach, and marks it unusable',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const made = yield* managers(dirs.root)
        const base = yield* basePath
        // Only npm's programs are on this session's PATH: pnpm's and bun's tabs stay, marked unusable.
        const search = [made.bin, made.programs.npm, base].join(':')
        yield* toolFixture(`${dirs.sources}/ran`)
        yield* withPath(
          search,
          session({
            home: dirs.home,
            profile: { project: dirs.project },
            env: { PATH: search },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* kernel.invoke(pluginsInstall, { source: `${dirs.sources}/ran`, enable: true })
              const report = yield* kernel.invoke(onboardingStatus, { plugin: 'ran' })
              const tool = report.steps.find(step => step.id === 'tool')
              assert.deepStrictEqual(
                (tool?.run?.managers ?? []).map(each => [each.id, each.usable]),
                [
                  ['npm', true],
                  ['pnpm', false],
                  ['bun', false],
                ],
                `a manager the server cannot reach keeps its tab, marked unusable (PATH ${search})`,
              )
              assert.strictEqual(tool?.run?.manager, 'npm', 'the card shows a manager whose programs this server finds')
            }),
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    boots,
  )
})
