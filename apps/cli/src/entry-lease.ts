import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { Effect, Layer } from 'effect'
import { BuildLease } from './build-lease.ts'

/**
 * `notre __keeper` and `notre __supervisor` outlive serve restarts and several rebuilds (keepers ran 3 h+ on 2026-12-17)
 * and still import lazy chunks, but run outside `start.ts`, whose scope holds the lease of every other command. Once the
 * process has lived `afterMs` it leases its build for the rest of its life; the timer never keeps the process alive.
 */
export const leaseEntryBuild = (afterMs: number): void => {
  const timer = setTimeout(() => {
    Effect.runFork(
      BuildLease.mark({ build: globalThis.NOTRE_BUILD_ID, moduleUrl: import.meta.url }).pipe(
        Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
      ),
    )
  }, afterMs)
  timer.unref()
}
