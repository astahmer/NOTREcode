import { Host } from '@notrecode/host'
import { contribute } from '@notrecode/kernel/contribution'
import type { InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { ChildProcessSpawner } from 'effect/process'
import { Duration, Effect, FileSystem, Option, Path, Record, Ref, Scope } from 'effect'
import { runOnce } from './child.ts'
import {
  addMachine,
  ApprovedCommandFailure,
  type AddMachineResult,
  type MachineStatus,
  type MissingPart,
  type PrepareResult,
  type RefuseResult,
  type RemoveResult,
  type RestartResult,
  type StatusReport,
  type WaitingRequest,
  pendingRequests,
  prepareMachine,
  refuseRequest,
  removeSetup,
  restartRequest,
  statusOf,
} from './contracts.ts'
import { restartExchange } from './exchange.ts'
import { keyOwnerOf, notOwnerMessage } from './owner.ts'
import { missingSourceFolders, prepareMachine as prepareTheMachine } from './prepare.ts'
import { pathsOf, remoteHelper, remoteRemoveCommand, sourcesFolderOf, type ApprovedCommandPrograms } from './programs.ts'
import { refuseLine } from './protocol.ts'
import { settingsOf, sshNamePattern, type ApprovedCommandConfig, type MachineSettings } from './settings.ts'
import { runSsh } from './ssh.ts'
import { makeWaitingTable } from './waiting.ts'

/**
 * `approved-command`: the server half of one administrator command approved by fingerprint. `restart` carries a request
 * from an agent to the helper on a machine and the person's answer back; `pending` and `refuse` let a phone see a request
 * and refuse it; `prepare`, `add-machine` and `remove` set a machine up and take it away. The plugin never decides,
 * never signs, never holds a key and never runs `sudo` itself.
 */

/** The setting `prepare` writes and `remove` takes away: one machine name to the ssh name it is reached by. */
const machinesSetting = 'approved-command.machines'

const failure = (message: string, hint: string) => new ApprovedCommandFailure({ message, hint })

const sshHintOf = (target: string) =>
  `Check that ssh ${target} logs in without a prompt (a key in your agent or in ~/.ssh/config), then run \`notre approved-command status --check\` again.`

/** What ssh takes as a name: no leading `-`, and nothing a shell would read as more than one word. */
const isSshName = (name: string) => sshNamePattern.test(name) && name.length <= 255

/** Where Nix's installer puts its programs. A server started outside a login shell often lacks it on its `PATH`. */
const nixFolder = '/nix/var/nix/profiles/default/bin'

/**
 * A program by absolute path, or null: the first folder of this server's `PATH` that holds it, then the first of
 * `standardFolders`, the places its own installer uses.
 */
export const findProgram = Effect.fn('approved-command find program')(function* (
  pathEnv: string | undefined,
  name: string,
  standardFolders: ReadonlyArray<string> = [],
) {
  const fs = yield* FileSystem.FileSystem
  for (const entry of [...(pathEnv ?? '').split(':').filter(each => each.startsWith('/')), ...standardFolders]) {
    if (yield* fs.exists(`${entry}/${name}`)) return `${entry}/${name}`
  }

  return null
})

/**
 * Where everything is, read from this installation: the built-in entry resolves it, so the plugin itself takes the shape
 * in and a test hands its own.
 */
export const installationPrograms = Effect.gen(function* () {
  const host = yield* Host
  const config = yield* RuntimeConfig
  const path = yield* Path.Path
  const env = yield* host.env

  return {
    ssh: '/usr/bin/ssh',
    sh: '/bin/sh',
    hash: host.platform === 'darwin' ? ['/usr/bin/shasum', '-a', '256'] : ['/usr/bin/sha256sum'],
    platform: host.platform,
    arch: host.arch,
    data: `${config.dataDir}/approved-command`,
    // The window's own folder is below the person's home, whatever folder this installation is in (`config.home`).
    support: `${env['HOME'] ?? ''}/Library/Application Support/NOTREcode approved command`,
    sources: sourcesFolderOf({ modulePath: yield* path.fromFileUrl(new URL(import.meta.url)), execPath: host.execPath, path }),
    go: yield* findProgram(env['PATH'], 'go'),
    nix: yield* findProgram(env['PATH'], 'nix', [nixFolder]),
    connectSeconds: 10,
    exchangeMs: 300_000,
  } satisfies ApprovedCommandPrograms
})

interface RemovalProblem {
  readonly path: string
  readonly reason: string
}

type RemovalOutcome = { readonly removed: true; readonly note?: string } | { readonly removed: false; readonly problem: RemovalProblem }

/** The window takes its key, its machines file and its lock away itself; then this plugin's own folder goes. */
const takeTheWindowOff = Effect.fn('approved-command take the window off')(function* (
  programs: ApprovedCommandPrograms,
): Effect.fn.Return<RemovalOutcome, never, FileSystem.FileSystem | Scope.Scope | ChildProcessSpawner.ChildProcessSpawner> {
  const fs = yield* FileSystem.FileSystem
  const paths = pathsOf(programs)
  if (yield* fs.exists(paths.window).pipe(Effect.orElseSucceed(() => false))) {
    const gone = yield* Effect.result(
      runOnce({
        program: paths.window,
        args: ['remove'],
        timeoutMs: 60_000,
        what: 'Removing the approval window’s key',
        hint: 'Close any approval window that is open, then run `notre approved-command remove --everything --yes` again.',
      }),
    )
    if (gone._tag === 'Failure') return { removed: false, problem: { path: paths.window, reason: gone.failure.message } }
    if (gone.success.exitCode !== 0)
      return {
        removed: false,
        problem: {
          path: programs.support,
          reason: `the window would not remove its key: ${gone.success.stderr.trim().split('\n').slice(-3).join(' | ') || 'no output'}`,
        },
      }
  } else {
    for (const name of ['key.blob', 'machines.json', 'lock']) {
      const file = `${programs.support}/${name}`
      const there = yield* fs.lstat(file).pipe(Effect.option)
      if (Option.isNone(there)) continue
      const gone = yield* Effect.result(fs.remove(file))
      if (gone._tag === 'Failure') return { removed: false, problem: { path: file, reason: gone.failure.message } }
    }
  }
  const forgotten = yield* Effect.result(fs.remove(paths.owner, { force: true }))
  if (forgotten._tag === 'Failure') return { removed: false, problem: { path: paths.owner, reason: forgotten.failure.message } }
  const remaining = yield* fs.readDirectory(programs.support).pipe(Effect.option)
  let note: string | undefined
  if (Option.isSome(remaining)) {
    if (remaining.value.length > 0) {
      note = `The approval window’s folder ${programs.support} stayed because it holds files this plugin does not know.`
    } else {
      const removedFolder = yield* Effect.result(fs.remove(programs.support, { force: true }))
      if (removedFolder._tag === 'Failure') return { removed: false, problem: { path: programs.support, reason: removedFolder.failure.message } }
      const stillThere = yield* fs.lstat(programs.support).pipe(Effect.option)
      if (Option.isSome(stillThere)) return { removed: false, problem: { path: programs.support, reason: 'the empty folder could not be removed' } }
    }
  }
  const cleared = yield* Effect.result(fs.remove(programs.data, { recursive: true, force: true }))
  if (cleared._tag === 'Failure') return { removed: false, problem: { path: programs.data, reason: cleared.failure.message } }

  return note === undefined ? { removed: true } : { removed: true, note }
})

/** The operations, so the built-in entry names the same list the plugin registers. */
export const approvedCommandOperations = [restartRequest, pendingRequests, refuseRequest, statusOf, prepareMachine, addMachine, removeSetup]

/**
 * The operations. `programs` is every program and folder, handed in by the built-in entry from this installation and by a
 * test from its own folder, so no test reads a real home or starts the real window. Program paths are not settings on
 * purpose.
 */
export const approvedCommandPlugin = (settings: ApprovedCommandConfig, programs: ApprovedCommandPrograms) =>
  definePlugin({
    id: 'approved-command',
    version: '1.0.0',
    operations: approvedCommandOperations,
    setup: Effect.gen(function* () {
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>()
      const paths = pathsOf(programs)
      const machines = yield* Ref.make<MachineSettings>(settingsOf(settings))
      const waiting = yield* makeWaitingTable
      /** Anything that starts a process or reads a file runs with the services this generation was given. */
      const spawning = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>) =>
        effect.pipe(Effect.provideContext(services))

      /** The machine a request names, or the setup command that names one. */
      const machineOf = (name: string) =>
        Effect.gen(function* () {
          const all = yield* Ref.get(machines)
          const found = Object.hasOwn(all, name) ? all[name] : undefined
          if (found !== undefined) return found
          return yield* failure(
            `${name} is not a machine this installation knows (it knows ${Object.keys(all).sort().join(', ') || 'none yet'})`,
            'Set it up with `notre approved-command prepare --machine <name> --ssh <me@box> --services <x.service>`: the machine name, the ssh name it is reached by, and the services its helper may restart.',
          )
        })

      /** Saves the whole map through `config.set`, so the next generation and every device read the same machines. */
      const saveMachines = (next: MachineSettings): Effect.Effect<unknown, ApprovedCommandFailure, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (Option.isNone(yield* Effect.option(kernel.operation('config.set'))))
            return yield* failure(
              'The settings plugin is off, so a machine cannot be saved',
              'Enable it (`notre plugins enable config`) and run `notre approved-command prepare …` again.',
            )
          yield* kernel.invokeEncoded('config.set', { key: machinesSetting, value: next }).pipe(
            // Whatever the settings plugin answers with, the person reads this plugin's own words for it.
            Effect.mapError(error =>
              failure(
                `The machines could not be saved: ${error.message}`,
                'Check that the settings plugin is on and that this Mac has room, then run the same `notre approved-command` command again.',
              ),
            ),
          )
          yield* Ref.set(machines, next)
        })

      const claimMachine = (name: string) =>
        waiting
          .claim(name)
          .pipe(
            Effect.flatMap(taken =>
              taken
                ? Effect.void
                : Effect.fail(
                    failure(
                      `A request to ${name} is already waiting for a fingerprint`,
                      'Finish it on the Mac, or refuse it: `notre approved-command pending` lists it and `notre approved-command refuse <id>` answers it. Then ask again.',
                    ),
                  ),
            ),
          )

      return [
        contribute(restartRequest).impl({
          name: 'approved-command',
          run: (input): Effect.Effect<RestartResult, ApprovedCommandFailure | InvokeError, Kernel> =>
            Effect.gen(function* () {
              const machine = yield* machineOf(input.machine)
              const invocation = yield* CurrentInvocation

              return yield* Effect.acquireUseRelease(
                claimMachine(input.machine),
                () =>
                  spawning(
                    Effect.scoped(
                      restartExchange({
                        programs,
                        machine: input.machine,
                        target: machine.ssh,
                        service: input.service,
                        reason: input.reason,
                        askedBy: { id: invocation.participant.id, kind: invocation.participant.kind },
                        waiting,
                      }),
                    ),
                  ).pipe(
                    Effect.timeoutOrElse({
                      duration: Duration.millis(programs.exchangeMs),
                      orElse: () =>
                        Effect.fail(
                          failure(
                            `The request to ${input.machine} took longer than ${Math.round(programs.exchangeMs / 1000)} seconds and was ended`,
                            `Look at ${input.service} on ${input.machine} (systemctl status ${input.service}) before asking again: the restart may have run.`,
                          ),
                        ),
                    }),
                  ),
                () => waiting.release(input.machine),
              )
            }),
        }),
        contribute(pendingRequests).impl({
          name: 'waiting',
          run: (): Effect.Effect<ReadonlyArray<WaitingRequest>, never, Kernel> => waiting.list,
        }),
        contribute(refuseRequest).impl({
          name: 'refuse',
          run: (input): Effect.Effect<RefuseResult, ApprovedCommandFailure, Kernel> =>
            Effect.gen(function* () {
              const answered = yield* waiting.answer(input.id, refuseLine)
              if (answered === undefined)
                return yield* failure(`No request with the id ${input.id} is waiting`, '`notre approved-command pending` lists the ones waiting right now.')
              if (!answered.applied)
                return yield* failure(
                  `The request to ${answered.request.machine} was already answered, so this refusal came too late and changed nothing`,
                  `The approval window already gave its answer; if you meant to stop it, look at the service on ${answered.request.machine} before asking again.`,
                )

              return {
                id: answered.request.id,
                machine: answered.request.machine,
                message: `Refused the request to ${answered.request.machine}; nothing ran there and the helper was told no.`,
              }
            }),
        }),
        contribute(statusOf).impl({
          name: 'status',
          run: (input): Effect.Effect<StatusReport, ApprovedCommandFailure, Kernel> =>
            spawning(
              Effect.scoped(
                Effect.gen(function* () {
                  const fs = yield* FileSystem.FileSystem
                  const mac = programs.platform === 'darwin'
                  const windowBuilt = yield* fs.exists(paths.window).pipe(Effect.orElseSucceed(() => false))
                  const keyMade = yield* fs.exists(paths.keyBlob).pipe(Effect.orElseSucceed(() => false))
                  const configured = Object.entries(yield* Ref.get(machines)).sort(([left], [right]) => (left < right ? -1 : 1))
                  const checked = input.check === true
                  const missing: Array<MissingPart> = []

                  if (!mac)
                    missing.push({
                      part: 'mac',
                      detail: `This server runs ${programs.platform}: only the Mac with the approver key asks for a fingerprint.`,
                      next: 'Run `notre approved-command prepare --machine <name> --ssh <me@box> --services <x.service>` from this installation on that Mac: it is the one that reaches the machines it set up.',
                    })
                  const absentSources = mac ? yield* missingSourceFolders(programs) : []
                  if (absentSources.length > 0)
                    missing.push({
                      part: 'sources',
                      detail: `The files this setup builds from are missing from ${programs.sources} (${absentSources.map(name => `${name}/`).join(', ')}).`,
                      next: 'Run `notre approved-command prepare …` from a source checkout, or use a build that ships the folder beside `notre` (`node apps/cli/build.ts --no-binaries` puts it beside `dist/notre.mjs`).',
                    })
                  if (mac && !windowBuilt)
                    missing.push({
                      part: 'window',
                      detail: `The approval window is not built (${paths.window}).`,
                      next: 'Run `notre approved-command prepare --machine <name> --ssh <me@box> --services <x.service>` on this Mac: it builds the window from mac/build.sh.',
                    })
                  if (mac && !keyMade)
                    missing.push({
                      part: 'key',
                      detail: `There is no approver key (${paths.keyBlob}), so nothing can be signed.`,
                      next: 'Run `notre approved-command prepare --machine <name> --ssh <me@box> --services <x.service>` on this Mac: it makes the key when there is none.',
                    })
                  if (configured.length === 0)
                    missing.push({
                      part: 'machines',
                      detail: 'No machine is set up, so there is nothing a request could name.',
                      next: 'Run `notre approved-command prepare --machine <name> --ssh <me@box> --services <x.service>`.',
                    })

                  const statuses: Array<MachineStatus> = []
                  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one question per machine, each answered before the next is asked, so a person reads the machines in the order they set them up.
                  for (const [name, setting] of configured) {
                    if (!checked) {
                      statuses.push({ machine: name, ssh: setting.ssh, helper: null })
                      continue
                    }
                    const asked = yield* runSsh({
                      programs,
                      machine: name,
                      target: setting.ssh,
                      script: `test -x ${remoteHelper} && echo yes || echo no`,
                      timeoutMs: (programs.connectSeconds + 30) * 1_000,
                      what: `Asking ${name} whether its helper is installed`,
                      hint: sshHintOf(setting.ssh),
                    }).pipe(Effect.option)
                    const answered = Option.isSome(asked) && asked.value.exitCode === 0 ? asked.value.stdout.trim() === 'yes' : undefined
                    if (answered === undefined)
                      missing.push({
                        part: 'helper',
                        detail: `${name} did not answer${Option.isSome(asked) ? `: ${asked.value.stderr.trim().slice(-200) || 'no output'}` : ''}.`,
                        next: sshHintOf(setting.ssh),
                      })
                    else if (!answered)
                      missing.push({
                        part: 'helper',
                        detail: `${name} has no helper installed.`,
                        next: `Set it up with \`notre approved-command prepare --machine ${name} --ssh <me@box> --services <x.service>\` and run the command it prints there as root.`,
                      })
                    statuses.push({ machine: name, ssh: setting.ssh, helper: answered ?? null })
                  }

                  return { mac, sources: programs.sources, windowBuilt, keyMade, machines: statuses, missing, checked }
                }),
              ),
            ),
        }),
        contribute(prepareMachine).impl({
          name: 'prepare',
          run: (input): Effect.Effect<PrepareResult, ApprovedCommandFailure | InvokeError, Kernel> =>
            Effect.gen(function* () {
              if (!isSshName(input.ssh))
                return yield* failure(
                  `${JSON.stringify(input.ssh)} is not an ssh name this plugin will dial`,
                  'An ssh name is what `ssh` takes: `me@box`, or a `Host` alias from ~/.ssh/config. It never starts with `-`.',
                )
              const prepared = yield* spawning(
                Effect.scoped(prepareTheMachine({ programs, machine: input.machine, target: input.ssh, services: input.services })),
              )
              yield* saveMachines({ ...(yield* Ref.get(machines)), [input.machine]: { ssh: input.ssh } })

              return prepared
            }),
        }),
        contribute(addMachine).impl({
          name: 'add-machine',
          run: (input): Effect.Effect<AddMachineResult, ApprovedCommandFailure, Kernel> =>
            spawning(
              Effect.gen(function* () {
                if (programs.platform !== 'darwin')
                  return yield* failure(
                    `The window that pins a machine’s key runs on the Mac, and this server is not one (${programs.platform})`,
                    'Run `notre approved-command add-machine --machine <name> --public-key <machine-public-key>` from this installation on the Mac that will approve the requests.',
                  )
                const fs = yield* FileSystem.FileSystem
                if (!(yield* fs.exists(paths.window).pipe(Effect.orElseSucceed(() => false))))
                  return yield* failure(
                    `The approval window is not built yet (${paths.window})`,
                    'Run `notre approved-command prepare --machine <name> --ssh <me@box> --services <x.service>` on this Mac first: it builds the window.',
                  )
                const added = yield* spawning(
                  Effect.scoped(
                    runOnce({
                      program: paths.window,
                      args: ['add-machine', input.machine, input.publicKey],
                      timeoutMs: 60_000,
                      what: `Pinning ${input.machine} in the approval window`,
                      hint: `Check the window’s files in ~/Library/Application Support/NOTREcode approved command, that the key is the \`machine-public-key\` line, then run \`notre approved-command add-machine --machine ${input.machine} --public-key ${input.publicKey}\` again.`,
                    }),
                  ),
                )
                if (added.exitCode !== 0)
                  return yield* failure(
                    `The approval window refused to pin ${input.machine}: ${added.stderr.trim().split('\n').slice(-3).join(' | ') || 'no output'}`,
                    'Give the machine name from the settings and the `machine-public-key` the installer printed, then run `notre approved-command add-machine --machine <name> --public-key <machine-public-key>` again.',
                  )
                const code = /^code: (.+)$/mu.exec(added.stdout)?.[1]
                if (code === undefined)
                  return yield* failure(
                    `add-machine printed no code: ${added.stdout.trim().slice(-300) || 'no output'}`,
                    'Build the window again with `notre approved-command prepare …`, then run `notre approved-command add-machine --machine <name> --public-key <machine-public-key>` again.',
                  )

                return { machine: input.machine, code: code.trim() }
              }),
            ),
        }),
        contribute(removeSetup).impl({
          name: 'remove',
          run: (input): Effect.Effect<RemoveResult, ApprovedCommandFailure | InvokeError, Kernel> =>
            Effect.gen(function* () {
              const paths = pathsOf(programs)
              const all = yield* Ref.get(machines)
              if (input.machine === undefined && input.everything !== true)
                return yield* failure(
                  '`notre approved-command remove` needs a machine to forget (`--machine <name>`), or `--everything` to remove the window and its key',
                  'Name one machine (`notre approved-command status` lists them), or pass `--everything` to take the window away as well.',
                )
              if (input.machine !== undefined && !Object.hasOwn(all, input.machine))
                return yield* failure(
                  `${input.machine} is not a machine this installation knows (it knows ${Object.keys(all).sort().join(', ') || 'none'})`,
                  '`notre approved-command status` lists the machines this installation has.',
                )

              const everything = input.everything === true
              const forgotten = everything ? Object.keys(all).sort() : input.machine === undefined ? [] : [input.machine]
              const removing = [
                ...forgotten.map(name => `the setting for ${name}`),
                ...(everything ? ['the approval window and its key on this Mac', 'this plugin’s folder'] : []),
              ]
              const commands = forgotten.flatMap(name => (Object.hasOwn(all, name) ? [{ machine: name, command: remoteRemoveCommand }] : []))

              const machineName = input.machine
              const previewCommand = everything
                ? 'notre approved-command remove --everything --yes'
                : `notre approved-command remove --machine ${machineName ?? ''} --yes`
              const owner = yield* spawning(keyOwnerOf(paths))
              if (everything && (owner._tag === 'other' || owner._tag === 'unknown'))
                return {
                  removing,
                  removed: false,
                  commands,
                  message: `Nothing was changed. This would remove: ${removing.join('; ')}. ${notOwnerMessage(owner, programs.support)}`,
                }
              if (input.confirm !== true)
                return {
                  removing,
                  removed: false,
                  commands,
                  message:
                    removing.length === 0
                      ? 'Nothing is set up, so there is nothing to remove.'
                      : `Nothing was changed. Run \`${previewCommand}\` to remove: ${removing.join('; ')}.`,
                }

              let extraNote: string | undefined
              if (everything) {
                const off = yield* spawning(Effect.scoped(takeTheWindowOff(programs)))
                if (!off.removed)
                  return {
                    removing,
                    removed: false,
                    commands,
                    message: `Could not remove ${off.problem.path}: ${off.problem.reason}. Run \`notre approved-command remove --everything --yes\` again once that is fixed.`,
                  }
                extraNote = off.note
              } else if (owner._tag === 'other') {
                extraNote = `The machine key pinned in the approval window stays: ${notOwnerMessage(owner, programs.support)}`
              } else if (machineName !== undefined) {
                const forgot = yield* spawning(
                  Effect.gen(function* () {
                    const fs = yield* FileSystem.FileSystem
                    if (!(yield* fs.exists(paths.window).pipe(Effect.orElseSucceed(() => false)))) {
                      const machinesFile = `${programs.support}/machines.json`
                      const pinnedStays = yield* fs.exists(machinesFile).pipe(Effect.orElseSucceed(() => false))

                      return { _tag: 'none' as const, pinnedStays }
                    }
                    const gone = yield* Effect.result(
                      Effect.scoped(
                        runOnce({
                          program: paths.window,
                          args: ['forget-machine', machineName],
                          timeoutMs: 60_000,
                          what: `Forgetting ${machineName} in the approval window`,
                          hint: `Check the window’s files in ~/Library/Application Support/NOTREcode approved command, then run \`notre approved-command remove --machine ${machineName} --yes\` again.`,
                        }),
                      ),
                    )
                    if (gone._tag === 'Failure') return { _tag: 'failed' as const, reason: gone.failure.message }
                    if (gone.success.exitCode !== 0)
                      return {
                        _tag: 'failed' as const,
                        reason: gone.success.stderr.trim().split('\n').slice(-3).join(' | ') || 'no output',
                      }

                    return { _tag: 'ok' as const }
                  }),
                )
                if (forgot._tag === 'failed')
                  return {
                    removing,
                    removed: false,
                    commands,
                    message: `Could not remove ${machineName} from the approval window (${programs.support}): ${forgot.reason}. Run \`notre approved-command remove --machine ${machineName} --yes\` again once that is fixed.`,
                  }
                if (forgot._tag === 'none' && forgot.pinnedStays)
                  return {
                    removing,
                    removed: false,
                    commands,
                    message: `${machineName} is still in the settings and its pinned key stays in ${programs.support}/machines.json, because the approval window program is missing (${paths.window}). Nothing was changed. Build the window again with \`notre approved-command prepare …\` and run \`notre approved-command remove --machine ${machineName} --yes\` again, or run \`notre approved-command remove --everything --yes\`.`,
                  }
              }
              yield* saveMachines(Record.filter(all, (_setting, name) => !forgotten.includes(name)))

              return {
                removing,
                removed: true,
                commands,
                message:
                  (commands.length === 0
                    ? `Removed: ${removing.join('; ')}. No machine was named, so no helper is left to remove.`
                    : `Removed: ${removing.join('; ')}. The helper on each machine stays until you run its command there as root.`) +
                  (extraNote === undefined ? '' : ` ${extraNote}`),
              }
            }),
        }),
      ]
    }),
  })
