import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Config, Effect, FileSystem, Option, Path, PlatformError, Semaphore } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { installStepOf, type NixFlakeOwner, nixSystemPackageOf } from './harness.ts'
import { makeNixFlakeOwner } from './nix-flake-owner.ts'
import type { VersionRow } from './version-contract.ts'
import { harnessAdapters, type HarnessInventory, type Provider } from './version-inventory.ts'
import type { UpdatePlans } from './update-plans.ts'
import { boundedText } from './version-registry.ts'
import { fnv1a } from './fingerprint.ts'
import { findOnPath as findExecutable } from '@notrecode/runtime-contracts/which'
import {
  type HarnessUpdateOutcome,
  type HarnessUpdatePlan,
  HarnessUpdatePlanStale,
  type HarnessUpdateReport,
  type HarnessUpdateTarget,
  HarnessUpdateUnavailable,
} from './version-update-contract.ts'

const fingerprintOf = (target: Omit<HarnessUpdateTarget, 'fingerprint'>) =>
  fnv1a(
    [
      target.provider,
      target.executable,
      target.resolvedPath ?? '',
      target.realPath ?? '',
      target.installOwner,
      target.state,
      target.manager ?? '',
      target.fromVersion ?? '',
      target.targetVersion ?? '',
      target.channel ?? '',
      target.argv.join('\u0000'),
      target.lockKey ?? '',
    ].join('\u0001'),
  )

const seal = (target: Omit<HarnessUpdateTarget, 'fingerprint'>): HarnessUpdateTarget => ({ ...target, fingerprint: fingerprintOf(target) })

/** The npm package the registry move would install, from the same adapter registry the inventory reads. */
const npmPackageOf = (provider: Provider) => {
  const registry = harnessAdapters.find(adapter => adapter.provider === provider)?.registry
  return registry?.kind === 'npm' ? registry.pkg : undefined
}

/** The page a CLI's release lives at, from the registry the inventory already evidences for it. */
const releasePageOf = (provider: Provider) => {
  const registry = harnessAdapters.find(adapter => adapter.provider === provider)?.registry
  if (registry === undefined) return undefined
  return registry.kind === 'npm' ? `https://www.npmjs.com/package/${registry.pkg}` : `https://pypi.org/project/${registry.pkg}/`
}

/** The prefix an npm global install owns, from the `node_modules` tree the executable resolves through. */
const npmPrefixOf = (realPath: string) => /^(.*?)(?:\/lib)?\/node_modules\//u.exec(realPath)?.[1]

/** The formula a Homebrew Cellar path belongs to. */
const formulaOf = (realPath: string) => /(?:^|\/)(?:Cellar|Caskroom)\/([^/]+)\//u.exec(realPath)?.[1]

/** Installer output a person reads: bounded, and never a credential it may have printed. */
const redact = (text: string) =>
  text
    .replace(/(?:_authToken|token|password|secret)\s*[=:]\s*\S+/giu, '$1 [redacted]')
    .replace(/npm_[A-Za-z0-9]{16,}/gu, 'npm_[redacted]')
    .slice(0, 400)

/**
 * The step a person runs for an install notrecode does not drive. Each owner names its own installer and the re-read that
 * proves it: a Nix store path and a manual install are described, never touched.
 */
const manualHint = (row: VersionRow, pkg: string | undefined) => {
  const targetStep = ' `notre harness versions --refresh` looks up the registry version; pass `--version` when the registry is not the answer.'
  switch (row.installOwner) {
    case 'nix':
      return 'The executable resolves inside the Nix store, which notrecode never modifies: change the flake input or package pin that installs it, run nixapply, then re-read.'
    case 'brew': {
      const formula = row.realPath === undefined ? undefined : formulaOf(row.realPath.replaceAll('\\', '/'))
      return formula === undefined
        ? 'Run `brew list --versions` to name the formula, then `brew upgrade <formula>`, then re-read.'
        : `Run \`brew upgrade ${formula}\`, then re-read.`
    }
    case 'binary':
      return 'Run the official installer for this CLI again (it lives in its standalone layout), then re-read: notrecode does not download standalone builds.'
    case 'npm':
      if (pkg !== undefined && row.latestCompatibility !== 'same-registry-package')
        return `The running copy is not the ${pkg} package (its path does not cross that package): reinstall it with \`npm install --global ${pkg}@<version>\` when that is the install a person wants, or update it the way it was installed.${targetStep}`
      return `No target version is known yet, and notrecode only runs the npm package a CLI belongs to.${targetStep} Pass \`--version <version>\` to choose one.`
    default:
      return `Update it the way it was installed: \`notre harness versions --json\` shows the owner evidence.${targetStep}`
  }
}

