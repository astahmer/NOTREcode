import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { AccessRequest } from '../src/contracts.ts'
import { AccessMessage, AccessRequestsNoDeps, Approve, Load } from '../src/ui/access-requests.ts'

/**
 * Sign-in requests says what it knows (`plugins/web-auth/src/ui/access-requests.ts`, the web-auth plugin's `access-requests` panel): the list is read every two
 * seconds, and the panel used to draw "Nobody is waiting to sign in." both while the first read ran and after a read was
 * refused. It now carries the read it is on (`read`), so a reading panel says it is reading, a refused one shows only
 * the alert, and a read that lands while the owner presses Approve or Deny keeps the pressed row's buttons off.
 */

/** One waiting request, as `web.accessRequests` lists it: the owner's handle, the two words and when it stops waiting. */
const request = (id: string, over: Partial<AccessRequest> = {}): AccessRequest => ({
  id,
  name: null,
  userAgent: null,
  address: null,
  host: 'notre.local',
  matchCode: 'blue otter',
  createdAt: 1_760_000_000_000,
  expiresAt: 1_760_000_300_000,
  role: 'owner',
  thread: null,
  ...over,
})

const loaded = (requests: ReadonlyArray<AccessRequest>) => AccessMessage.Loaded({ requests: [...requests] })

/** The approve button of the row for `id`: the one a poll must not re-enable while its own decision runs. */
const approveIn = (id: string) => Locator.inside(Locator.attr('data-access-request', id), Locator.attr('data-access-action', 'approve'))

describe('Sign-in requests read truth', () => {
  it.effect('a read in flight says it is reading, never that nobody waits', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessRequestsNoDeps, {})
      // No answer yet: the panel is on its first read.
      s.expect(Locator.text('Nobody is waiting to sign in.'))
        .toBeAbsent()
        .expect(Locator.attr('data-access-reading'))
        .toExist()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
      // Settling the read makes the record whole: an empty answer is the only one that claims nobody waits.
      s.resolve(Load, loaded([])).expect(Locator.text('Nobody is waiting to sign in.')).toExist()
    }),
  )

  it.effect('a refused first read shows the alert and no empty claim', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessRequestsNoDeps, {})
      s.resolve(Load, AccessMessage.ListFailed({ message: 'OperationDenied: web.accessRequests' }))
        .expect(Locator.text('Nobody is waiting to sign in.'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toExist()
        .expect(Locator.attr('data-access-reading'))
        .toBeAbsent()
    }),
  )

  it.effect('a poll during a decision keeps the pressed row busy', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessRequestsNoDeps, {})
      s.resolve(Load, loaded([request('r1')]))
        .click(approveIn('r1'))
        .expectHas(Approve.make({ id: 'r1' }))
        .keepPending(Approve)
      // The two-second poll lands while Approve still runs: the row's buttons stay off.
      s.subscription('access-requests:"waiting"', loaded([request('r1')]))
        .expect(approveIn('r1'))
        .toHaveAttribute('disabled', '')
      // Settle the decision so the record is whole; its failure is the alert, not a new read.
      s.resolve(Approve, AccessMessage.Failed({ message: 'OperationDenied: web.approveAccess' }))
    }),
  )

  it.effect('a thread request says what it asks; Approve grants that, and View only grants less', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AccessRequestsNoDeps, {})
      s.resolve(
        Load,
        loaded([
          request('r1', { name: 'Bea', role: 'viewer', thread: 'thr_review', threadTitle: 'Review' }),
          request('r2', { name: 'Cy', role: 'commenter', thread: 'thr_review', threadTitle: 'Review' }),
          request('r3'),
        ]),
      )
      const inRow = (id: string, locator: ReturnType<typeof Locator.attr>) => Locator.inside(Locator.attr('data-access-request', id), locator)
      s.expect(inRow('r1', Locator.attr('data-access-asks'))).toHaveText('Asks to view “Review”')
      s.expect(inRow('r2', Locator.attr('data-access-asks'))).toHaveText('Asks to comment on “Review”')
      s.expect(inRow('r3', Locator.attr('data-access-asks'))).toBeAbsent()
      // Nothing below View: a View request has no lesser button; an installation sign-in has no thread to view.
      s.expect(inRow('r1', Locator.attr('data-access-action', 'approve-viewer'))).toBeAbsent()
      s.expect(inRow('r3', Locator.attr('data-access-action', 'approve-viewer'))).toBeAbsent()

      s.click(inRow('r2', Locator.attr('data-access-action', 'approve-viewer'))).expectHas(Approve.make({ id: 'r2', as: 'viewer' }))
      s.resolve(Approve, AccessMessage.Decided({ notice: 'Approved Cy to view “Review”. Remove them in that thread’s Share.' }))
      s.resolve(Load, loaded([request('r1', { name: 'Bea', role: 'viewer', thread: 'thr_review', threadTitle: 'Review' })]))
      s.click(approveIn('r1')).expectHas(Approve.make({ id: 'r1' }))
      s.resolve(Approve, AccessMessage.Decided({ notice: 'Approved Bea to view “Review”.' }))
      s.resolve(Load, loaded([]))
    }),
  )

  // Writing-plugins rule 7: two panels of the kind (two windows) keep their own read: one refused, one answered.
  it.effect('two panels keep their own state: a refused read in one leaves the other’s answer', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(AccessRequestsNoDeps, {})
      const second = yield* HtmlScene.make(AccessRequestsNoDeps, {})
      first.resolve(Load, AccessMessage.ListFailed({ message: 'OperationDenied: web.accessRequests' }))
      second.resolve(Load, loaded([]))
      first.expect(HtmlLocator.role('alert')).toExist().expect(Locator.text('Nobody is waiting to sign in.')).toBeAbsent()
      second.expect(Locator.text('Nobody is waiting to sign in.')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
