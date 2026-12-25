import type { HostShape } from '@notrecode/host'

/**
 * The V8 heap flag every node launch of this CLI runs with (plans/03-harness.md Performance budgets). The bundle's
 * shebang sets them for `notre`; a process that starts `node <entry>` itself skips the shebang, so it passes this.
 * Only the young-generation cap is here, because V8 reads it once at start; the entry turns on the flags that keep a
 * long-lived process small itself (`@notrecode/host/heap-growth`).
 */
export const heapFlags = ['--max-semi-space-size=2'] as const

/** A compiled binary's script is its embedded entry (`/$bunfs/`, `/snapshot/` for an older Bun), never an argument to pass on. */
const compiledScript = (script: string): boolean => script.includes('/$bunfs/') || script.includes('/snapshot/')

/** The words that start this very program: Node with its flags and the script, or a compiled binary alone. */
export const programWords = (host: Pick<HostShape, 'execPath' | 'script'>, nodeFlags: ReadonlyArray<string> = []): ReadonlyArray<string> =>
  host.script === undefined || compiledScript(host.script) ? [host.execPath] : [host.execPath, ...heapFlags, ...nodeFlags, host.script]
