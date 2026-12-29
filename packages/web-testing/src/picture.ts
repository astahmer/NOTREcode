import * as NodeServices from '@effect/platform-node/NodeServices'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/** What this machine is really called, whole and without its domain: a test's servers report `my-machine` (`vitest.config.ts`). */
export const trueMachineNames = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const name = (yield* spawner.string(ChildProcess.make('uname', ['-n'], { stdin: 'ignore' }))).trim()

  return [...new Set([name, name.split('.')[0] ?? name])].filter(each => each !== '')
}).pipe(Effect.provide(NodeServices.layer))

/** Which of `names` a text holds as a whole word, in any case. */
export const namesIn = (options: { readonly text: string; readonly names: ReadonlyArray<string> }) =>
  options.names.filter(name => new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)}(?![\\w-])`, 'iu').test(options.text))

/**
 * A picture for the repository: the full page, or the element `area` names. It fails when the page names the machine it was
 * taken on, so such a picture is never written, whatever part of the page it shows.
 */
export const takePicture = Effect.fn('page picture')(function* (page: Page, area?: string) {
  const bytes = yield* Effect.promise(() =>
    // The scene viewer's own way back floats over a phone page: a crop of a scene leaves it out, as a person reads the page.
    area === undefined
      ? page.screenshot({ fullPage: true, animations: 'disabled' })
      : page.locator(area).screenshot({ animations: 'disabled', style: '#scene-back { display: none }' }),
  )
  // Read after the shot: what the page drew late is in the text by then.
  const text = yield* Effect.promise(() => page.evaluate(() => document.body.innerText))
  const shown = namesIn({ text, names: yield* trueMachineNames })
  if (shown.length > 0)
    return yield* Effect.die(
      new Error(
        'the picture was not kept: the page shows the real name of this machine. Read the name through `Host.hostname`, which answers `my-machine` in a test run.',
      ),
    )

  return bytes
})