/** The manager a row's update would run, when this installation drives one: a matching npm global package. */
const npmManager = (row: VersionRow) =>
  row.installOwner === 'npm' && row.latestCompatibility === 'same-registry-package' && row.realPath !== undefined && npmPackageOf(row.provider) !== undefined

/**
 * The installers this installation can run, each resolved on its own `PATH`. A manager that is not installed keeps its
 * rows manual with the command a person runs instead: notrecode never falls back to a shell or an interactive prompt.
 */
interface Managers {
  readonly npm: Option.Option<string>
  readonly brew: Option.Option<string>
  readonly nix: Option.Option<string>
}

/**
 * What an update of one row would do. Every branch states its evidence: a row is `ready` only when this installation
 * has the installer that owns it — brew, or the npm prefix and package — and anything less is `manual` with the step a
 * person runs instead.
 */
const decide = (input: {
  readonly row: VersionRow
  readonly targetVersion: string | undefined
  readonly managers: Managers
  readonly nixOwner?: NixFlakeOwner | undefined
}): HarnessUpdateTarget => {
  const row = input.row
  const identity = {
    provider: row.provider,
    executable: row.executable,
    installOwner: row.installOwner,
    resolvedPath: row.resolvedPath ?? null,
    realPath: row.realPath ?? null,
    fromVersion: row.version ?? null,
    targetVersion: null,
    channel: null,
    manager: null,
    lockKey: null,
  }
  const untouched = { argv: [], effects: 'None: notrecode changed nothing on this machine.', rollback: 'None needed: nothing changed.' }
  if (row.installedState !== 'installed') return seal({ ...identity, ...untouched, state: 'missing', hint: row.hint })
  const pkg = npmPackageOf(row.provider)
  const targetVersion = input.targetVersion ?? (row.latestCompatibility === 'same-registry-package' ? row.latest : undefined)
  if (row.version !== undefined && targetVersion !== undefined && row.version === targetVersion)
    return seal({
      ...identity,
      targetVersion,
      argv: [],
      effects: 'None: the CLI already reports the target version.',
      rollback: 'None needed: nothing changed.',
      state: 'current',
      hint: `${row.executable} already reports ${targetVersion}; nothing to do.`,
    })
  // An install its own package manager owns is upgraded by that manager, not by npm: brew's Cellar and Caskroom are two
  // different commands, `nix profile upgrade` rewrites a profile generation, and a store path outside a user profile
  // belongs to a configuration notrecode does not rebuild.
  const step = installStepOf(row, { releasePage: releasePageOf(row.provider), nixOwner: input.nixOwner })
  if (step !== undefined) {
    const driven = step.driven
    const installer = driven === undefined ? undefined : Option.getOrUndefined(input.managers[driven.installer])
    if (driven === undefined) return seal({ ...identity, ...untouched, state: 'manual', hint: step.hint })
    // The install's own installer is not on this machine: the step is still the right one, and a person runs it.
    if (installer === undefined)
      return seal({
        ...identity,
        ...untouched,
        state: 'manual',
        hint: `${step.hint} ${driven.installer} is not on this machine, so notrecode will not run it: run the command above yourself, or install ${driven.installer} and plan again.`,
      })
    const argv = [installer, ...driven.args]
    // `manager` stays null: it names npm's registry move, and this argv names its own installer, so `channel` says which.
    return seal({
      ...identity,
      channel: driven.channel,
      argv,
      effects: driven.effects,
      rollback: driven.rollback,
      lockKey: driven.lockKey,
      state: 'ready',
      hint: step.hint,
    })
  }
  if (targetVersion === undefined) return seal({ ...identity, ...untouched, state: 'manual', hint: manualHint(row, pkg) })
  const rollback =
    pkg === undefined || row.version === undefined
      ? 'notrecode cannot reinstall the previous version: its exact version was not read.'
      : `npm install --global --ignore-scripts ${pkg}@${row.version}`
  const npm = Option.getOrUndefined(input.managers.npm)
  const prefix = row.realPath === undefined ? undefined : npmPrefixOf(row.realPath.replaceAll('\\', '/'))
  if (npm === undefined || pkg === undefined || prefix === undefined || !npmManager(row))
    return seal({ ...identity, ...untouched, targetVersion, state: 'manual', hint: manualHint(row, pkg) })
  const argv = [npm, 'install', '--global', '--ignore-scripts', `${pkg}@${targetVersion}`]
  return seal({
    ...identity,
    targetVersion,
    channel: 'registry latest',
    manager: 'npm',
    argv,
    effects: `Replaces the ${pkg} package inside ${prefix} with ${targetVersion} through npm; lifecycle scripts do not run.`,
    rollback,
    lockKey: prefix,
    state: 'ready',
    hint: `Runs \`${argv.join(' ')}\`, then re-reads ${row.executable} to prove the version changed.`,
  })
}

