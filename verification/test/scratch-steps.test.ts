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
