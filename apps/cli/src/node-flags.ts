/**
 * The V8 heap flags every node launch of this CLI runs with (plans/03-harness.md Performance budgets). The bundle's
 * shebang sets them for `notre`; a process that starts `node <entry>` itself skips the shebang, so it passes these.
 */
export const heapFlags = ['--max-semi-space-size=2', '--heap-growing-percent=50', '--memory-saver-mode'] as const
