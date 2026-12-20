import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import { ShotSteps } from '../src/scratch/drive.ts'

/**
 * `shot --click <text>` on a phone: the desktop sidebar keeps a hidden copy of each thread title before the phone's
 * switcher row, so the first match was invisible and the click waited 30 s, then failed (2026-12-07). Like `--select`
 * and `--role`, a text click presses what a person can see.
 */
it('presses the visible element with that text, not a hidden one before it', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.setContent(
      '<nav hidden><span onclick="document.body.dataset.pressed=\'sidebar\'">Show me the case renders</span></nav>' +
        '<ul><li><span onclick="document.body.dataset.pressed=\'switcher\'">Show me the case renders</span></li></ul>',
    )
    await ShotSteps.run(page, [{ kind: 'text', text: 'Show me the case renders' }])
    expect(await page.evaluate(() => document.body.dataset['pressed'])).toBe('switcher')
    await page.close()
  } finally {
    await browser.close()
  }
}, 20_000) // Chromium's first start on a loaded machine takes seconds.

/**
 * A danger confirm is an `alertdialog`, not a `dialog`: the shot waited 30 s for a dialog that never came, then searched
 * the page under the confirm, where the same button name matched twice (2026-12-19).
 */
it('waits for an alert dialog an opener draws and scopes the next step to it', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    await page.setContent(
      '<button aria-haspopup="dialog" onclick="setTimeout(() => { document.querySelector(\'[role=alertdialog]\').hidden = false }, 300)">Delete</button>' +
        '<button onclick="document.body.dataset.pressed=\'page\'">Remove</button>' +
        '<div role="alertdialog" aria-label="Remove it?" hidden><button onclick="document.body.dataset.pressed=\'confirm\'">Remove</button></div>',
    )
    await ShotSteps.run(page, [
      { kind: 'role', role: 'button', name: 'Delete' },
      { kind: 'role', role: 'button', name: 'Remove' },
    ])
    expect(await page.evaluate(() => document.body.dataset['pressed'])).toBe('confirm')
    await page.close()
  } finally {
    await browser.close()
  }
}, 20_000) // Chromium's first start on a loaded machine takes seconds; a missed alert dialog waits 30 s.

/**
 * `--phone-tap Threads`, as the skill documents it: the phone's switcher draws Threads as an icon-only tab whose name is
 * its `aria-label`, so a lookup by visible text never found it and every phone capture that asked for it timed out.
 */
it('taps a control by its accessible name when it shows only an icon', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await page.setContent(
      '<nav role="tablist"><button role="tab" aria-label="Threads" onclick="document.body.dataset.pressed=\'threads\'"><svg width="16" height="16"></svg></button></nav>',
    )
    await ShotSteps.visibleNamed(page, 'Threads').click({ timeout: 2_000 })
    expect(await page.evaluate(() => document.body.dataset['pressed'])).toBe('threads')
    await page.close()
  } finally {
    await browser.close()
  }
}, 20_000) // Chromium's first start on a loaded machine takes seconds.
