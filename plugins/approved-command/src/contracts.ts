import { ConfirmOptIn, defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { MachineName, SshName } from './settings.ts'

/**
 * Asking one listed service on a named machine to restart, and the fingerprint the person gives before it runs. The
 * plugin only carries messages between this server, the helper on the machine and the approval window on the Mac: it
 * never decides, never signs, never holds a key and never runs `sudo` itself.
 */

/** A request this plugin could not carry to the end. Nothing about the service is claimed by one of these. */
export class ApprovedCommandFailure extends Schema.TaggedError<ApprovedCommandFailure>()('ApprovedCommandFailure', {
  message: Schema.String,
  /** What to change or run next, in the person's words. */
  hint: Schema.String,
}) {}

const Unit = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9@._-]{0,120}\.service$/u)).annotate({
  description: 'A systemd service on that machine (`nginx.service`), one of the names its helper was installed with.',
})

const Reason = Schema.String.check(Schema.isMaxLength(300)).annotate({
  description:
    'Why the task needs the restart, in a sentence, at most 300 characters. The person reads it before the fingerprint; it is never part of what is signed.',
})

/**
 * `ran`: the service was asked to restart and the command ended. `refused`: nothing ran — the person, the helper or a
 * dropped connection said no. `unknown`: the command may have run (the connection went after the signature reached the
 * helper), so look at the service before asking again.
 */
const RestartOutcome = Schema.Literals(['ran', 'refused', 'unknown'])
type RestartOutcome = typeof RestartOutcome.Type

export const RestartResult = Schema.Struct({
  outcome: RestartOutcome,
  /** The command's own exit code; null when it did not run or its end was never seen. */
  exitCode: Schema.NullOr(Schema.Int),
  /** What the command printed, the last 64 KiB of it. */
  output: Schema.String,
  /** The helper's short word when it refused (`declined`, `expired`, `service-changed`); null otherwise. */
  code: Schema.NullOr(Schema.String),
  /** What happened, in a sentence a person can act on. */
  message: Schema.String,
})
export type RestartResult = typeof RestartResult.Type

export const restartRequest = defineOperation({
  id: 'approvedCommand.restart',
  kind: 'mutation',
  // A refused or dropped request never runs again on its own: a repeat is a new ask, with a new fingerprint.
  description:
    "Asks one listed service on a named machine to restart, and it runs once after the person confirms it by fingerprint on the Mac. Use it only when the task itself needs that restart: another person's machine changes for everyone. Write why in `reason`; the person reads it before the fingerprint, next to the machine and the exact command. If the answer says `unknown`, look at the service before asking again. Runs only when the person asked.",
  input: Schema.Struct({
    machine: MachineName.annotate({ description: 'The machine name from the settings (`notre approved-command status` lists them).' }),
    service: Unit,
    reason: Reason,
  }),
  output: RestartResult,
  error: ApprovedCommandFailure,
})

/** A request waiting for a fingerprint right now, read back from the bytes the helper signed. */
export const WaitingRequest = Schema.Struct({
  id: Schema.String,
  machine: Schema.String,
  /** The command's arguments, exactly as the request bytes carry them (`systemctl`, `--no-ask-password`, …, the unit). */
  arguments: Schema.Array(Schema.String),
  /** The words that came with the request, marked as the agent's own, never the person's. */
  reason: Schema.Struct({ text: Schema.String, writtenBy: Schema.Literal('agent') }),
  /** Who made the call: the agent, the person it acted for, or a device. */
  askedBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  /** When the helper stops accepting an answer, in milliseconds since the epoch. */
  expiresAt: Schema.Int,
})
export type WaitingRequest = typeof WaitingRequest.Type

export const pendingRequests = defineOperation({
  id: 'approvedCommand.pending',
  kind: 'query',
  description:
    "The requests waiting for a fingerprint on this machine right now: the machine, the command's arguments as the helper wrote them into the signed bytes, the reason the agent gave, who asked and when the request runs out. A phone may read this and refuse; only the Mac can approve.",
  input: Schema.Struct({}),
  output: Schema.Array(WaitingRequest),
  error: ApprovedCommandFailure,
})

export const RefuseResult = Schema.Struct({
  id: Schema.String,
  machine: Schema.String,
  message: Schema.String,
})
export type RefuseResult = typeof RefuseResult.Type

export const refuseRequest = defineOperation({
  id: 'approvedCommand.refuse',
  kind: 'mutation',
  personOnly: {
    step: 'refuse it yourself: `notre approved-command refuse --id <id>`, or from your phone',
    undo: 'prepare the command again',
  },
  description:
    "Refuses one request that is waiting for a fingerprint, from any device. Nothing runs, and the helper answers `declined`. There is no operation that approves: only the person's fingerprint on the Mac can. Runs only when the person asked.",
  input: Schema.Struct({ id: Schema.NonEmptyString.annotate({ description: 'The `id` that `notre approved-command pending` listed.' }) }),
  output: RefuseResult,
  error: ApprovedCommandFailure,
})

/** One part of the setup that is not ready, with the one step that makes it ready. */
export const MissingPart = Schema.Struct({
  part: Schema.Literals(['mac', 'sources', 'window', 'key', 'machines', 'helper']),
  detail: Schema.String,
  /** The command or step that fixes it, in the person's words. */
  next: Schema.String,
})
export type MissingPart = typeof MissingPart.Type

export const MachineStatus = Schema.Struct({
  machine: Schema.String,
  ssh: Schema.String,
  /** Whether the helper answers on that machine: null when nothing was asked (`check: false`), never false for unknown. */
  helper: Schema.NullOr(Schema.Boolean),
})
export type MachineStatus = typeof MachineStatus.Type

