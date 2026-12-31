import { type CliFailure, defineCliCommand, failure, Output, render, Server } from '@notrecode/cli-plugin'
import { renderOutput, TableLayout } from '@notrecode/runtime-contracts/render'
import { Effect, Schema, Terminal } from 'effect'
import { type ComputeSpec, computeGet, computeList, computeProviders, computeProvision, computeRelease, type MachineState } from '../contracts.ts'
import { computeRender } from '../exposures.ts'

/**
 * What a read says when nothing on this installation hosts a coordinator: the subject an empty result would print, and
 * one command to change that. The adapter switches it does not name are in `notre help compute`, so the hint stays inside
 * the 80 cells a terminal has.
 */
const disabled = () => failure('no compute on this installation', '`notre config set fleet.enabled true` — then `notre serve` machines the coordinator.')

/**
 * A disabled plugin explains how to enable it instead of answering "unknown operation": compute rides on the fleet
 * coordinator the running server hosts, so the server that has it off decides. A missing address or token raises its own
 * failure first, and that one names `notre serve` too. A `--server` name nothing is paired under is the exception: that
 * failure names the flag to fix, and relabelling it as a plugin switch is a dead end.
 */
const onCompute = <A>(call: Effect.Effect<A, CliFailure>): Effect.Effect<A, CliFailure> =>
  call.pipe(
    Effect.catchIf(
      error => error.code === 'not_found' && !error.message.startsWith('no server is named '),
      () => disabled(),
    ),
  )

/** The terminal's cells, or the 80 a pipe and a CI log are readable at: a table is laid out where it is printed. */
const terminalWidth = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  const columns = yield* terminal.columns

  return columns > 0 ? columns : 80
})

/**
 * Prints an output with the operation's exposure rendering, the same text the TUI and the web palette show. A table is
 * laid out here, at this terminal's width: `renderOutput` gives the cells, the width decides how much of a prose cell
 * fits, and an id or a command is never the cell that paid for the room.
 */
const printed = Effect.fn('compute printed')(function* <O, I>(operation: string, output: O, input: I) {
  const out = yield* Output
  const spec = computeRender(operation)
  const rendered = spec === undefined ? undefined : renderOutput({ spec, output, input })
  if (rendered === undefined) return yield* render(output, out.line(JSON.stringify(output, null, 2)))
  const lines = rendered.table === undefined ? rendered.lines : TableLayout.lines({ table: rendered.table, after: rendered.after, width: yield* terminalWidth })
  yield* render(
    output,
    Effect.forEach(lines, line => (line.status ? out.status(line.text) : out.line(line.text)), { discard: true }),
  )
})

const providers = Effect.fn('compute providers')(function* () {
  const server = yield* Server
  return yield* printed(computeProviders.id, yield* onCompute(server.invoke(computeProviders, {})), {})
})

const provision = Effect.fn('compute provision')(function* (options: {
  readonly provider: string
  readonly machineId: string | undefined
  readonly spec: ComputeSpec
}) {
  const server = yield* Server
  const asked = { provider: options.provider, spec: options.spec }
  const input = options.machineId === undefined ? asked : { ...asked, machineId: options.machineId }
  return yield* printed(computeProvision.id, yield* onCompute(server.invoke(computeProvision, input)), input)
})

const list = Effect.fn('compute list')(function* (options: { readonly states: ReadonlyArray<MachineState> | undefined }) {
  const server = yield* Server
  const input = options.states === undefined ? {} : { states: options.states }
  return yield* printed(computeList.id, yield* onCompute(server.invoke(computeList, input)), input)
})

const show = Effect.fn('compute show')(function* (options: { readonly machineId: string }) {
  const server = yield* Server
  const input = { machineId: options.machineId }
  return yield* printed(computeGet.id, yield* onCompute(server.invoke(computeGet, input)), input)
})

