import { contributedReplaces } from './replaces.gen.ts'

/**
 * Every command that stands in for an operation, by operation id: what a person runs instead, which an invalid input's
 * hint names (`notre status --help` rather than `notre ops describe runtime.info`).
 *
 * It sits beside `command-table.ts` instead of in it because every surface formats failures, thin clients included, and
 * the table carries every command's summary behind the plugin index: 57 519 B of the thin TUI that a hint never reads
 * (719 030 B with the table, 661 511 B with this map, 2026-12-06). A `Map` keeps the row it read last and the table
 * keeps its first match, so the generated rows come first here; `command-table.test.ts` holds the two to the same answer.
 */
export const replacedOperations: ReadonlyMap<string, string> = new Map<string, string>([
  ...contributedReplaces,
  // The hand-written commands that replace an operation (`notre status`, `notre serve --restart`). Last, because a `Map` keeps
  // the row it read last and the table places its hand-written rows before the generated ones.
  ['runtime.info', 'status'],
  ['serve.restart', 'serve'],
  ['tools.list', 'tools'],
])