/** The environment the installer runs in: the caller's PATH and HOME, scrubbed of nothing else and kept non-interactive. */
const managerEnv = Effect.gen(function* () {
  const searchPath = Option.getOrUndefined(yield* Effect.orElseSucceed(Config.option(Config.String('PATH')), () => Option.none<string>()))
  const home = Option.getOrUndefined(yield* Effect.orElseSucceed(Config.option(Config.String('HOME')), () => Option.none<string>()))

  const base = { CI: '1', NO_COLOR: '1' }
  const withPath = searchPath === undefined ? base : { ...base, PATH: searchPath }
  // HOME must be the real one: npm reads its cache and its global prefix from it, and an empty value would create both
  // inside the temporary probe home.
  return home === undefined ? withPath : { ...withPath, HOME: home, USERPROFILE: home }
})

export interface VersionUpdateDeps {
  readonly inventory: HarnessInventory
  /** Where an approved plan is kept between the preview and the update, which are separate processes. */
  readonly plans: UpdatePlans
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly managerTimeoutMs: number
  /** How long an approved plan stays usable: an approval does not linger while the machine changes under it. */
  readonly planTtlMs: number
  /** The Nix flake that configures this machine; unset reads `NH_FLAKE`, and neither keeps the generic Nix step. */
  readonly nixFlake?: string | undefined
}

type ManagerAnswer =
  | { readonly kind: 'exit'; readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'start-failed'; readonly message: string }

/**
 * Local harness update: preview an immutable, fingerprinted plan, then run only the installers notrecode drives, one
 * install at a time, and re-read each executable to prove its version. A Nix-hosted or manually installed CLI is
 * described with the step a person runs; notrecode never writes the Nix store and never escalates privileges.
 */
