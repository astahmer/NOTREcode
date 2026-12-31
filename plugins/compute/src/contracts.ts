import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'

const Positive = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

/** How to reach one host over ssh. Adapters that drive a host (compute-ssh, compute-microvm) spread these fields. */
export const SshTarget = Schema.Struct({
  /** Stable name machines refer to (`compute.get` shows it in the handle). */
  name: Schema.NonEmptyString,
  /** What ssh dials: `user@host` or a `Host` alias from ~/.ssh/config. */
  target: Schema.NonEmptyString,
  port: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }))),
  /** Absolute path of the private key; omitted uses the ssh agent and ~/.ssh/config. */
  identityFile: Schema.optionalKey(Schema.String),
})
export type SshTarget = typeof SshTarget.Type

/** What a caller asks a provider for. Each adapter says which fields it honours (`compute.providers` → `supports`). */
export const ComputeSpec = Schema.Struct({
  cpu: Schema.optionalKey(Positive.annotate({ description: 'vCPUs. The local adapter uses it as the worker slot count.' })),
  memoryMb: Schema.optionalKey(Positive.annotate({ description: 'Memory in MiB.' })),
  image: Schema.optionalKey(Schema.String.annotate({ description: 'Image or template the machine boots (docker image, VM template).' })),
  region: Schema.optionalKey(Schema.String.annotate({ description: 'Region or machine group; the ssh adapter picks a machine by it.' })),
  idleTtlMs: Schema.optionalKey(
    Positive.annotate({ description: 'Released after this long without work. Default: the plugin option idleTtlMs (15 minutes).' }),
  ),
  labels: Schema.optionalKey(
    Schema.Array(Schema.String).annotate({ description: 'Labels the worker advertises (`gpu`, `region=eu`); fleet.run --labels places on it.' }),
  ),
})
export type ComputeSpec = typeof ComputeSpec.Type

/** When `fleet.run` finds no worker with the labels it needs, provision one (off by default: it spends money). */
export const OnDemandPolicy = Schema.Struct({
  enabled: Schema.Boolean,
  /** The provider on-demand machines come from (`local`, `ssh`, `microvm`, …). */
  provider: Schema.String,
  /** Base spec; the labels `fleet.run` asked for are added to it. */
  spec: Schema.optionalKey(ComputeSpec),
})
export type OnDemandPolicy = typeof OnDemandPolicy.Type

const machineStates = ['requested', 'booting', 'enrolling', 'ready', 'unhealthy', 'draining', 'released', 'failed'] as const
export const MachineState = Schema.Literals(machineStates)
export type MachineState = typeof MachineState.Type

/** How strongly a machine is isolated from its host, as the adapter chose it at create time. */
export const Isolation = Schema.Struct({
  /** `microvm` (own kernel), `gvisor` (user-space kernel), `container` (shared kernel), `process` or `directory` (none). */
  kind: Schema.Literals(['microvm', 'gvisor', 'container', 'process', 'directory']),
  /** The mechanism: `firecracker`, `firecracker+jailer`, `docker+runsc`, `docker`. */
  via: Schema.String,
  /** Set when a weaker isolation than asked for was chosen: why, and what to install to get the stronger one. */
  warning: Schema.NullOr(Schema.String),
})
export type Isolation = typeof Isolation.Type

/** One provisioned machine and the worker it runs. */
export const Machine = Schema.Struct({
  id: Schema.String,
  provider: Schema.String,
  spec: ComputeSpec,
  state: MachineState,
  /** The fleet worker id once it joined (the machine id). */
  workerId: Schema.NullOr(Schema.String),
  /** The durable provisioning run (`runs.timeline <runId>`). */
  runId: Schema.NullOr(Schema.String),
  /** Why it failed or was released. */
  reason: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  readyAt: Schema.NullOr(Schema.Number),
  releasedAt: Schema.NullOr(Schema.Number),
  /** Last time work ran on it; the idle TTL counts from here. */
  lastUsedAt: Schema.NullOr(Schema.Number),
  idleTtlMs: Schema.Number,
  costMicrosPerHour: Schema.Number,
  /** Accrued cost in micro-dollars: up to now while it runs, final once released (and recorded with usage.record). */
  costMicros: Schema.Number,
  /** What isolates it, when its adapter reports it (compute-microvm does). */
  isolation: Schema.optionalKey(Isolation),
  /** The machine it was forked from (`compute.fork`). */
  forkedFrom: Schema.optionalKey(Schema.String),
})
export type Machine = typeof Machine.Type

export const ProviderInfo = Schema.Struct({
  provider: Schema.String,
  description: Schema.String,
  /** False when the adapter is loaded but cannot provision yet; `hint` says what to set. */
  configured: Schema.Boolean,
  hint: Schema.NullOr(Schema.String),
  costMicrosPerHour: Schema.Number,
  /** Spec fields this provider honours; the others are ignored. */
  supports: Schema.Array(Schema.String),
  /** Optional abilities beyond create/start/destroy: `fork` copies a running machine (`compute.fork`), `probe` answers the health check. */
  capabilities: Schema.optionalKey(Schema.Array(Schema.Literals(['fork', 'fork-batch', 'probe']))),
})
export type ProviderInfo = typeof ProviderInfo.Type

