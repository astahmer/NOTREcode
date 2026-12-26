import { assert, describe, it } from '@effect/vitest'
import type { Layout, LayoutDocument } from '@notrecode/docklayout'
import { applyThreadUrl, landedSettings } from '../src/web/layout-url.ts'
import { PageUrl } from '../src/web/url-state.ts'

/**
 * A device with its own minted ids: its `p2` is Traces and its `p5` is Usage. A link from another device carries the
 * sender's ids, so the same `p2` there may be the Usage view — the kind is the part both devices agree on.
 */
const device: Layout = {
  root: { _tag: 'Leaf', group: 'g1' },
  groups: { g1: { id: 'g1', panels: ['p1', 'p2', 'p5'], active: 'p1' } },
  panels: {
    p1: { id: 'p1', kind: 'thread', params: { threadId: '' } },
    p2: { id: 'p2', kind: 'traces', params: {} },
    p5: { id: 'p5', kind: 'usage', params: {} },
  },
  floating: [],
  active: 'g1',
  maximized: null,
  seq: 6,
}

const documentOf = (layout: Layout): LayoutDocument => ({ version: 2, layout, states: {} })

const withoutUsage: Layout = {
  ...device,
  groups: { g1: { id: 'g1', panels: ['p1', 'p2'], active: 'p1' } },
  panels: { p1: device.panels['p1']!, p2: device.panels['p2']! },
}

describe('a shared panel link lands on its view, not on a coincidental local tab id', () => {
  it('focuses the tab of the kind the link names when this device uses that id for another kind', () => {
    const landed = applyThreadUrl(documentOf(device), { ...PageUrl.initial, panel: 'p2', view: 'usage' })
    assert.strictEqual(landed.layout.groups['g1']?.active, 'p5', 'p2 here is Traces; the link means Usage')
  })

  it('keeps the named tab when its kind is the view the link names', () => {
    const landed = applyThreadUrl(documentOf(device), { ...PageUrl.initial, panel: 'p2', view: 'traces' })
    assert.strictEqual(landed.layout.groups['g1']?.active, 'p2', 'the id agrees with the kind, so it is the tab meant')
  })

  it('keeps the named tab for a link that carries only a panel id', () => {
    const landed = applyThreadUrl(documentOf(device), { ...PageUrl.initial, panel: 'p2' })
    assert.strictEqual(landed.layout.groups['g1']?.active, 'p2', 'a same-device link names the tab directly')
  })

  it('opens the view when the link names a kind this device has no tab of', () => {
    const landed = applyThreadUrl(documentOf(withoutUsage), { ...PageUrl.initial, panel: 'p2', view: 'usage' })
    assert.strictEqual(landed.layout.panels['p6']?.kind, 'usage', 'no Usage tab was mounted, so one opens')
    assert.strictEqual(landed.layout.groups['g1']?.active, 'p6', 'the new tab is shown, not the Traces tab the id names here')
  })
})

describe('the settings a shared panel link carries', () => {
  /** The address bar after `search` opened on this device. */
  const settled = (layout: Layout, search: string) => {
    const url = PageUrl.decode(search)
    return PageUrl.patch(search, landedSettings(applyThreadUrl(documentOf(layout), url), url, search))
  }

  it('go to the panel it lands on, also when this device uses the id for another panel', () => {
    assert.strictEqual(
      settled(device, '?panel=p2&view=usage&p.usage.p2.by=model&p.web.p2.width=900'),
      '?panel=p2&view=usage&p.usage.p5.by=model&p.web.p5.width=900',
    )
  })

  it('go to the tab opened for it when this device had none of that kind', () => {
    assert.strictEqual(settled(withoutUsage, '?panel=p2&view=usage&p.usage.p2.by=model'), '?panel=p2&view=usage&p.usage.p6.by=model')
  })

  it('win over those of the sender’s other panel, whose id is the landed one here', () => {
    assert.strictEqual(settled(device, '?panel=p2&view=usage&p.usage.p5.by=day&p.usage.p5.q=x&p.usage.p2.by=model'), '?panel=p2&view=usage&p.usage.p5.by=model')
  })

  it('stay as they are when the ids agree, and when it lands on another kind than it names', () => {
    for (const search of ['?panel=p5&view=usage&p.usage.p5.by=model', '?thread=t1&panel=p9&view=usage&p.usage.p9.by=model'])
      assert.strictEqual(settled(device, search), search)
  })

  it('move once: a second read of the same layout changes nothing', () => {
    const once = settled(device, '?panel=p2&view=usage&p.usage.p2.by=model')
    assert.strictEqual(settled(device, once), once)
  })
})

describe('a shared thread link', () => {
  /** The same thread open twice — once in the tree, once in the left dock — with the dock copy minted later. */
  const duplicated: Layout = {
    ...device,
    groups: {
      g1: { id: 'g1', panels: ['p6'], active: 'p6' },
      g2: { id: 'g2', panels: ['p7'], active: 'p7' },
    },
    panels: {
      p6: { id: 'p6', kind: 'thread', params: { threadId: 't7' } },
      p7: { id: 'p7', kind: 'thread', params: { threadId: 't7' } },
    },
    docks: { left: { group: 'g2', collapsed: false, width: 280 }, right: { group: null, collapsed: false, width: 320 } },
  }

  it('focuses the duplicate the panel hint names', () => {
    const landed = applyThreadUrl(documentOf(duplicated), { ...PageUrl.initial, thread: 't7', panel: 'p7' })
    assert.strictEqual(landed.layout.active, 'g2', 'the dock copy the link hints at is the one focused')
    assert.strictEqual(landed.layout.groups['g2']?.active, 'p7')
  })

  it('falls back to the first duplicate when the hint names no copy of that thread', () => {
    const foreign = applyThreadUrl(documentOf(duplicated), { ...PageUrl.initial, thread: 't7', panel: 'p9-elsewhere' })
    assert.strictEqual(foreign.layout.active, 'g1', 'an id this device never minted still lands on the thread')
    const odd: Layout = {
      ...duplicated,
      groups: { ...duplicated.groups, g1: { id: 'g1', panels: ['p6', 'p8'], active: 'p6' } },
      panels: { ...duplicated.panels, p8: { id: 'p8', kind: 'usage', params: {} } },
    }
    const notAThread = applyThreadUrl(documentOf(odd), { ...PageUrl.initial, thread: 't7', panel: 'p8' })
    assert.strictEqual(notAThread.layout.active, 'g1', 'a hint naming another panel does not outrank the thread')
  })

  it('keeps a panel of the thread in front when the link names the panel, its view and its thread', () => {
    const beside: Layout = {
      ...duplicated,
      groups: { ...duplicated.groups, g1: { id: 'g1', panels: ['p6', 'p8', 'p9'], active: 'p6' } },
      panels: {
        ...duplicated.panels,
        p8: { id: 'p8', kind: 'file-preview', params: { threadId: 't7' } },
        p9: { id: 'p9', kind: 'file-preview', params: { threadId: 'another' } },
      },
    }
    const link = { ...PageUrl.initial, thread: 't7', view: 'file-preview' }
    assert.strictEqual(applyThreadUrl(documentOf(beside), { ...link, panel: 'p8' }).layout.groups['g1']?.active, 'p8', 'a reload keeps the open file in front')
    const stranger = applyThreadUrl(documentOf(beside), { ...link, panel: 'p9' })
    assert.strictEqual(stranger.layout.groups['g1']?.active, 'p6', "another thread's file never stands in for this thread")
  })
})