const release = (options: { readonly machineId: string; readonly confirm: boolean }) =>
  options.confirm
    ? Effect.gen(function* () {
        const server = yield* Server
        const input = { machineId: options.machineId, confirm: true } as const
        return yield* printed(computeRelease.id, yield* onCompute(server.invoke(computeRelease, input)), input)
      })
    : Effect.fail(
        failure(
          `releasing ${options.machineId} destroys the machine and its worker folder`,
          `Run \`notre compute release ${options.machineId} --confirm\`; its record and cost stay in \`notre compute list\`.`,
        ),
      )

const toggle = (description: string) => Schema.optionalKey(Schema.Boolean.annotate({ description }))
const machineId = Schema.String.annotate({ description: 'Machine id (`notre compute list`).' })

/** Comma lists are what the flag has always taken: `--labels gpu,region=eu` is two entries. */
const commaList = (text: string) =>
  text
    .split(',')
    .map(each => each.trim())
    .filter(each => each !== '')

/** A spec the flags fill in one field at a time: the contract's shape, with its optional keys writable. */
type WritableSpec = { -readonly [Key in keyof ComputeSpec]: ComputeSpec[Key] }

/** Each flag adds its spec field only when it was given: an omitted value is not the same as a default one. */
const specOf = (flags: {
  readonly cpu?: number | undefined
  readonly memoryMb?: number | undefined
  readonly image?: string | undefined
  readonly region?: string | undefined
  readonly idleTtlMs?: number | undefined
  readonly labels?: string | undefined
}): ComputeSpec => {
  const spec: WritableSpec = {}
  if (flags.cpu !== undefined) spec.cpu = flags.cpu
  if (flags.memoryMb !== undefined) spec.memoryMb = flags.memoryMb
  if (flags.image !== undefined) spec.image = flags.image
  if (flags.region !== undefined) spec.region = flags.region
  if (flags.idleTtlMs !== undefined) spec.idleTtlMs = flags.idleTtlMs
  if (flags.labels !== undefined) spec.labels = commaList(flags.labels)
  return spec
}

export const computeProvidersCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({}),
  run: providers,
})

export const computeProvisionCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    provider: Schema.String.annotate({ description: 'A provider from `notre compute providers` (local, ssh, docker, …).' }),
    id: Schema.optionalKey(Schema.String.annotate({ description: 'Machine id and idempotency key (default: generated).' })),
    cpu: Schema.optionalKey(Schema.Int.annotate({ description: 'vCPUs (the local adapter: worker slots).' })),
    memoryMb: Schema.optionalKey(Schema.Int.annotate({ description: 'Memory in MiB.' })),
    image: Schema.optionalKey(Schema.String.annotate({ description: 'Image or template the machine boots.' })),
    region: Schema.optionalKey(Schema.String.annotate({ description: 'Region or machine group.' })),
    idleTtlMs: Schema.optionalKey(Schema.Int.annotate({ description: 'Released after this long without work.' })),
    labels: Schema.optionalKey(Schema.String.annotate({ description: 'Comma-separated worker labels (`gpu,region=eu`).' })),
  }),
  run: ({ flags }) =>
    provision({
      provider: flags.provider,
      machineId: flags.id,
      spec: specOf(flags),
    }),
})

export const computeListCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    state: Schema.optionalKey(
      Schema.Literals(['requested', 'booting', 'enrolling', 'ready', 'unhealthy', 'draining', 'released', 'failed']).annotate({
        description: 'Only machines in this state.',
      }),
    ),
  }),
  run: ({ flags }) => list({ states: flags.state === undefined ? undefined : [flags.state] }),
})

export const computeShowCommand = defineCliCommand({
  args: Schema.Struct({ id: machineId }),
  flags: Schema.Struct({}),
  run: ({ args }) => show({ machineId: args.id }),
})

export const computeReleaseCommand = defineCliCommand({
  args: Schema.Struct({ id: machineId }),
  flags: Schema.Struct({
    confirm: toggle('Required: the machine and its worker folder are destroyed.'),
  }),
  run: ({ args, flags }) => release({ machineId: args.id, confirm: flags.confirm === true }),
})
