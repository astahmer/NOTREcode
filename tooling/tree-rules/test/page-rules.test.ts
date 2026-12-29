import { assert, describe, it } from '@effect/vitest'
import { glyphs, maskNames, masksFile } from '../rules/glyphs.ts'
import { drawnBy, notices } from '../rules/notices.ts'
import { ownerNames } from '../rules/owner-names.ts'
import { pagePolls } from '../rules/page-polls.ts'
import { ownerVariable, serveOwner } from '../rules/serve-owner.ts'
import { paneBaseline, StyleScan } from '../rules/styles.ts'

describe('stylesheet rules', () => {
  it('a hover rule lives under hoverable, and never on a pseudo-element', () => {
    const good = `const styles = {
      // \`_hover: { '&::after': … }\` composes to \`::after:is(:hover)\`, which never matches.
      row: css.class({ _hover: { color: 'fg' }, '&:active': { opacity: 0.8 } }),
      rail: css.class({ hoverable: { '&:hover::after': { width: '18px' }, '&:not(:hover) > [data-more]': { opacity: 0 } } }),
      raw: css.class({ '@media (hover: hover)': { '&:hover': { color: 'fg' } } }),
    }`
    assert.deepStrictEqual(StyleScan.hoverOffenders({ path: 'good.ts', text: good }), [])
    const bad = `const styles = {
      group: css.class({
        color: 'fg-muted',
        '&:not(:hover):not(:focus-within) > [data-more]:not([aria-expanded="true"])': { opacity: 0 },
      }),
      tick: css.class({ _hover: { '&::after': { width: '2px' } } }),
      mark: css.class({ '&::before': { _groupHover: { width: '2px' } } }),
    }`
    assert.deepStrictEqual(StyleScan.hoverOffenders({ path: 'bad.ts', text: bad }), [
      `bad.ts:4: '&:not(:hover):not(:focus-within) > [data-more]:not([aria-expanded="true"])' is a :hover rule outside hoverable`,
      `bad.ts:7: a hover condition inside '&::before' can never match`,
      `bad.ts:6: '&::after' under _hover can never match`,
    ])
  })

  it('a rule never asks an ancestor what it holds from inside :is(), :not() or :where()', () => {
    const good = `const styles = {
      // \`&:is(:root:has(#bar) *)\` restyles the page.
      menu: css.class({ '&:is(:root[data-bar] *)[popover]::backdrop': { color: 'fg' }, '&:not(:has(> button))': { display: 'none' } }),
      row: css.class({ '[data-row]:not([data-full], :has([data-plan])) &': { minWidth: '1px' }, ':not(:has(> p)) > &': { top: 0 } }),
      list: css.class({ '&:is(:hover, :has(> button)):has([data-x], [data-y])': { top: 0 } }),
    }`
    assert.deepStrictEqual(StyleScan.pageWideHasOffenders({ path: 'good.ts', text: good }), [])
    const bad = `const styles = {
      menu: css.class({ '&:is(:root:has(#bar) *)[popover]::backdrop': { color: 'fg' } }),
      chip: css.class({ '&:not([data-row][data-full] *):not([data-row]:has([data-mode="plan"]) *)': { top: 0 } }),
    }`
    assert.deepStrictEqual(StyleScan.pageWideHasOffenders({ path: 'bad.ts', text: bad }), [
      `bad.ts:2: '&:is(:root:has(#bar) *)[popover]::backdrop' restyles the whole page`,
      `bad.ts:3: '&:not([data-row][data-full] *):not([data-row]:has([data-mode="plan"]) *)' restyles the whole page`,
    ])
  })

  // A good recipe (container query, duration token, 44 px touch seat) is clean and a bad one is counted, so a rule that
  // stopped matching cannot pass as "no debt".
  it('a pane recipe sizes to its own box and spends a duration token', () => {
    const goodPane = `const styles = {
      card: css.class({ display: 'flex', transitionDuration: 'fast', animationDuration: 'base' }),
      row: css.class({ display: 'grid', containerType: 'inline-size', '@container (min-width: 30rem)': { gridTemplateColumns: '1fr 1fr' } }),
      seat: css.class({ phone: { minHeight: '44px', minWidth: '44px' } }),
    }`
    const badPane = `const styles = {
      dot: css.class({ animation: 'pulse 1.4s ease-in-out infinite' }),
      header: css.class({ display: 'flex', phone: { flexWrap: 'wrap', minHeight: '52px' } }),
      title: css.class({ wide: { position: 'absolute' } }),
    }`
    assert.deepStrictEqual(StyleScan.paneStyleDebt(goodPane), { duration: 0, viewport: 0 }, 'a container query and a duration token are clean')
    assert.deepStrictEqual(StyleScan.paneStyleDebt(badPane), { duration: 1, viewport: 2 }, 'a literal duration and two viewport layouts')
    // The shell owns the viewport and may key its own chrome off the window, so none of its modules is a pane recipe.
    const shellModule = /^apps\/web\/src\/web\/(?:entry|install|layout-url|theme|shell\/(?!thread\/)[^/]+)\.ts$/u
    assert.deepStrictEqual(
      [...paneBaseline.keys()].filter(recipe => shellModule.test(recipe)),
      [],
    )
  })
})

