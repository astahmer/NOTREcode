// oxlint-disable-next-line no-restricted-imports -- the wait blocks the worker before the next file is imported: an Effect service is async, and the previous file's fake timers would hold it
import fs from 'node:fs'

/**
 * main's full run gives way to a landing gate between two test files (2026-12-23: 23 of 25 "new" reds of one run were
 * timeouts from the hour it shared m1 with gates). Loaded first, and only when `NOTRECODE_YIELD_TO_GATE` names the
 * gate's lock folder (`tooling/land-shard/shard-unit.ts --record`): Vitest runs the setup files before it imports a test
 * file and outside every test timeout, so a worker that meets a gate here starts nothing until the gate ends. The files
 * already running end on their own.
 *
 * The variable leaves the worker's environment at once: a Vitest that a test itself starts must not wait, or that test
 * would stop half way and time out.
 */

declare global {
  // The lock folder, kept per worker: Vitest runs this file again before each test file.
  var __notrecode_yield_to_gate__: string | undefined
}

const lock = (globalThis.__notrecode_yield_to_gate__ ??= process.env['NOTRECODE_YIELD_TO_GATE'] ?? '')
delete process.env['NOTRECODE_YIELD_TO_GATE']

/** Whether a landing gate holds this host: `<lock>/pid` names a live process. */
const held = () => {
  try {
    const pid = Number(fs.readFileSync(`${lock}/pid`, 'utf8').trim())

    return Number.isInteger(pid) && pid > 0 && process.kill(pid, 0)
  } catch {
    return false
  }
}

const never = new Int32Array(new SharedArrayBuffer(4))
if (lock !== '') while (held()) Atomics.wait(never, 0, 0, 1000)
