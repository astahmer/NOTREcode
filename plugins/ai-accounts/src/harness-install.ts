import { contribute } from '@notrecode/kernel/contribution'
import { Clock, Config, Effect, FileSystem, Option, Path, PlatformError } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fnv1a } from './fingerprint.ts'
import {
  harnessInstall,
  harnessInstallPlan,
  type HarnessInstallCommand,
  type HarnessInstallOutcome,
  type HarnessInstallPlan,
  HarnessInstallPlanStale,
  type HarnessInstallReport,
  type HarnessInstallTarget,
  type InstallRuntime,
} from './harness-install-contract.ts'
import { boundedText } from './version-registry.ts'
import { findOnPath as findExecutable } from '@notrecode/runtime-contracts/which'

/** How long one install may run: a vendor script downloads a runtime, so it is bounded but not impatient. */
const installTimeoutMs = 10 * 60_000

/**
 * The official way to install one agent CLI, as its provider documents it. `managers` are listed in preference order and
 * are exact argv — no shell, no pipe; `script` is the vendor's own one-liner, kept verbatim because that is the only
 * documented way to install that CLI, and flagged so a person sees a shell is involved before approving it.
 */
interface Recipe {
  readonly runtime: InstallRuntime
  readonly executable: string
  readonly managers: ReadonlyArray<{
    readonly manager: 'npm' | 'uv' | 'pipx'
    readonly command: string
    readonly argv: ReadonlyArray<string>
    readonly documentedAt: string
  }>
  readonly script?: { readonly line: string; readonly documentedAt: string }
  readonly signIn: ReadonlyArray<string>
  /** What the CLI is called when a sentence names it. */
  readonly label: string
}

/**
 * Every CLI `harness.versions` inventories, with the install step its own documentation publishes. The npm package is
 * the one the update path already drives for that CLI (`version-inventory.ts`), so installing and updating a CLI never
 * name two different packages; `vibe` is a Python tool and installs through `uv` or `pipx`.
 */