export const makeVersionUpdate = (deps: VersionUpdateDeps) => {
  const locks = new Map<string, Semaphore.Semaphore>()
  const lockFor = (key: string) => {
    const existing = locks.get(key)
    if (existing !== undefined) return existing
    const created = Semaphore.makeUnsafe(1)
    locks.set(key, created)
    return created
  }
  /**
   * An approved plan outlives the process that printed it: `notre harness plan` and `notre harness update` are two runs of
   * `notre`, and an approval that only lived in memory would make the update unusable from the CLI. It expires, and its
   * targets are re-resolved before any side effect anyway.
   */
  const remember = (plan: HarnessUpdatePlan, targetVersion: string | undefined) => deps.plans.keep({ plan, targetVersion: targetVersion ?? null })

  const nixOwnerOf = makeNixFlakeOwner(deps)

  /**
   * The flake part that installs each configuration-owned Nix row, keyed by provider: only words for the manual step,
   * so it is read for the preview and never re-read before a side effect (the fingerprint does not include it).
   */
  const nixOwners = Effect.fnUntraced(function* (rows: ReadonlyArray<VersionRow>) {
    const configured =
      deps.nixFlake ?? Option.getOrUndefined(yield* Effect.orElseSucceed(Config.option(Config.String('NH_FLAKE')), () => Option.none<string>()))
    if (configured === undefined || configured.length === 0) return new Map<Provider, NixFlakeOwner>()
    const flake = deps.path.resolve(configured)
    const owned = rows.flatMap(row => {
      const pname = nixSystemPackageOf(row)
      return pname === undefined ? [] : [{ provider: row.provider, pname }]
    })
    const found = yield* Effect.forEach(owned, each => Effect.map(nixOwnerOf({ flake, pname: each.pname }), owner => [each.provider, owner] as const), {
      concurrency: 2,
    })

    return new Map<Provider, NixFlakeOwner>(found)
  })

  /** The first executable on this process's `PATH`: the installer a plan is allowed to run. */
  const findOnPath = (command: string) => findExecutable(deps)(command)

  /**
   * The installers this installation drives, resolved once per call. A manager nobody installed is `None`, and every
   * row it owns stays manual: an absent `brew` never turns into a shell lookup or an interactive prompt.
   */
  const resolveManagers = Effect.gen(function* () {
    const [npm, brew, nix] = yield* Effect.all([findOnPath('npm'), findOnPath('brew'), findOnPath('nix')], { concurrency: 'unbounded' })

    return { npm, brew, nix } satisfies Managers
  })

  const plan = Effect.fn('harness update plan')(function* (input: {
    readonly providers?: ReadonlyArray<Provider> | undefined
    readonly targetVersion?: string | undefined
    readonly refresh?: boolean | undefined
  }): Effect.fn.Return<HarnessUpdatePlan, HarnessUpdateUnavailable, Kernel> {
    // The inventory's own failure keeps its message and hint: previewing an update needs a read that answered. The
    // providers go to the read, not only to the filter below: a plan for one CLI must not probe the seven on PATH
    // (`copilot --version` alone was 1.7 s on the audit box).
    const rows = yield* deps.inventory
      .read({ refresh: input.refresh, providers: input.providers })
      .pipe(Effect.mapError(error => new HarnessUpdateUnavailable({ message: error.message, hint: error.hint })))
    const selected = input.providers === undefined ? rows : rows.filter(row => input.providers?.includes(row.provider) === true)
    const managers = yield* resolveManagers
    const owners = yield* nixOwners(selected)
    const targets = selected.map(row => decide({ row, targetVersion: input.targetVersion, managers, nixOwner: owners.get(row.provider) }))
    const createdAt = yield* Clock.currentTimeMillis
    const summary = {
      ready: targets.filter(target => target.state === 'ready').length,
      current: targets.filter(target => target.state === 'current').length,
      manual: targets.filter(target => target.state === 'manual').length,
      missing: targets.filter(target => target.state === 'missing').length,
    }
    const approved: HarnessUpdatePlan = {
      planId: fnv1a(targets.map(target => target.fingerprint).join('|')),
      createdAt,
      expiresAt: createdAt + deps.planTtlMs,
      targets,
      summary,
    }
    yield* remember(approved, input.targetVersion)

    return approved
  })

  const runManager = Effect.fn('harness installer')(function* (target: HarnessUpdateTarget): Effect.fn.Return<ManagerAnswer> {
    const [command, ...args] = target.argv
    if (command === undefined) return { kind: 'start-failed', message: 'the approved plan carries no argv' } as const
    const env = yield* managerEnv
    const capture = Effect.gen(function* () {
      const child = yield* deps.spawner.spawn(
        ChildProcess.make(command, args, {
          env,
          extendEnv: true,
          stdin: 'ignore',
          forceKillAfter: '5 seconds',
        }),
      )
      const captured = yield* Effect.all(
        { exitCode: child.exitCode, stdout: boundedText(child.stdout, 8_192), stderr: boundedText(child.stderr, 8_192) },
        { concurrency: 'unbounded' },
      )

      return { kind: 'exit', ...captured } as const
    }).pipe(Effect.scoped)
    return yield* Effect.timeoutOrElse(capture, {
      duration: deps.managerTimeoutMs,
      orElse: () => Effect.succeed({ kind: 'timeout' } as const),
    }).pipe(
      Effect.catchIf(
        error => error === 'output-limit',
        () => Effect.succeed({ kind: 'start-failed', message: 'the installer printed more than 8 KB, so it was stopped' } as const),
      ),
      Effect.catchIf(PlatformError.isPlatformError, () =>
        Effect.succeed({ kind: 'start-failed', message: `${command} could not be started: ${args.join(' ')}` } as const),
      ),
    )
  })

  /** One outcome row: every nullable field is present, so a renderer never guesses between absent and unknown. */
  const outcomeOf = (
    target: Pick<HarnessUpdateTarget, 'provider' | 'executable' | 'fromVersion' | 'targetVersion'>,
    fields: {
      readonly state: HarnessUpdateOutcome['state']
      readonly message: string
      readonly hint: string
      readonly verifiedVersion?: string | null | undefined
      readonly exitCode?: number | null | undefined
    },
  ): HarnessUpdateOutcome => ({
    provider: target.provider,
    executable: target.executable,
    state: fields.state,
    fromVersion: target.fromVersion,
    targetVersion: target.targetVersion,
    verifiedVersion: fields.verifiedVersion ?? null,
    exitCode: fields.exitCode ?? null,
    message: fields.message,
    hint: fields.hint,
  })

  /** One target, under its install's lock: re-resolve, re-check the approval, write, then prove the version. */
  const executeOne = (input: { readonly target: HarnessUpdateTarget; readonly targetVersion: string | undefined }) =>
    lockFor(input.target.lockKey ?? `provider:${input.target.provider}`).withPermit(
      // The installer's own run is not interruptible: an interrupted npm leaves a half-written package where a killed
      // `--version` probe is harmless. Cancellation lands between targets instead, so nothing claims a partial success.
      Effect.uninterruptible(
        Effect.gen(function* () {
          const target = input.target
          const failed = (
            message: string,
            hint: string,
            extra: { readonly verifiedVersion?: string | null | undefined; readonly exitCode?: number | null | undefined } = {},
          ): HarnessUpdateOutcome => outcomeOf(target, { state: 'failed', message, hint, verifiedVersion: extra.verifiedVersion, exitCode: extra.exitCode })
          if (deps.inventory.busy(target.provider)) return busyOutcome(target)
          // Both reads are `fresh`: the preview compares fingerprints with what the files hold now, and the re-read after
          // the installer proves the version it wrote rather than the one a cached row still shows.
          const reread = deps.inventory.fresh({ providers: [target.provider] })
          const firstRead = yield* Effect.result(reread)
          if (firstRead._tag === 'Failure') return failed(firstRead.failure.message, firstRead.failure.hint)
          const fresh = firstRead.success.find(row => row.provider === target.provider)
          if (fresh === undefined) return failed(`The inventory has no ${target.provider} row anymore.`, 'Preview again: `notre harness plan`.')
          const managers = yield* resolveManagers
          const decision = decide({ row: fresh, targetVersion: input.targetVersion, managers })
          if (decision.state === 'current')
            return outcomeOf(target, {
              state: 'already-current',
              verifiedVersion: fresh.version,
              message: `${target.executable} already reports ${target.targetVersion ?? 'the target version'}.`,
              hint: 'Nothing to do.',
            })
          if (decision.fingerprint !== target.fingerprint || decision.state !== 'ready')
            return failed(
              `${target.executable} changed after the preview (${decision.state}); nothing was written for it.`,
              'Preview again and approve the new plan: the approval named the copy this machine had.',
            )
          const prefix = decision.lockKey
          if (prefix === null) return failed(`The install of ${target.executable} has no provable prefix.`, manualHint(fresh, npmPackageOf(target.provider)))
          // npm is the one installer whose prefix notrecode writes into itself, so its prefix is checked first and the run
          // fails closed. brew and nix own their permissions and refuse in their own words, with their own repair step.
          if (decision.manager === 'npm') {
            const writable = yield* deps.fs.access(prefix, { writable: true }).pipe(
              Effect.as(true),
              Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed(false)),
            )
            if (!writable)
              return failed(
                `${prefix} is not writable, so notrecode did not run the installer.`,
                `Fix the ownership of ${prefix} (npm's own prefix), or run \`${decision.argv.join(' ')}\` yourself, then re-read.`,
              )
          }
          const answer = yield* runManager(decision)
          if (answer.kind === 'timeout')
            return failed(
              `The installer for ${target.executable} did not finish within ${Math.round(deps.managerTimeoutMs / 1000)} s, so it was stopped.`,
              `Run \`${decision.argv.join(' ')}\` yourself and watch it, then re-read with \`notre harness versions\`.`,
            )
          if (answer.kind === 'start-failed') return failed(answer.message, `Run \`${decision.argv.join(' ')}\` yourself, then re-read.`)
          if (answer.exitCode !== 0)
            return failed(
              `The installer exited ${answer.exitCode}${answer.stderr.trim().length === 0 ? '' : `: ${redact(answer.stderr.trim())}`}.`,
              `Run \`${decision.argv.join(' ')}\` yourself to see the whole output, then re-read.`,
              { exitCode: answer.exitCode },
            )
          // Exit 0 alone is not success: read the executable the row selected and compare.
          const afterRead = yield* Effect.result(reread)

          if (afterRead._tag === 'Failure')
            return failed(`The installer exited 0, but re-reading ${target.executable} failed: ${afterRead.failure.message}`, afterRead.failure.hint, {
              exitCode: 0,
            })
          const verified = afterRead.success.find(row => row.provider === target.provider)?.version
          // A step whose target is whatever the installer ships now (brew, a Nix profile) has no version to compare:
          // the read proves it moved away from the copy the preview named, and a re-read of the same version is no update.
          if (target.targetVersion === null) {
            if (verified !== undefined && verified !== target.fromVersion)
              return outcomeOf(target, {
                state: 'updated',
                verifiedVersion: verified,
                exitCode: 0,
                message: `${target.executable} now reports ${verified}.`,
                hint: rollbackHint(decision.rollback),
              })
            return outcomeOf(target, {
              state: 'already-current',
              verifiedVersion: verified ?? null,
              exitCode: 0,
              message: `${target.executable} still reports ${verified ?? 'no parseable version'} after \`${decision.argv.join(' ')}\`: that installer had nothing newer to give it.`,
              hint: `Nothing was changed. \`${decision.argv.join(' ')}\` again once the release you expected is published.`,
            })
          }
          if (verified !== undefined && verified === target.targetVersion)
            return outcomeOf(target, {
              state: 'updated',
              verifiedVersion: verified,
              exitCode: 0,
              message: `${target.executable} now reports ${verified}.`,
              hint: rollbackHint(decision.rollback),
            })
          return failed(
            `The installer exited 0, but ${target.resolvedPath ?? target.executable} reports ${verified ?? 'no parseable version'} instead of ${target.targetVersion ?? 'the target version'}.`,
            'Another copy earlier on PATH may be the one that runs: `notre harness versions --json` lists the shadowed copies.',
            { exitCode: 0, verifiedVersion: verified },
          )
        }),
      ),
    )

  /**
   * A `ready` target whose CLI this installation is running right now: replacing the binary under a live child is the
   * collision the plan forbids. The read is what the update would do next, so it is not an error, only a wait.
   */
  const busyOutcome = (target: HarnessUpdateTarget): HarnessUpdateOutcome =>
    outcomeOf(target, {
      state: 'busy',
      message: `${target.executable} is being read or run by this installation right now.`,
      hint: 'Retry once that read or turn finishes: this is what keeps a running CLI from being replaced under itself.',
    })

  /** A target the plan never marked `ready`, reported with the step a person runs instead. */
  const skipped = (target: HarnessUpdateTarget): HarnessUpdateOutcome => {
    if (target.state === 'current')
      return outcomeOf(target, {
        state: 'already-current',
        message: `${target.executable} already reports ${target.targetVersion ?? 'the target version'}.`,
        hint: target.hint,
      })
    if (target.state === 'missing')
      return outcomeOf(target, { state: 'missing', message: `${target.executable} is not installed, so there is nothing to update.`, hint: target.hint })
    return outcomeOf(target, { state: 'manual', message: `notrecode does not drive the installer of ${target.executable}.`, hint: target.hint })
  }

  /** A `ready` target with no outcome: it never ran, and a cancellation is not a success. */
  const cancelled = (target: HarnessUpdateTarget): HarnessUpdateOutcome =>
    outcomeOf(target, {
      state: 'cancelled',
      message: `The update was stopped before ${target.executable} ran; nothing was changed for it.`,
      hint: 'Run `notre harness update` again with the same plan while it is still valid.',
    })

  const run = Effect.fn('harness update')(function* (input: {
    readonly planId: string
    readonly providers?: ReadonlyArray<Provider> | undefined
  }): Effect.fn.Return<HarnessUpdateReport, HarnessUpdateUnavailable | HarnessUpdatePlanStale, Kernel> {
    const stored = yield* deps.plans.get(input.planId)
    if (Option.isNone(stored))
      return yield* new HarnessUpdatePlanStale({
        planId: input.planId,
        message: 'No plan with that id is pending: it expired, or this installation never printed it.',
        hint: 'Run `notre harness plan` again and approve the plan it prints: nothing was changed.',
      })
    const approved = stored.value
    const now = yield* Clock.currentTimeMillis
    if (approved.plan.expiresAt <= now)
      return yield* new HarnessUpdatePlanStale({
        planId: input.planId,
        message: 'The approved plan expired; nothing was changed.',
        hint: 'Run `notre harness plan` again: a stale approval is not one to act on.',
      })
    const known = new Set(approved.plan.targets.map(target => target.provider))
    const unknown = (input.providers ?? []).filter(provider => !known.has(provider))
    if (unknown.length > 0)
      return yield* new HarnessUpdatePlanStale({
        planId: input.planId,
        message: `The approved plan does not include ${unknown.join(', ')}; nothing was changed.`,
        hint: 'Preview again with those CLIs in the plan: an approval names the exact changes it allows.',
      })
    const targets =
      input.providers === undefined ? approved.plan.targets : approved.plan.targets.filter(target => input.providers?.includes(target.provider) === true)
    const pending = targets.filter(target => target.state === 'ready')
    // A CLI this installation is running right now is not read or replaced: its own probe is what would collide.
    const busy = new Map<Provider, HarnessUpdateOutcome>(
      pending.filter(target => deps.inventory.busy(target.provider)).map(target => [target.provider, busyOutcome(target)] as const),
    )
    const active = pending.filter(target => !busy.has(target.provider))
    const startedAt = yield* Clock.currentTimeMillis
    // Re-resolve every ready target before any side effect: a changed machine asks for a new approval, once. The read
    // runs under the install's lock, so two updates of one install never probe the same CLI at the same time.
    const reread = yield* Effect.forEach(
      active,
      target =>
        lockFor(target.lockKey ?? `provider:${target.provider}`).withPermit(
          Effect.gen(function* () {
            const rows = yield* deps.inventory.fresh({ providers: [target.provider] })

            return rows.find(row => row.provider === target.provider)
          }),
        ),
      { concurrency: 1 },
    ).pipe(
      Effect.mapError(
        error =>
          new HarnessUpdatePlanStale({
            planId: input.planId,
            message: `The inventory stopped answering: ${error.message}. Nothing was changed.`,
            hint: error.hint,
          }),
      ),
    )
    const managers = yield* resolveManagers
    const drifted = active
      .map((target, index) => {
        const row = reread[index]
        if (row === undefined) return target.provider
        return decide({ row, targetVersion: approved.targetVersion ?? undefined, managers }).fingerprint === target.fingerprint ? undefined : target.provider
      })
      .filter(provider => provider !== undefined)
    if (drifted.length > 0)
      return yield* new HarnessUpdatePlanStale({
        planId: input.planId,
        message: `This machine changed since the preview: ${drifted.join(', ')}. Nothing was updated.`,
        hint: 'Run `notre harness plan` again and approve the plan it prints; an approval covers the copies it named.',
      })
    const executed = yield* Effect.forEach(active, target => executeOne({ target, targetVersion: approved.targetVersion ?? undefined }), { concurrency: 1 })

    const byProvider = new Map<Provider, HarnessUpdateOutcome>([...busy, ...executed.map(outcome => [outcome.provider, outcome] as const)])
    const outcomes = targets.map(target => {
      const done = byProvider.get(target.provider)
      if (done !== undefined) return done
      return target.state === 'ready' ? cancelled(target) : skipped(target)
    })
    return { planId: input.planId, startedAt, finishedAt: yield* Clock.currentTimeMillis, outcomes }
  })

  /**
   * Plan, then run what the plan just marked ready, in one call: the surface that asked already took the person's
   * confirmation (an inbox card, a row's own button), so there is no separate planId to hand back.
   */
  const updateNow = Effect.fn('harness update now')(function* (input: {
    readonly providers?: ReadonlyArray<Provider> | undefined
    readonly targetVersion?: string | undefined
    readonly refresh?: boolean | undefined
  }): Effect.fn.Return<HarnessUpdateReport, HarnessUpdateUnavailable | HarnessUpdatePlanStale, Kernel> {
    const planned = yield* plan(input)
    return yield* run({ planId: planned.planId, providers: input.providers })
  })

  return { plan, run, updateNow }
}

const rollbackHint = (rollback: string) => (rollback.startsWith('npm install') ? `Undo with \`${rollback}\` if this version does not work.` : rollback)
