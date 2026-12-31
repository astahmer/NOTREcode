// @vitest-environment happy-dom
import { assert, it } from '@effect/vitest'
import { settingsFrame } from '@notrecode/config/web/settings-sections-part'
import { sceneTarget } from '../sandbox/mount.ts'

for (const plugin of ['device-cockpit', 'leftovers']) {
  for (const suffix of ['', '-phone']) {
    const scene = `${plugin}-settings${suffix}`
    it(`keeps the Settings margins inside the capture for ${scene}`, async () => {
      const host = document.createElement('div')
      const target = await sceneTarget(host, scene)
      assert.strictEqual(host.firstElementChild?.className, settingsFrame.panel)
      assert.strictEqual(host.firstElementChild?.firstElementChild, target)
      assert.strictEqual(target.className, settingsFrame.page)
      assert.isTrue(target.classList.contains('notre-document-column'))
    })
  }
}

it('leaves panel and card captures unwrapped', async () => {
  for (const scene of ['device-cockpit-live', 'leftovers-panel', 'leftovers-cleanup-card']) {
    const host = document.createElement('div')
    assert.strictEqual(await sceneTarget(host, scene), host)
    assert.strictEqual(host.childElementCount, 0)
  }
})
