import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Schema, Stdio } from 'effect'

/**
 * `classify.ts <path>`: how the landing resolver treats one conflicted path — the one list `landq.sh stage` intake and
 * `land-queue/land-git.sh` share. Prints one word:
 *
 *   main        take main's side (size budgets)
 *   capture     take main's side of a picture or a capture stamp, a deletion included, and drop the line's stamps in
 *               that commit: the group reads stale, and main retakes it after the push (`land-queue/retake-main.sh`)
 *   main-regen  take main's side, then regenerate once (generated files: research index, scene index, feature map,
 *               `*.gen.*`, any `/generated/` path such as the proof recordings in `plugins/<id>/artifacts/generated/`)
 *   lockfile    take main's `pnpm-lock.yaml`, then rebuild it from the merged manifests (`pnpm install --lockfile-only`): a
 *               lockfile is derived from every `package.json` and the catalog, so its text merge is never the answer
 *   line        take the line's side (render-parity recordings, TUI frames: the gate's tests re-run and judge them)
 *   merge       the conflict resolver (`tooling/land-line/resolve-conflict.ts`): a keyed Markdown union for docs of
 *               every kind (plans, docs, skill references, READMEs, `VISION.md`), stamps on a still-flat tree
 *   unhandled   a real conflict: the landing stops and names the file
 */
const Classification = Schema.Literals(['main', 'capture', 'main-regen', 'lockfile', 'line', 'merge', 'unhandled'])
type Classification = typeof Classification.Type

const budgetFiles: ReadonlySet<string> = new Set([
  'apps/web/src/bundle-size.ts',
  'apps/cli/test/thin-import-graph.test.ts',
  'plugins/docklayout/test/bundle-size.ts',
  'packages/sdk/test/browser-bundle-size.test.ts',
])

const captureStampsDirectory = 'apps/web/artifacts/capture-stamps'
const captureStampsFile = `${captureStampsDirectory}.json`

const isCapturePath = (path: string): boolean =>
  path.endsWith('.png') || path.endsWith('.webp') || path.endsWith('.snap') || path.startsWith(`${captureStampsDirectory}/`)

const isLinePath = (path: string): boolean => path.startsWith('apps/cli/artifacts/render-parity/') || path.startsWith('apps/tui/test/__screens__/')

const isMainRegenPath = (path: string): boolean =>
  path === '.agents/skills/verify-notrecode/references/feature-map.md' ||
  path === 'packages/ui-scenes/index.json' ||
  path === 'research/README.md' ||
  path.endsWith('.gen.ts') ||
  path.endsWith('.gen.json') ||
  path.includes('/generated/')

export const classifyPath = (input: { readonly path: string; readonly captureStampsSplit: boolean }): Classification => {
  if (budgetFiles.has(input.path)) return 'main'
  if (isCapturePath(input.path)) return 'capture'
  if (isLinePath(input.path)) return 'line'
  if (isMainRegenPath(input.path)) return 'main-regen'
  if (input.path === 'pnpm-lock.yaml') return 'lockfile'
  if (input.path === captureStampsFile) return input.captureStampsSplit ? 'unhandled' : 'merge'
  if (input.path.endsWith('.md')) return 'merge'
  return 'unhandled'
}

class ClassificationUsage extends Schema.TaggedError<ClassificationUsage>()('ClassificationUsage', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const path = args[0]
  if (path === undefined)
    return yield* new ClassificationUsage({
      message: 'usage: classify.ts <path>',
      hint: 'Pass one repository-relative conflicted path, as landq.sh stage and land-git.sh do.',
    })
  const fs = yield* FileSystem.FileSystem
  const captureStampsSplit = yield* fs.exists(captureStampsDirectory).pipe(Effect.orElseSucceed(() => false))
  process.stdout.write(`${classifyPath({ path, captureStampsSplit })}\n`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
