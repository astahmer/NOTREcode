import { Effect, Stream } from 'effect'
import { BuildSkew } from '../../../src/web/build-skew.ts'

/**
 * A served page that asks its server to restart (`build-skew.ts`): `#restart` is the Update panel's Restart server as the
 * kernel client marks it, `#reconnect` the shell's check once the socket is back. The fixture counts the reload offers;
 * the test counts the page loads.
 */
const counter = document.getElementById('updates')
let offers = 0
Effect.runFork(
  Stream.runForEach(BuildSkew.updates, () =>
    Effect.sync(() => {
      offers += 1
      if (counter !== null) counter.textContent = String(offers)
    }),
  ),
)
document.getElementById('restart')?.addEventListener('click', () => Effect.runFork(BuildSkew.restartAsked(true)))
document.getElementById('reconnect')?.addEventListener('click', () => Effect.runFork(BuildSkew.afterReconnect))