export class ComputeProviderUnknown extends Schema.TaggedError<ComputeProviderUnknown>()('ComputeProviderUnknown', {
  provider: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(
      Effect.succeed('Pick a provider from `notre compute providers`, or enable its adapter plugin (compute-local, compute-ssh, compute-microvm).'),
    ),
  ),
}) {}

export class ComputeNotConfigured extends Schema.TaggedError<ComputeNotConfigured>()('ComputeNotConfigured', {
  provider: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class MachineNotFound extends Schema.TaggedError<MachineNotFound>()('MachineNotFound', {
  machineId: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('List machines with `notre compute list` and pass an existing id.'))),
}) {}

export class ComputeFailure extends Schema.TaggedError<ComputeFailure>()('ComputeFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const ComputeError = Schema.Union([ComputeProviderUnknown, ComputeNotConfigured, MachineNotFound, ComputeFailure])
type ComputeError = typeof ComputeError.Type

export const computeProviders = defineOperation({
  id: 'compute.providers',
  kind: 'query',
  description:
    'Compute providers the loaded adapter plugins offer (local, ssh, microvm, …): whether each is configured, what it costs per hour and which spec fields it honours.',
  input: Schema.Struct({}),
  output: Schema.Array(ProviderInfo),
})

export const computeProvision = defineOperation({
  id: 'compute.provision',
  kind: 'mutation',
  asksAs: 'starts a machine',
  exposure: ['admin'],
  description:
    'Provisions a machine with a provider, starts a fleet worker on it with a one-time enrollment token and waits until it joined. Durable: a crash mid-provision resumes or cleans up. The machine is released after its idle TTL. Spends money or machine time: runs only when the person asked.',
  input: Schema.Struct({
    provider: Schema.String.annotate({ description: 'A provider from compute.providers.' }),
    spec: Schema.optionalKey(ComputeSpec),
    machineId: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)).annotate({
        description: 'Idempotency key and worker id: provisioning the same id again returns that machine. Default: generated.',
      }),
    ),
  }),
  output: Machine,
  error: ComputeError,
})