export const StatusReport = Schema.Struct({
  /** This server is the Mac whose fingerprint approves a request. */
  mac: Schema.Boolean,
  /** The folder the setup builds from (`mac/`, `native/`, `install/`), as the running build resolved it. */
  sources: Schema.String,
  /** The approval window is built from `mac/` here. */
  windowBuilt: Schema.Boolean,
  /** The approver key exists, so a fingerprint can sign. */
  keyMade: Schema.Boolean,
  machines: Schema.Array(MachineStatus),
  /** Every part that is not ready, in the order a person sets them up; empty when all are. */
  missing: Schema.Array(MissingPart),
  /** Whether the machines were asked about; false means `helper` is null, not missing. */
  checked: Schema.Boolean,
})
export type StatusReport = typeof StatusReport.Type

export const statusOf = defineOperation({
  id: 'approvedCommand.status',
  kind: 'query',
  description:
    'Whether this is the Mac that approves requests, whether its window and key are built, and which machines are set: with the one step that is missing for each. Reads this server only, unless `check` is true, which also asks every machine whether its helper is installed.',
  input: Schema.Struct({
    check: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also ask each machine whether its helper is installed. Default false: nothing is connected to.',
    }),
  }),
  output: StatusReport,
  error: ApprovedCommandFailure,
})

export const PrepareResult = Schema.Struct({
  machine: Schema.String,
  ssh: Schema.String,
  /** The folder on the machine the files were copied into. */
  folder: Schema.String,
  /** The one command the person runs there as root, ready to copy: it checks every file's sum, then installs. */
  install: Schema.String,
  /** The approver fingerprint to compare with the `approver-key` line the installer prints. */
  approverCode: Schema.String,
  /** What is left to do after the install printed its codes. */
  next: Schema.Array(Schema.String),
})
export type PrepareResult = typeof PrepareResult.Type

export const prepareMachine = defineOperation({
  id: 'approvedCommand.prepare',
  kind: 'mutation',
  changesFiles: 'machine',
  personOnly: {
    step: 'set the machine up yourself: `notre approved-command prepare --machine <name> --ssh <user@host> --services <unit>` copies the helper into your home there and prints the one command you run as root',
    undo: '`notre approved-command refuse <id>`',
  },
  description:
    "Sets one machine up from this Mac: builds the approval window when its sources changed, makes the approver key when there is none, builds the Linux helper for that machine's processor, copies the helper, the two systemd units, the public key and the installer into a new private folder in your home there, and saves the machine. Nothing that needs administrator rights is touched: it returns the one command you run as root there. Runs only when the person asked to set a machine up.",
  input: Schema.Struct({
    machine: MachineName.annotate({ description: 'The name this machine gets in the settings and in the window.' }),
    ssh: SshName,
    services: Schema.Array(Unit).check(Schema.isMinLength(1)).annotate({
      description: "The services this machine's helper may ever restart, at least one. The helper refuses anything else.",
    }),
  }),
  output: PrepareResult,
  error: ApprovedCommandFailure,
})

export const AddMachineResult = Schema.Struct({
  machine: Schema.String,
  /** The helper key's fingerprint, to compare with the `machine-key` line the installer printed. */
  code: Schema.String,
})
export type AddMachineResult = typeof AddMachineResult.Type

export const addMachine = defineOperation({
  id: 'approvedCommand.addMachine',
  kind: 'mutation',
  personOnly: {
    step: 'pin it yourself: `notre approved-command add-machine --machine <name> --public-key <line>` fixes the key that machine signs with',
    undo: '`notre approved-command remove <name>`',
  },
  description:
    "Pins one machine's helper key in the approval window, so a request that claims to come from it is checked against that key, and returns the key's fingerprint to compare with the one the installer printed. Runs only when the person asked.",
  input: Schema.Struct({
    machine: MachineName,
    publicKey: Schema.NonEmptyString.annotate({ description: "The `machine-public-key` the installer printed: base64 of the helper's 32-byte Ed25519 key." }),
  }),
  output: AddMachineResult,
  error: ApprovedCommandFailure,
})

export const RemoveResult = Schema.Struct({
  /** What the call takes away; with `confirm` it took it, without it changed nothing. */
  removing: Schema.Array(Schema.String),
  removed: Schema.Boolean,
  /** What to run on each machine, as root, to remove the helper there. */
  commands: Schema.Array(Schema.Struct({ machine: Schema.String, command: Schema.String })),
  message: Schema.String,
})
export type RemoveResult = typeof RemoveResult.Type

export const removeSetup = defineOperation({
  id: 'approvedCommand.remove',
  kind: 'mutation',
  personOnly: {
    optIn: 'confirm',
    step: 'run it yourself: `notre approved-command remove --machine <name> --yes` takes the machine out and answers the one command that removes the helper there',
    undo: '`notre approved-command add-machine <name> --public-key <line>`',
  },
  description:
    'Takes a machine out of the settings (or, with `--everything`, also removes the approval window, its key and its folder here) and answers the one command that removes the helper on that machine. Only the installation that made the key removes it; any other one names that installation and changes nothing. Without `--yes` it only lists what it would remove and changes nothing. Runs only when the person asked.',
  input: Schema.Struct({
    /** One machine to forget. Leave it out with `everything` to remove the window itself. */
    machine: Schema.optionalKey(MachineName),
    everything: Schema.optionalKey(PlainOptIn).annotate({
      description: 'Also remove the approval window, its key and its folder on this Mac, when this installation made the key.',
    }),
    confirm: Schema.optionalKey(ConfirmOptIn),
  }),
  output: RemoveResult,
  error: ApprovedCommandFailure,
})
