import * as WebTesting from '@notrecode/web-testing'
import { checkout } from '@notrecode/web-testing/checkout'
import { liveTimeout, type LiveOptions } from '@notrecode/web-testing/live'
import { registerWebBoot, type WebBoot, type WebSceneCapture, type WebPaletteTools } from '@notrecode/web-plugin/testing-registry'
import { seePopoverContract } from '@notrecode/web-testing/popover-contract'
import { Effect, Schema } from 'effect'
import { scriptedTurns } from './scripted.ts'
import { captureLink, capturePicture, captureViewport, capturing, sceneClock } from './scene-captures.ts'

const paletteTools: WebPaletteTools = {
  answer: (client, request) =>
    Effect.gen(function* () {
      const [palette, body] = yield* Effect.all([
        Effect.promise(() => import('../src/web/views/palette.ts')),
        Effect.promise(() => import('../src/web/views/palette-tools-body.ts')),
      ])
      return yield* body.PaletteTools.answer(client, Schema.decodeUnknownSync(palette.PaletteAction)(request)).pipe(Effect.orDie)
    }),
}

const sceneCapture: WebSceneCapture = {
  capturing,
  sceneClock,
  captureViewport,
  captureLink,
  capturePicture,
  serveSandbox: () => Effect.suspend(() => Effect.promise(() => import('../sandbox/serve.ts')).pipe(Effect.flatMap(module => module.serveSandbox()))),
}

/** Loaded when a case opens one: a browser test does not load the server it spawns. */
const openLiveSession = (script: string, options?: LiveOptions) =>
  Effect.promise(() => import('./fixtures/live-app.ts')).pipe(
    Effect.flatMap((app): ReturnType<WebBoot['openLiveSession']> => app.openLiveSession(script, options)),
  )

/**
 * The browser harness this checkout hands `@notrecode/web-plugin/testing`: a plugin's `test/` imports the contract, and
 * the first import of it loads this module by path. It is not imported statically by anything, which is the point
 * (knip.jsonc lists it as an entry): the app keeps its own assembly, and no package depends on it.
 */
registerWebBoot({ ...WebTesting, checkout, scriptedTurns, openLiveSession, liveTimeout, paletteTools, sceneCapture, seePopoverContract })
