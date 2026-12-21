import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The owner's rule (2026-12-19, repeated): a warning or error that tells a person what to do offers the button that does
 * it. A view that draws such a hint imports the Notice or HintActions (`@notrecode/web-plugin/hint-actions`), which read
 * its steps.
 */
/** A view file whose strings tell a person to run a fixing command, not counting comments. */
const instruction = /`notre (config set|plugins enable|serve --restart)|\bset `?plugins\.builtin\./u
const comment = /^\s*(\*|\/\/|\/\*)/u
const drawsNotice = /from '(@notrecode\/web-plugin\/(notice|hint-actions)|\.\/(notice|hint-actions)\.ts)'/u

/** `PanelParts.error` draws the buttons of the steps its message names, so a view that draws through it passes. */
const drawsError = /PanelParts\.error\(/u

/** Files that only word a hint another file draws: the drawer is what must draw its buttons. */
const drawnBy = {
  'apps/web/src/web/shell/shell-subscriptions.ts': 'plugins/webmcp/src/web/pairing-strip.ts',
}

/**
 * Views that still draw a fixing command as text, each with why it is not a button yet. The list only shrinks: a file
 * that gains a Notice must leave it, and a new view that instructs without one fails.
 */
const textOnly = {
  'packages/web-plugin/src/theme-painter.ts': 'a toast carries no buttons: the page painter names the install command when a theme is missing',
  'plugins/models/src/ui/picker.ts': 'the CLI fallback after the same write failed: Retry is the action',
  'plugins/plugin-manager/src/ui/discover/builder.ts': 'the CLI preview of a change the builder applies itself',
}

/** Every view file under the page's and the plugins' UI, as repo-relative paths with their text. */
const viewFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../../..')
  const plugins = yield* fs.readDirectory(path.join(root, 'plugins'))
  const dirs = [...plugins.map(plugin => `plugins/${plugin}/src/ui`), 'apps/web/src', 'packages/web-plugin/src']
  const files = yield* Effect.forEach(dirs, dir =>
    fs.exists(path.join(root, dir)).pipe(
      Effect.flatMap(exists => (exists ? fs.readDirectory(path.join(root, dir), { recursive: true }) : Effect.succeed([]))),
      Effect.map(entries => entries.filter(entry => entry.endsWith('.ts') && !entry.endsWith('.kit.ts')).map(entry => `${dir}/${entry}`)),
    ),
  )
  return yield* Effect.forEach(
    files.flat().filter(file => file !== 'packages/web-plugin/src/notice.ts' && file !== 'packages/web-plugin/src/hint-actions.ts'),
    file => Effect.map(fs.readFileString(path.join(root, file)), text => ({ file, text })),
    { concurrency: 16 },
  )
})

/** Each worded file mapped to its drawer's text. */
const readDrawers = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = path.resolve(import.meta.dirname, '../../..')
  const pairs = yield* Effect.forEach(Object.entries(drawnBy), ([file, drawer]) =>
    Effect.map(fs.readFileString(path.join(root, drawer)), text => [file, text] as const),
  )

  return new Map(pairs)
})

const offendersOf = (views: ReadonlyArray<{ readonly file: string; readonly text: string }>, drawers: ReadonlyMap<string, string>) =>
  views
    .filter(view => view.text.split('\n').some(line => !comment.test(line) && instruction.test(line)))
    .filter(view => {
      const drawer = drawers.get(view.file) ?? view.text
      return !drawsNotice.test(drawer) && !drawsError.test(drawer)
    })
    .map(view => view.file)
    .toSorted()

describe('a view that tells a person to run a fix draws it as a Notice', () => {
  it.effect('every view that instructs a fix imports the Notice, or is listed with why not; the list only shrinks', () =>
    Effect.gen(function* () {
      const views = yield* viewFiles
      const drawers = yield* readDrawers
      assert.isAbove(views.length, 50)
      const offenders = offendersOf(views, drawers)
      assert.deepStrictEqual(
        offenders.filter(file => !Object.hasOwn(textOnly, file)),
        [],
        'draw the hint with Notice.hint or HintActions.buttons (@notrecode/web-plugin/hint-actions)',
      )
      assert.deepStrictEqual(
        Object.keys(textOnly).filter(file => !offenders.includes(file)),
        [],
        'this view no longer instructs without a Notice: drop it from textOnly',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