const recipes = {
  claude: {
    runtime: 'claude',
    executable: 'claude',
    label: 'Claude Code',
    managers: [
      {
        manager: 'npm',
        command: 'npm',
        argv: ['install', '--global', '@anthropic-ai/claude-code'],
        documentedAt: 'https://docs.claude.com/en/docs/claude-code/setup',
      },
    ],
    script: { line: 'curl -fsSL https://claude.ai/install.sh | bash', documentedAt: 'https://docs.claude.com/en/docs/claude-code/setup' },
    signIn: ['claude'],
  },
  codex: {
    runtime: 'codex',
    executable: 'codex',
    label: 'Codex',
    managers: [
      {
        manager: 'npm',
        command: 'npm',
        argv: ['install', '--global', '@openai/codex'],
        documentedAt: 'https://github.com/openai/codex',
      },
    ],
    signIn: ['codex'],
  },
  opencode: {
    runtime: 'opencode',
    executable: 'opencode',
    label: 'OpenCode',
    managers: [{ manager: 'npm', command: 'npm', argv: ['install', '--global', 'opencode-ai'], documentedAt: 'https://opencode.ai/docs' }],
    script: { line: 'curl -fsSL https://opencode.ai/install | bash', documentedAt: 'https://opencode.ai/docs' },
    signIn: ['opencode'],
  },
  copilot: {
    runtime: 'copilot',
    executable: 'copilot',
    label: 'GitHub Copilot CLI',
    managers: [{ manager: 'npm', command: 'npm', argv: ['install', '--global', '@github/copilot'], documentedAt: 'https://docs.github.com/copilot' }],
    signIn: ['copilot'],
  },
  vibe: {
    runtime: 'vibe',
    executable: 'vibe',
    label: 'Mistral Vibe',
    managers: [
      { manager: 'uv', command: 'uv', argv: ['tool', 'install', 'mistral-vibe'], documentedAt: 'https://github.com/mistralai/mistral-vibe' },
      { manager: 'pipx', command: 'pipx', argv: ['install', 'mistral-vibe'], documentedAt: 'https://github.com/mistralai/mistral-vibe' },
    ],
    script: { line: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash', documentedAt: 'https://github.com/mistralai/mistral-vibe' },
    signIn: ['vibe'],
  },
  gemini: {
    runtime: 'gemini',
    executable: 'gemini',
    label: 'Gemini CLI',
    managers: [
      {
        manager: 'npm',
        command: 'npm',
        argv: ['install', '--global', '@google/gemini-cli'],
        documentedAt: 'https://github.com/google-gemini/gemini-cli',
      },
    ],
    signIn: ['gemini'],
  },
  cursor: {
    runtime: 'cursor',
    executable: 'cursor-agent',
    label: 'Cursor Agent',
    managers: [],
    script: { line: 'curl https://cursor.com/install -fsS | bash', documentedAt: 'https://cursor.com/docs/cli' },
    signIn: ['cursor-agent'],
  },
} satisfies Record<InstallRuntime, Recipe>

/** The install step for a runtime: every runtime `harness.versions` inventories has one, so this never misses. */
const recipeOf = (runtime: InstallRuntime): Recipe => recipes[runtime]

/** Signing in is the CLI's own prompt: the plan says so, and nothing notrecode does reads what it writes. */
const signInNote = (label: string) =>
  `${label} signs in itself: run the command and follow its own prompt. notrecode never reads, copies or prints the token that writes.`

const fingerprintOf = (target: Omit<HarnessInstallTarget, 'fingerprint'>) =>
  fnv1a(
    [
      target.runtime,
      target.executable,
      target.state,
      target.resolvedPath ?? '',
      target.command?.manager ?? '',
      target.command?.argv.join('\u0000') ?? '',
      target.command?.pipesScript === true ? 'script' : 'argv',
      target.command?.documentedAt ?? '',
    ].join('\u0001'),
  )

const seal = (target: Omit<HarnessInstallTarget, 'fingerprint'>): HarnessInstallTarget => ({ ...target, fingerprint: fingerprintOf(target) })

/** The env this process may tell the installer about: never a provider profile or a token this installation holds. */
const installerEnv = Effect.gen(function* () {
  const read = (name: string) => Effect.orElseSucceed(Config.option(Config.String(name)), () => Option.none<string>())
  const [searchPath, home, temp] = yield* Effect.all([read('PATH'), read('HOME'), read('TMPDIR')])

  const entries: Array<readonly [string, string]> = [
    ['CI', '1'],
    ['NO_COLOR', '1'],
    ...(Option.isSome(searchPath) ? ([['PATH', searchPath.value]] as const) : []),
    // npm reads its cache and its prefix from HOME, and `uv` keeps its tool bin under the XDG data home: the real values
    // are the ones an install must write to, so they are passed as they are.
    ...(Option.isSome(home)
      ? ([
          ['HOME', home.value],
          ['USERPROFILE', home.value],
        ] as const)
      : []),
    ...(Option.isSome(home)
      ? ([
          ['XDG_DATA_HOME', `${home.value}/.local/share`],
          ['XDG_CONFIG_HOME', `${home.value}/.config`],
        ] as const)
      : []),
    ...(Option.isSome(temp) ? ([['TMPDIR', temp.value]] as const) : []),
  ]
  return Object.fromEntries(entries)
})

interface InstallDeps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}

/** One outcome's own fields: the runtime, the executable and the sign-in come from the target. */
type OutcomeFields = Pick<HarnessInstallOutcome, 'state' | 'message' | 'hint'> & Partial<Pick<HarnessInstallOutcome, 'resolvedPath' | 'exitCode'>>

type Answer =
  | { readonly kind: 'exit'; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'start-failed'; readonly message: string }

