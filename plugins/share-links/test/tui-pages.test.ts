import { assert, describe, it } from '@effect/vitest'
import type { ShareLink } from '../src/contracts.ts'
import screen, { expiryOf } from '../src/tui/pages.ts'

/**
 * The terminal's `/pages` screen (multiplayer M64, VISION §6 item 32): every public page with Reset and Revoke, each asked
 * first, Reset naming the Public page expiry the new link gets as Settings › Multiplayer does, and the answer showing the
 * new link once, as `notre share-links reset` prints it.
 */

const at = Date.UTC(2026, 11, 21, 10, 0)

const link = (change: Partial<ShareLink> & Pick<ShareLink, 'id'>): ShareLink => ({
  thread: 'thr_release',
  mode: 'snapshot',
  include: 'text',
  protected: false,
  createdBy: { id: 'local', kind: 'human' },
  createdAt: at,
  expiresAt: at + 7 * 86_400_000,
  revokedAt: null,
  views: 3,
  lastViewedAt: null,
  scope: { kind: 'whole' },
  ...change,
})

const pages = [link({ id: 'sl_1' }), link({ id: 'sl_2', scope: { kind: 'range', fromSeq: 2, toSeq: 4 }, expiresAt: null, views: 1, protected: true })]

const expiry = (value: number | undefined) => ({
  settings: value === undefined ? [] : [{ key: 'share-links.defaultExpiryDays', value, source: 'installation' }],
})

const action = (key: string) => screen.actions.find(each => each.key === key) ?? assert.fail(`no ${key} key`)

describe('the public pages TUI screen', () => {
  it('lists each page with what it publishes, its thread, views, end and maker', () => {
    const rows = screen.rows(pages, expiry(undefined))
    assert.deepStrictEqual(
      rows.map(row => [row.label, row.detail]),
      [
        ['● Whole thread · thr_release', 'sl_1 · 3 views · ends 2026-12-28T10:00Z · by local'],
        ['● Messages 2–4 · thr_release', 'sl_2 · 1 view · never expires · passphrase · by local'],
      ],
    )
    assert.strictEqual(screen.slash, 'pages')
    assert.include(screen.empty ?? '', 'Share › Publish')
  })

  it('Reset and Revoke each ask first, naming the page, and Reset the Public page expiry: 7 days unset, never at 0', () => {
    const reset = action('r')
    const revoke = action('x')
    assert.isTrue(reset.confirm && revoke.confirm, 'both change what a link opens: a second press runs them')
    const [whole] = screen.rows(pages, expiry(undefined))
    if (whole === undefined) return assert.fail('no row')
    assert.deepStrictEqual(reset.input(whole), { id: 'sl_1', confirm: true }, 'the server gives the Public page expiry, as Settings resets')
    assert.strictEqual(reset.ask?.(whole), 'Reset the whole thread page: the new link expires after 7 days (Public page expiry), the current one stops working')
    const [never] = screen.rows(pages, expiry(0))
    if (never === undefined) return assert.fail('no row')
    assert.include(reset.ask?.(never) ?? '', 'the new link never expires')
    const [day] = screen.rows(pages, expiry(1))
    if (day === undefined) return assert.fail('no row')
    assert.include(reset.ask?.(day) ?? '', 'expires after 1 day')
    assert.strictEqual(revoke.ask?.(whole), 'Revoke the whole thread page: it stops opening for everyone, for good')
    assert.deepStrictEqual(revoke.input(whole), { id: 'sl_1', confirm: true })
    assert.strictEqual(expiryOf(expiry(undefined)), '7 days')
    // No answer from config.get (a caller it is not exposed to): the question names the setting instead of a guess.
    assert.isNull(expiryOf(undefined))
    const [unread] = screen.rows(pages)
    if (unread === undefined) return assert.fail('no row')
    assert.include(reset.ask?.(unread) ?? '', 'the new link gets the Public page expiry, the current one stops working')
    assert.isTrue(screen.also?.optional, 'a failed config.get leaves the list readable')
  })

  it('Reset shows the new link once, when it ends and that the old one no longer opens', () => {
    const shown = action('r').format?.({ share: link({ id: 'sl_1', expiresAt: at }), token: 'tok', path: '/share/tok' })
    assert.strictEqual(shown, '/share/tok\nexpires: 2026-12-21T10:00Z\nthe old link no longer opens; this one is shown once: copy it now.')
    assert.strictEqual(action('r').after, 'result')
    assert.strictEqual(action('x').after, 'reload')
  })
})
