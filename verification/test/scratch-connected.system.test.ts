import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium } from '@playwright/test'
import { Effect } from 'effect'
import { it, expect } from 'vitest'
import { connectedSelector, settledSelector, waitConnected } from '../src/scratch/drive.ts'

/**
 * A capture waits on the shell root's connection (`data-connection`, there in every layout) and then on its settled controls before it reads anything else: the rows
 * a menu draws from `plugins.list` arrive a moment after the page connects, and a step pressed before that aims at rows
 * that move (`Settings` in the phone's menu). A selector for anything else never meets it, and the 60 s wait then reports
 * only Playwright's `locator.waitFor: Timeout`, with no word on what the page showed. Every case runs against real
 * Chromium, so the selectors and the failure text are the ones a capture gets.
 */

it('accepts the connection the shell root says, and only once it reports connected', async () => {
  expect(connectedSelector).toBe('[data-connection="connected"]')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      '<div data-connection="connecting"></div><div data-plugins="loaded" data-connection="connected" title="Connection connected">connected</div>',
    )
    await Effect.runPromise(waitConnected({ page, file: '/evidence/remote-desktop.png', log: undefined }).pipe(Effect.provide(NodeServices.layer)))
    // The root it waited for is the connected one: a bare `[data-connection]` would have matched the connecting one first.
    expect(await page.locator(connectedSelector).getAttribute('title')).toBe('Connection connected')
    await page.close()
  } finally {
    await browser.close()
  }
})

it('waits for the controls plugins.list fills, so a step never presses a row a late launcher moves', async () => {
  expect(settledSelector).toBe('[data-plugins="loaded"]')
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent(
      '<div id="shell" data-plugins="pending" data-connection="connected">connected</div>',
    )
    // The shell settles on the update that answers `plugins.list`: armed first, then settled, so the wait is the signal.
    const settling = Effect.runPromise(waitConnected({ page, file: '/evidence/phone.png', log: undefined }).pipe(Effect.provide(NodeServices.layer)))
    await page.evaluate(() => document.querySelector('#shell')?.setAttribute('data-plugins', 'loaded'))
    await settling
    expect(await page.locator('#shell').getAttribute('data-plugins')).toBe('loaded')
    await page.close()
  } finally {
    await browser.close()
  }
})

it('names the settled controls it never saw, on a page that connected but never read its plugins', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<div data-connection="connected">connected</div>')
    const failed = await Effect.runPromise(
      Effect.result(waitConnected({ page, file: '/evidence/phone.png', log: undefined, timeoutMs: 100 })).pipe(Effect.provide(NodeServices.layer)),
    )
    await page.close()
    expect(failed._tag).toBe('Failure')
    if (failed._tag !== 'Failure') return
    expect(failed.failure.message).toContain('[data-plugins="loaded"]')
    expect(failed.failure.message).toContain('the page showed its connection connected')
  } finally {
    await browser.close()
  }
})

it('says the entry module never ran, and names the 504 that stops a dev server from serving it', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<div id="app"></div>')
    const failed = await Effect.runPromise(
      Effect.result(
        waitConnected({
          page,
          file: '/evidence/remote-desktop.png',
          log: undefined,
          timeoutMs: 100,
          refused: ['http 504 to /node_modules/.vite/deps/effect.js', 'http 504 to /node_modules/.vite/deps/effect.js'],
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    )
    await page.close()
    expect(failed._tag).toBe('Failure')
    if (failed._tag !== 'Failure') return
    expect(failed.failure.message).toContain('#app is empty')
    // The refusals are named once each: a dependency and its importer both fail, and that is one cause.
    expect(failed.failure.message).toContain('http 504 to /node_modules/.vite/deps/effect.js,')
    expect(failed.failure.message).toContain('dependency pre-bundle was invalidated')
  } finally {
    await browser.close()
  }
})

it('fails naming what it waited for and what the page showed instead, since a served page can boot into a login', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.setContent('<section id="login"><h1>Sign in</h1></section><div data-connection="connecting"></div>')
    const failed = await Effect.runPromise(
      Effect.result(waitConnected({ page, file: '/evidence/remote-desktop.png', log: '/tmp/server.log', timeoutMs: 100 })).pipe(
        Effect.provide(NodeServices.layer),
      ),
    )
    await page.close()
    expect(failed._tag).toBe('Failure')
    if (failed._tag !== 'Failure') return
    expect(failed.failure.message).toContain('the page showed its connection connecting')
    expect(failed.failure.hint).toContain('/evidence/remote-desktop.png')
    expect(failed.failure.hint).toContain('/tmp/server.log')
  } finally {
    await browser.close()
  }
})
