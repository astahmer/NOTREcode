import { treeRule } from '../rule.ts'

const direct = /\b(?:makeCoordinator|hostedFleetPlugin)\(/u
const exempt: ReadonlySet<string> = new Set([
  // These two prove the floor itself: they build the coordinator directly and set the floor they test.
  'plugins/fleet/test/disk-floor.test.ts',
  'plugins/fleet/test/execution-admission.system.test.ts',
  // This rule's own pattern cases name both constructors.
  'tooling/tree-rules/test/text-rules.test.ts',
])

/**
 * Every test builds its fleet coordinator through `@notrecode/fleet/testing`, which applies a 1 MiB free-disk floor. A
 * test worker reports the free disk of its temporary home, and a host whose `/tmp` is a tmpfs under the 8 GiB production
 * default (build-box: 7.8 GB) refuses every such worker with PlacementFailed: on 2026-12-09 that turned 30 cases red on
 * main.
 */
export const diskFloor = treeRule({
  id: 'disk-floor',
  reads: path => /^(?:apps|packages|plugins|poc|tooling)\/[^/]+\/test\/.*\.tsx?$/u.test(path) && !path.includes('/__snapshots__/') && !exempt.has(path),
  scan: file => (direct.test(file.text) ? [`${file.path} builds a coordinator with the production free-disk floor`] : undefined),
})

const watchCall = /\.stream\(\s*messagesWatch\s*,([^)]*)\)/gu

/**
 * A view that follows a thread opens `messages.watch` with a `tail`. Without one the server reads every message of the
 * thread into the first event, sends it to the page and keeps it for as long as the view stays open: on 2026-12-18 the
 * review card's unbounded watch held a 25,850-message coordinator thread, 74 MB of a 204 MB serve heap
 * (`plugins/threads/src/portable.ts`, the `Snapshot` the stream starts with).
 */
export const watchTail = treeRule({
  id: 'watch-tail',
  reads: path => /^(?:plugins\/[^/]+\/src\/ui|apps\/web\/src)\/.*\.ts$/u.test(path),
  scan: file => {
    const found = [...file.text.matchAll(watchCall)].flatMap(match => (/\btail\b/u.test(match[1] ?? '') ? [] : [`${file.path}: ${match[0].trim()}`]))
    return found.length === 0 ? undefined : found
  },
})