export const computeList = defineOperation({
  id: 'compute.list',
  kind: 'query',
  description: 'Provisioned machines, newest first: provider, state, worker, labels, accrued cost. Released and failed ones are kept for the record.',
  input: Schema.Struct({
    states: Schema.optionalKey(Schema.Array(MachineState).annotate({ description: 'Only machines in these states.' })),
    provider: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Array(Machine),
  error: ComputeFailure,
})

export const computeGet = defineOperation({
  id: 'compute.get',
  kind: 'query',
  description: 'One machine: state, worker, provisioning run, reason, accrued cost.',
  input: Schema.Struct({ machineId: Schema.String }),
  output: Machine,
  error: Schema.Union([MachineNotFound, ComputeFailure]),
})

export const computeRelease = defineOperation({
  id: 'compute.release',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Drains the machine (its worker finishes what it holds), destroys it and records its cost. A machine still provisioning is stopped and cleaned up. Destructive: needs confirm true; runs only when the person asked.',
  input: Schema.Struct({
    machineId: Schema.String,
    confirm: Schema.Literal(true).annotate({ description: 'Required: the machine and its worker folder are destroyed.' }),
    reason: Schema.optionalKey(Schema.String.annotate({ description: 'Why, kept on the machine (compute.get). Default: released on request.' })),
  }),
  output: Machine,
  error: ComputeError,
})

/**
 * What an adapter's `create` answers: an opaque handle its `start` and `destroy` get back (a directory, a container
 * name, a host), and optionally the isolation it chose.
 */
export const Created = Schema.Struct({ handle: Schema.String, isolation: Schema.optionalKey(Isolation) })
export type Created = typeof Created.Type

/** Adapter seam: create the machine. One impl per provider, matched on `provider`. */
export const computeAdapterCreate = defineOperation({
  id: 'compute.adapter.create',
  kind: 'mutation',
  description:
    'Adapter seam: creates the machine for compute.provision. Idempotent on machineId. Called only by compute.provision; runs only when the person asked.',
  input: Schema.Struct({ provider: Schema.String, machineId: Schema.String, spec: ComputeSpec }),
  output: Created,
  error: Schema.Union([ComputeNotConfigured, ComputeFailure]),
  matchKey: input => input.provider,
})

/**
 * Adapter seam: start (or restart) the fleet worker on the machine. `token` is a one-time enrollment token bound to the
 * machine id: an adapter hands it to the worker through its environment or stdin, never through argv or a log.
 */
export const computeAdapterStart = defineOperation({
  id: 'compute.adapter.start',
  kind: 'mutation',
  description:
    'Adapter seam: starts the fleet worker on a created machine with a one-time enrollment token. Called only by compute.provision; runs only when the person asked.',
  input: Schema.Struct({
    provider: Schema.String,
    machineId: Schema.String,
    handle: Schema.String,
    spec: ComputeSpec,
    coordinatorUrl: Schema.String,
    token: Schema.Redacted(Schema.String),
  }),
  output: Schema.Struct({}),
  error: Schema.Union([ComputeNotConfigured, ComputeFailure]),
  matchKey: input => input.provider,
})

/**
 * Adapter seam (optional capability `fork`): create a machine as a copy of a running one (copy-on-write memory and
 * disk where the engine has it), stopping the worker the copy inherited. `compute.adapter.start` then enrolls it.
 */
export const computeAdapterFork = defineOperation({
  id: 'compute.adapter.fork',
  kind: 'mutation',
  description:
    'Adapter seam: creates a machine as a copy of a running one for compute.fork. Idempotent on machineId. Called only by compute.fork; runs only when the person asked.',
  input: Schema.Struct({
    provider: Schema.String,
    machineId: Schema.String,
    from: Schema.Struct({ machineId: Schema.String, handle: Schema.String }),
    spec: ComputeSpec,
  }),
  output: Created,
  error: Schema.Union([ComputeNotConfigured, ComputeFailure]),
  matchKey: input => input.provider,
})

/**
 * Adapter seam (optional capability `fork-batch`): makes all copies of one `compute.fork` in a single engine call
 * (smolvm `branch --count`, `msb fork --names`), before their durable runs start. Each copy's `compute.adapter.fork`
 * then finds its machine already there. Best effort: a failure here only means each copy is forked on its own.
 */
export const computeAdapterForkBatch = defineOperation({
  id: 'compute.adapter.forkBatch',
  kind: 'mutation',
  description: 'Adapter seam: creates every copy of one compute.fork in a single engine call. Called only by compute.fork; runs only when the person asked.',
  input: Schema.Struct({
    provider: Schema.String,
    from: Schema.Struct({ machineId: Schema.String, handle: Schema.String }),
    machineIds: Schema.Array(Schema.String),
    spec: ComputeSpec,
  }),
  output: Schema.Struct({}),
  error: Schema.Union([ComputeNotConfigured, ComputeFailure]),
  matchKey: input => input.provider,
})

export const computeFork = defineOperation({
  id: 'compute.fork',
  kind: 'mutation',
  asksAs: 'starts copies of a machine',
  exposure: ['admin'],
  description:
    'Forks a ready machine into count copies (its prepared state: installed tools, caches, checkouts), each a new machine with its own fleet worker, enrolled like compute.provision and released like any machine. Only providers with the fork capability (compute.providers). Spends money or machine time: runs only when the person asked.',
  input: Schema.Struct({
    machineId: Schema.String.annotate({ description: 'The ready machine to copy.' }),
    count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })).annotate({ description: 'How many copies. Default 1.' })),
  }),
  output: Schema.Array(Machine),
  error: ComputeError,
})

/** Adapter seam: destroy the machine. Idempotent: destroying a machine that is already gone succeeds. */
export const computeAdapterDestroy = defineOperation({
  id: 'compute.adapter.destroy',
  kind: 'mutation',
  description:
    'Adapter seam: destroys a machine (stops its worker, removes its files). Idempotent. Called only by compute.release (confirm: true) or a failed provision; runs only when the person asked.',
  input: Schema.Struct({ provider: Schema.String, machineId: Schema.String, handle: Schema.NullOr(Schema.String) }),
  output: Schema.Struct({}),
  error: Schema.Union([ComputeNotConfigured, ComputeFailure]),
  matchKey: input => input.provider,
})

/** Adapter seam (optional capability `probe`): answers whether the running machine still responds, for compute's health probe. */
export const computeAdapterProbe = defineOperation({
  id: 'compute.adapter.probe',
  kind: 'query',
  description:
    'Adapter seam: answers whether a provisioned machine still responds (a ping or exec on it). Called only by the compute health probe; a provider without this capability is never marked unhealthy.',
  input: Schema.Struct({ provider: Schema.String, machineId: Schema.String, handle: Schema.String }),
  output: Schema.Struct({}),
  error: Schema.Union([ComputeNotConfigured, ComputeFailure]),
  matchKey: input => input.provider,
})

export const operations = [
  computeProviders,
  computeProvision,
  computeList,
  computeGet,
  computeRelease,
  computeFork,
  computeAdapterCreate,
  computeAdapterStart,
  computeAdapterDestroy,
  computeAdapterProbe,
  computeAdapterFork,
  computeAdapterForkBatch,
] as const

/**
 * What a runtime serves to clients, and what `notre ops list` shows for this plugin: the adapter seams stay in-process, so
 * `operations` (the plugin's own registration list) is not the CLI's list.
 */
export const clientOperations = [computeProviders, computeProvision, computeList, computeGet, computeRelease, computeFork] as const
