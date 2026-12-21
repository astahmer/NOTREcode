import type { Connection } from '@notrecode/sdk/client'
import { Effect, Stream } from 'effect'
import type { SceneKernel } from '@notrecode/cli-plugin/testing/scenes/kernel'

/**
 * A scene's fake kernel as the SDK `Connection` the TUI runs on (`plans/sandbox.md` §4.6, §5C): the browser island takes
 * the kernel's `TransportClient`, the TUI takes a `Connection`, so the adapter sits here — one place, and neither side
 * learns about the other. Every call still goes through the scene's fixtures and the operation's own output Schema; a
 * call the scene does not answer is refused by the kernel, never forwarded anywhere.
 *
 * Streaming is the connection's, not a screen's: a scene hands back no event, so a screen that subscribes waits on a
 * stream nothing writes instead of inventing data.
 */
export const sceneConnection = (input: {
  readonly kernel: SceneKernel
  /**
   * Keeps one call open instead of answering it: a `loading` scene shows its real screen waiting on a read no fixture
   * settles, which is what the state looks like. The kernel parks a typed call itself; a screen loads by id, so the
   * adapter parks that call the same way.
   */
  readonly park?: ((operation: string) => boolean) | undefined
}): Connection => ({
  channel: 'local',
  participant: Effect.succeed(input.kernel.client.participant),
  invoke: (operation, value) => input.kernel.client.invoke(operation, value),
  stream: (operation, value) => input.kernel.client.stream(operation, value),
  // A screen loads by operation id (`LoadScreen`), which is the transport client's `invokeById`: no contract module needed.
  invokeEncoded: (operation, value) => (input.park?.(operation) === true ? Effect.never : input.kernel.client.invokeById(operation, value)),
  streamEncoded: () => Stream.empty,
  close: Effect.void,
})
