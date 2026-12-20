import * as Digest from 'effect/crypto/Digest'
import { Effect, FileSystem, Path } from 'effect'

declare global {
  /** Injected into the Node bundle by `apps/cli/build.ts` (see `apps/cli/src/shared-server/build-id.ts`). */
  var NOTRE_BUILD_ID: string | undefined
}

/**
 * The modules a supervisor runs, relative to this directory: the daemon and every relative import it reaches. A change to
 * any of them is a supervisor that would behave differently once started again. `supervisor-build.test.ts` keeps the
 * list equal to the daemon's import closure.
 */
export const supervisorSources = [
  './build.ts',
  './daemon.ts',
  './pty.ts',
  './registry.ts',
  './session.ts',
  './terminal-session.ts',
  '../contracts.ts',
  '../control.ts',
  '../limits.ts',
  '../protocol.ts',
] as const

const encoder = new TextEncoder()

/**
 * Which code a supervisor runs, recorded in its registration next to the protocol. Two builds can speak the same
 * protocol and still differ (notre-live 2026-12-06: the login-shell HOME fix landed, the server restarted on it, and the
 * supervisor started before it kept opening shells without HOME). The bundle's injected id, else
 * `source-<16 hex sha256 of the supervisor's sources>`, so a checkout whose supervisor code did not change keeps its
 * supervisor and its shells. `unknown` when the sources cannot be read; both sides then agree, as before build ids.
 */
export const supervisorBuild: Effect.Effect<string, never, FileSystem.FileSystem | Path.Path> = Effect.gen(function* () {
  const injected = globalThis.NOTRE_BUILD_ID
  if (injected !== undefined) return injected
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const texts = yield* Effect.forEach(supervisorSources, source =>
    Effect.flatMap(path.fromFileUrl(new URL(source, import.meta.url)), file => fs.readFileString(file)),
  )
  const digest = yield* Digest.Digest
  const hash = yield* digest.digestHex(Digest.sha256, encoder.encode(texts.join('\0')))

  return `source-${hash.slice(0, 16)}`
}).pipe(
  Effect.provide(Digest.layerWebCrypto),
  Effect.orElseSucceed(() => 'unknown'),
)
