import { KernelClient } from '@notrecode/web-plugin/client'
import { Duration, Effect, Stream } from 'effect'
import { type AccountChange, accountsWatch } from '../contracts.ts'

/** How long a burst (a refresh that records every account) settles before a view reads again, as `changeSignals` waits. */
const settle = Duration.millis(150)

/**
 * One signal per burst of the `accounts.watch` changes a view draws: the chips skip a reading that only moved its time,
 * the panel skips the threads an account works for. The page shares one subscription across every view of it; a page
 * that cannot reach it gets no signal.
 */
export const accountChanges = (accept: (change: AccountChange['change']) => boolean): Stream.Stream<void, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.succeed(
        client.stream(accountsWatch, {}).pipe(
          Stream.catch(() => Stream.empty),
          Stream.filter(event => accept(event.change)),
          Stream.debounce(settle),
          Stream.as(undefined),
        ),
      ),
    ),
  )