/** Installer output a person reads: bounded, and never a credential a vendor's script may have printed. */
const redact = (text: string) =>
  text
    .replace(/(?:_authToken|token|password|secret|api[_-]?key)\s*[=:]\s*\S+/giu, '$1 [redacted]')
    .replace(/npm_[A-Za-z0-9]{16,}/gu, 'npm_[redacted]')
    .replace(/(?:sk|ghp|github_pat|xox[abp])[-_][A-Za-z0-9_-]{16,}/gu, '[redacted]')
    .slice(0, 400)

/**
 * Install a missing agent CLI the way its provider documents, once, after one approval — and never read the account it
 * signs in with afterwards. The plan is a fingerprint of the exact command, so an approval names one step; the install
 * recomputes it and refuses anything else, which is why no plan is written down and no approval lingers.
 */
export const makeHarnessInstall = Effect.fnUntraced(function* () {
  const deps: InstallDeps = {
    fs: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
    spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
  }
  const findOnPath = (command: string) => findExecutable(deps)(command)

  /** The vendor's own shell, found on this machine rather than on PATH: a pinned PATH must not decide whether it exists. */
  const shellOf = Effect.gen(function* () {
    const candidates = deps.path.sep === '\\' ? [] : ['/bin/sh', '/usr/bin/sh']
    // A candidate that cannot be stat'ed is simply not there: no shell is a plan notrecode cannot drive, not a failure.
    const found = yield* Effect.findFirst(candidates, candidate => deps.fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))

    return Option.getOrUndefined(found)
  })

  /** The official command for this OS, best first: an exact package-manager argv, else the vendor's documented one-liner. */
  const commandFor = Effect.fnUntraced(function* (recipe: Recipe): Effect.fn.Return<HarnessInstallCommand | undefined> {
    const located = yield* Effect.forEach(recipe.managers, manager =>
      Effect.map(findOnPath(manager.command), path => Option.map(path, resolved => ({ manager, resolved }))),
    )
    const [managed] = located.flatMap(entry => (Option.isSome(entry) ? [entry.value] : []))
    if (managed !== undefined)
      return {
        manager: managed.manager.manager,
        argv: [managed.resolved, ...managed.manager.argv],
        pipesScript: false,
        documentedAt: managed.manager.documentedAt,
      }
    const script = recipe.script
    if (script === undefined) return undefined
    const shell = yield* shellOf

    if (shell === undefined) return undefined
    return { manager: 'script', argv: [shell, '-c', script.line], pipesScript: true, documentedAt: script.documentedAt }
  })

  const decide = Effect.fnUntraced(function* (input: { readonly recipe: Recipe; readonly installed: string | undefined }) {
    const recipe = input.recipe
    const signIn = { argv: [...recipe.signIn], note: signInNote(recipe.label) }
    const command = input.installed === undefined ? yield* commandFor(recipe) : undefined

    if (input.installed !== undefined)
      return seal({
        runtime: recipe.runtime,
        executable: recipe.executable,
        state: 'installed',
        resolvedPath: input.installed,
        command: null,
        effects: 'None: the CLI is already installed, so nothing is downloaded.',
        rollback: 'None needed: nothing was run.',
        signIn,
        hint: `${recipe.executable} is installed at ${input.installed}; \`notre harness versions\` shows its version, and \`notre harness plan\` previews an update.`,
      })
    if (command === undefined)
      return seal({
        runtime: recipe.runtime,
        executable: recipe.executable,
        state: 'manual',
        resolvedPath: null,
        command: null,
        effects: 'None: notrecode has no install step it can run on this machine.',
        rollback: 'None needed: nothing was run.',
        signIn,
        hint: `Install ${recipe.label} the way its documentation says (${recipe.script?.documentedAt ?? recipe.managers[0]?.documentedAt ?? 'its own site'}), then run \`notre harness versions\` to see it.`,
      })
    return seal({
      runtime: recipe.runtime,
      executable: recipe.executable,
      state: 'missing',
      resolvedPath: null,
      command,
      effects:
        command.pipesScript === true
          ? `Downloads ${recipe.label} by running the vendor's own install line in a shell. Nothing of NOTREcode's own is written, and the installer sees no credential of this installation.`
          : `Installs ${recipe.label} through ${command.manager}; nothing else on this machine is touched, and the installer sees no credential of this installation.`,
      rollback:
        command.manager === 'npm'
          ? `Undo with \`npm uninstall --global ${command.argv.at(-1) ?? recipe.executable}\` if this does not work.`
          : `Uninstall ${recipe.label} the way its documentation says if this does not work.`,
      signIn,
      hint: `Runs \`${command.argv.join(' ')}\` once, then starts ${recipe.executable} to prove it answers.`,
    })
  })

  const plan = Effect.fn('harness install plan')(function* (input: { readonly runtime: InstallRuntime }): Effect.fn.Return<HarnessInstallPlan> {
    const recipe = recipeOf(input.runtime)
    const installed = Option.getOrUndefined(yield* findOnPath(recipe.executable))
    const target = yield* decide({ recipe, installed })

    return { planId: target.fingerprint, createdAt: yield* Clock.currentTimeMillis, targets: [target] }
  })

  const spawnAnswer = (options: {
    readonly argv: ReadonlyArray<string>
    readonly env: Record<string, string>
    readonly cwd?: string | undefined
    readonly limit: number
    readonly timeoutMs: number
  }): Effect.Effect<Answer> =>
    Effect.gen(function* () {
      const [binary, ...args] = options.argv
      if (binary === undefined) return { kind: 'start-failed', message: 'the step carries no argv' } as const
      const capture = Effect.gen(function* () {
        const child = yield* deps.spawner.spawn(
          ChildProcess.make(binary, args, {
            cwd: options.cwd,
            env: options.env,
            // Closed on purpose: an installer is a vendored download, and it never needs this installation's environment.
            extendEnv: false,
            stdin: 'ignore',
            forceKillAfter: '5 seconds',
          }),
        )
        const captured = yield* Effect.all(
          { exitCode: child.exitCode, stdout: boundedText(child.stdout, options.limit), stderr: boundedText(child.stderr, options.limit) },
          { concurrency: 'unbounded' },
        )

        return { kind: 'exit', ...captured } as const
      }).pipe(Effect.scoped)
      return yield* Effect.timeoutOrElse(capture, {
        duration: options.timeoutMs,
        orElse: () => Effect.succeed({ kind: 'timeout' } as const),
      }).pipe(
        Effect.catchIf(
          error => error === 'output-limit',
          () => Effect.succeed({ kind: 'start-failed', message: 'the installer printed more than it may, so it was stopped' } as const),
        ),
        Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed({ kind: 'start-failed', message: `${binary} could not be started` } as const)),
      )
    })

  /** Exit 0 is not proof on its own: the CLI has to start and answer, from a home that holds none of its profile. */
  const answers = Effect.fnUntraced(function* (resolvedPath: string) {
    const probe = Effect.gen(function* () {
      const home = yield* deps.fs.makeTempDirectoryScoped({ prefix: 'notre-install-probe-' })
      const env = yield* installerEnv
      const answer = yield* spawnAnswer({
        argv: [resolvedPath, '--version'],
        env: { ...env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home },
        cwd: home,
        limit: 4_096,
        timeoutMs: 20_000,
      })

      return answer.kind === 'exit' && answer.exitCode === 0
    }).pipe(Effect.scoped)
    // A probe that cannot even make its temporary home did not prove the CLI answers.
    return yield* Effect.orElseSucceed(probe, () => false)
  })

  const run = Effect.fn('harness install')(function* (input: {
    readonly runtime: InstallRuntime
    readonly planId: string
  }): Effect.fn.Return<HarnessInstallReport, HarnessInstallPlanStale> {
    const planned = yield* plan({ runtime: input.runtime })
    const [target] = planned.targets
    // The approval names one exact command: recomputing the plan is what proves it is still this machine's.
    if (target === undefined || planned.planId !== input.planId)
      return yield* new HarnessInstallPlanStale({
        planId: input.planId,
        message: `This machine changed since the plan was printed (${
          target === undefined ? 'it has no step for this CLI' : `${input.runtime} is now ${target.state}`
        }), so the command the person approved is not the one notrecode would run. Nothing was run.`,
        hint: `Run \`notre ops run harness.installPlan '{"runtime":"${input.runtime}"}'\` again and approve the command it prints.`,
      })
    const startedAt = yield* Clock.currentTimeMillis
    const finish = (fields: OutcomeFields): Effect.Effect<HarnessInstallReport> =>
      Effect.map(Clock.currentTimeMillis, (finishedAt): HarnessInstallReport => ({
        planId: planned.planId,
        startedAt,
        finishedAt,
        outcome: {
          runtime: target.runtime,
          executable: target.executable,
          state: fields.state,
          resolvedPath: fields.resolvedPath ?? target.resolvedPath,
          exitCode: fields.exitCode ?? null,
          message: fields.message,
          hint: fields.hint,
          signIn: target.signIn,
        },
      }))
    const signInStep = `Run \`${target.signIn.argv.join(' ')}\` to sign in: ${target.signIn.note}`
    if (target.state === 'installed') return yield* finish({ state: 'already-installed', message: target.hint, hint: signInStep })
    const command = target.command
    if (command === null)
      return yield* finish({ state: 'manual', message: `notrecode does not install ${target.executable} on this machine.`, hint: target.hint })
    const answer = yield* spawnAnswer({ argv: command.argv, env: yield* installerEnv, limit: 8_192, timeoutMs: installTimeoutMs })
    const byHand = `Run \`${command.argv.join(' ')}\` yourself`
    if (answer.kind === 'timeout')
      return yield* finish({
        state: 'failed',
        message: `The installer did not finish within ${Math.round(installTimeoutMs / 1000)} s, so it was stopped.`,
        hint: `${byHand} and watch it, then \`notre harness versions\` reads the result.`,
      })
    if (answer.kind === 'start-failed') return yield* finish({ state: 'failed', message: answer.message, hint: `${byHand}, then \`notre harness versions\`.` })
    if (answer.exitCode !== 0)
      return yield* finish({
        state: 'failed',
        message: `The installer exited ${answer.exitCode}${answer.stderr.trim().length === 0 ? '' : `: ${redact(answer.stderr.trim())}`}.`,
        hint: `${byHand} to see the whole output, then \`notre harness versions\`.`,
        exitCode: answer.exitCode,
      })
    // Exit 0 alone is not success: the CLI has to be on PATH and start, or nothing was installed that notrecode can use.
    const installed = Option.getOrUndefined(yield* findOnPath(target.executable))
    if (installed === undefined)
      return yield* finish({
        state: 'failed',
        message: `The installer exited 0, but ${target.executable} is still not on PATH.`,
        hint: 'A new shell may be needed for the installer’s PATH entry: open one and run `notre harness versions`.',
        exitCode: 0,
      })
    if (!(yield* answers(installed)))
      return yield* finish({
        state: 'failed',
        message: `The installer exited 0, but ${installed} does not answer \`--version\`, so the install did not prove itself.`,
        hint: `Run \`${installed} --version\` by hand: it must exit 0 before notrecode runs this CLI.`,
        exitCode: 0,
      })
    return yield* finish({
      state: 'installed',
      resolvedPath: installed,
      exitCode: 0,
      message: `${target.executable} is installed at ${installed} and answers --version.`,
      hint: signInStep,
    })
  })

  return { plan, run }
})

export type HarnessInstall = Effect.Success<ReturnType<typeof makeHarnessInstall>>

/** The two operations this seam contributes, so `plugin.ts` stays one line of wiring. */
export const harnessInstallOperations = [harnessInstallPlan, harnessInstall]
export const harnessInstallContributions = (install: HarnessInstall) => [
  contribute(harnessInstallPlan).impl({ name: 'official-installer', run: input => install.plan(input) }),
  contribute(harnessInstall).impl({ name: 'official-installer', run: input => install.run(input) }),
]
