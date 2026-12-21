import { Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * Which installation a pinned fleet port belongs to on this machine. Workers dial `ws://host:port` and nothing else, so
 * whichever coordinator holds the port receives their rejoins. On 2026-12-20 a scratch load-test serve, running on a copy
 * of the owner's config, took port 7350 while the owner's serve handed over. It refused every worker's rejoin token as
 * unknown and kept the port after the owner's serve came back.
 *
 * The first installation (its state directory) that binds a pinned port records the claim in `<directory>/fleet-port-<port>.json`.
 * A coordinator from another state directory leaves the port alone while the claiming directory still exists. A claim
 * whose directory is gone is stale, and the next coordinator takes it over.
 */

const ClaimRecord = Schema.Struct({ version: Schema.Literal(1), owner: Schema.String })
const ClaimRecordJson = Schema.fromJsonString(ClaimRecord)
const decodeClaim = Schema.decodeUnknownOption(ClaimRecordJson)
const encodeClaim = Schema.encodeSync(ClaimRecordJson)

export interface PortClaimInput {
  /** Where claims live: one directory shared by every installation of this user on this machine. */
  readonly directory: string
  readonly port: number
  /** The claiming installation's state directory. */
  readonly owner: string
}

/** Who holds the port: this installation, or another one whose state directory still exists. */
export type PortClaimAnswer = { readonly _tag: 'Ours' } | { readonly _tag: 'Theirs'; readonly owner: string; readonly file: string }

const portClaimFile = (input: { readonly path: Path.Path; readonly directory: string; readonly port: number }) =>
  input.path.join(input.directory, `fleet-port-${input.port}.json`)

/**
 * Claims the port for `owner` unless another live installation holds it. Best effort: if the claim cannot be read or written,
 * the answer is `Ours`, so a read-only directory cannot keep the owner's coordinator off its own port.
 */
export const claimPort = Effect.fn('fleet port claim')(function* (input: PortClaimInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = portClaimFile({ path, directory: input.directory, port: input.port })
  const held = Option.flatMap(yield* fs.readFileString(file).pipe(Effect.option), decodeClaim)
  if (Option.isSome(held) && held.value.owner !== input.owner && (yield* fs.exists(held.value.owner).pipe(Effect.orElseSucceed(() => false))))
    return { _tag: 'Theirs', owner: held.value.owner, file } satisfies PortClaimAnswer
  if (Option.isNone(held) || held.value.owner !== input.owner) {
    const temporary = `${file}.${process.pid}.tmp`
    yield* fs.makeDirectory(input.directory, { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(temporary, encodeClaim({ version: 1, owner: input.owner }), { mode: 0o600 })),
      Effect.andThen(fs.rename(temporary, file)),
      Effect.catch(error => Effect.logWarning(`fleet: could not record the claim on port ${input.port} in ${file} (${error.reason._tag})`)),
    )
  }

  return { _tag: 'Ours' } satisfies PortClaimAnswer
})
