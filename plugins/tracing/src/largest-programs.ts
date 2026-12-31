import type { KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import type { ProgramsRead } from './stops.ts'
import { StopPrograms } from './stops-contracts.ts'

/** The Host plugin's kept reading of the machine's programs, asked by id so tracing loads without that plugin. */
const operation = 'machine.programs'
const decode = Schema.decodeUnknownOption(Schema.Struct({ from: Schema.Int, to: Schema.Int, programs: StopPrograms.fields.top, restPercent: Schema.Number }))

/** `null` without the Host plugin, and before it has read the machine twice. */
const read = (handle: Pick<KernelHandleShape, 'current'>): Effect.Effect<ProgramsRead | null> =>
  handle.current.pipe(
    Effect.flatMap(kernel => kernel.invokeEncoded(operation, {})),
    Effect.option,
    Effect.map(answer => Option.getOrNull(Option.flatMap(answer, decode))),
  )

export const LargestPrograms = { operation, read }
