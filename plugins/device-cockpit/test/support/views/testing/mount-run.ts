import type { Mount } from '@effect/ui'
import type { Effect, Stream } from 'effect'

export interface MountRun<Args, Message, Node = unknown> {
  readonly run: (node: Node, args: Args, changes: Stream.Stream<Args>, send: (message: Message) => Effect.Effect<void>) => Effect.Effect<void>
}

const isMountRun = <Args, Message, Node>(mount: unknown): mount is MountRun<Args, Message, Node> =>
  typeof mount === 'object' && mount !== null && 'run' in mount && typeof mount.run === 'function'

export const mountRun = <Args, Message, Node = unknown>(mount: Mount.Any): MountRun<Args, Message, Node>['run'] => {
  if (!isMountRun<Args, Message, Node>(mount)) {
    throw new Error('The mount does not expose its run body.')
  }
  return mount.run
}
