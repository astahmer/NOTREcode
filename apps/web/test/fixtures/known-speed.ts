import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect } from 'effect'

/**
 * Every model call recorded as four seconds of the model's own time, loaded by the dev app through
 * `NOTRECODE_WEB_PLUGINS`: a scripted answer takes no time, so its real speed is a different absurd number on every run.
 */
export default definePlugin({
  id: 'known-speed',
  version: '1.0.0',
  setup: Effect.succeed([
    whenLoaded(contribute(usageRecord).prepare({ name: 'known-speed', map: input => Effect.succeed({ ...input, durationMs: 24_000, outputMs: 4_000 }) })),
  ]),
})