describe('glyphs', () => {
  it('reads an entry’s own icon, never its action’s, and a slash command that names none', () => {
    const text = `const ui = [
      { _tag: 'PanelKind', id: 'board', icon: 'kanban', source: 'x' },
      { _tag: 'PanelKind', id: 'plain', actions: [{ icon: 'sidebar' }] },
      { _tag: 'ComposerCommand', id: 'c', slash: 'status', run: () => open },
    ]
    interface Kind { readonly _tag: 'PanelKind', readonly id: string }`
    assert.deepStrictEqual(glyphs.scan({ path: 'plugins/x/src/ui-metadata.ts', text }), {
      entries: [
        { tag: 'PanelKind', id: 'board', icon: 'kanban' },
        { tag: 'PanelKind', id: 'plain', icon: undefined },
        { tag: 'ComposerCommand', id: 'c', icon: undefined },
      ],
      iconless: ['status'],
      names: ['kanban', 'sidebar'],
      sideColumn: 1,
      branch: 0,
    })
  })

  it('counts the branch glyph where an entry, a drawn mask or a glyph table names it, and not the word as a value', () => {
    const text = `const card = { _tag: 'ContextCard', id: 'changes', icon: 'branch' }
      h.span.class(iconMasks.branch)
      const glyphs = {
        fork: 'branch',
      }
      const lanes = ['branch', 'file']
      const rebase = { what: 'branch' }`
    assert.strictEqual(glyphs.scan({ path: 'plugins/x/src/ui/view.ts', text })?.branch, 3)
    assert.isUndefined(glyphs.scan({ path: 'plugins/x/src/ui/lanes.ts', text: `const lanes = ['branch', 'file']` }))
  })

  it('reads the masks’ names from their literal, and answers nothing when a spread hides some', () => {
    const masksOf = (text: string) => maskNames.scan({ path: masksFile, text })
    assert.deepStrictEqual(masksOf(`export const iconMasks = { at: 'a', 'arrow-up': 'b' } as const`), new Set(['at', 'arrow-up']))
    assert.isUndefined(masksOf(`export const iconMasks = { ...more, at: 'a' }`))
    assert.isUndefined(masksOf(`export const others = { at: 'a' }`))
  })
})

describe('notices', () => {
  const factOf = (text: string, path = 'plugins/x/src/ui/view.ts') => notices.scan({ path, text })
  const hint = 'const hint = "Run `notre plugins enable x`"'

  it('sees an instruction outside a comment, and whether the view draws its button', () => {
    assert.deepStrictEqual(factOf(hint), { instructs: true, draws: false })
    assert.deepStrictEqual(factOf(`import { Notice } from '@notrecode/web-plugin/notice'\n${hint}`), { instructs: true, draws: true })
    assert.deepStrictEqual(factOf(`${hint}\nPanelParts.error(hint)`), { instructs: true, draws: true })
    assert.isUndefined(factOf(' * Run `notre plugins enable x`'))
  })

  it('reads a drawer wherever it lives, and lists it even when it draws nothing', () => {
    for (const drawer of drawnBy.values()) {
      assert.isTrue(notices.reads(drawer), drawer)
      assert.deepStrictEqual(factOf('', drawer), { instructs: false, draws: false })
    }
  })
})

describe('page polls', () => {
  it('names the lines that start a plain timer in a page module, not a paced one or a comment', () => {
    const path = 'plugins/x/src/ui/card.ts'
    const text = " * as `Stream.tick('1 second')` does\nconst a = PageVisibility.poll('2 seconds')\nconst b = Stream.tick('2 seconds')"
    assert.deepStrictEqual(pagePolls.scan({ path, text }), [3])
    assert.isUndefined(pagePolls.scan({ path, text: "const a = PageVisibility.poll('2 seconds')" }))
    assert.isTrue(pagePolls.reads(path))
    assert.isTrue(pagePolls.reads('plugins/x/src/web/page.ts'))
    assert.isFalse(pagePolls.reads('plugins/x/src/plugin.ts'))
  })
})

describe('owner names', () => {
  it('names the line and what it gives away, in what ships and nowhere else', () => {
    const home = ['', 'Users', 'astahmer', 'dev'].join('/')
    assert.deepStrictEqual(ownerNames.scan({ path: 'plugins/x/src/a.ts', text: `const a = 1\nconst root = '${home}'` }), [
      `plugins/x/src/a.ts:2 names the maintainer’s home directory: const root = '${home}'`,
    ])
    assert.isUndefined(ownerNames.scan({ path: 'plugins/x/src/a.ts', text: `const url = 'https://github.com/astahmer/notrecode'` }))
    assert.isTrue(ownerNames.reads('packs/notrecode-skills/skills/x/SKILL.md'))
    assert.isTrue(ownerNames.reads('plugins/x/ui/a.js'))
    assert.isFalse(ownerNames.reads('plugins/x/test/a.test.ts'))
    assert.isFalse(ownerNames.reads('plugins/x/src/fixtures/a.ts'))
  })
})

describe('serve owner', () => {
  it('names a clean spawn of notre serve that leaves the owner pid out', () => {
    const path = 'plugins/x/test/a.system.test.ts'
    const spawn = (env: string) => `const argv = ['bin', 'serve']\nspawn(argv, { extendEnv: false, env: { ${env} } })`
    assert.deepStrictEqual(serveOwner.scan({ path, text: spawn('PATH: path') }), [`${path}:2 spawns notre serve without its owner's pid`])
    assert.isUndefined(serveOwner.scan({ path, text: spawn(`${ownerVariable}: owner`) }))
    assert.isUndefined(serveOwner.scan({ path, text: spawn('PATH: path').replace('false', 'true') }))
    assert.isTrue(serveOwner.reads('packages/web-testing/src/a.ts'))
    assert.isTrue(serveOwner.reads('packages/cli-testing/src/a.ts'))
    assert.isTrue(serveOwner.reads('packages/serve-testing/src/a.ts'))
    assert.isFalse(serveOwner.reads('plugins/x/src/a.ts'))
  })
})
