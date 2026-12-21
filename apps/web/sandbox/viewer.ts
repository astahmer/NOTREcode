import { Effect } from 'effect'
import 'yumcss:css'
import index from 'notrecode:scene-index'
import { SceneIndex, type SceneIndexEntry } from '@notrecode/web-testing/scenes/discovery'
import { schemaFit } from './fixtures.ts'
import { SandboxReadFailed } from './islands.ts'
import { Features, Link, Plugins, Scenes, type ListedFeature, type ListedPlugin, type ListedScene, type Scheme, type Viewport } from './model.ts'
import { mountScene, type MountedScene } from './mount.ts'
import { styles } from './styles.ts'

/**
 * The scene viewer (`plans/sandbox.md` §4.5, §5B): every plugin's declared scenes on the left, the selected scene's real
 * island on the right, answered by its fixtures' fake kernel. The URL is the whole state of the page
 * (`?scene=health-loading&viewport=390&scheme=dark`), so a capture, a bug report and a feature reference name the same page.
 *
 * An error stays inside the card it happened in: a missing fixture or a drifted declaration draws a card naming the scene
 * and the operation, with Replay to try again — never a blank frame, and never a page that stops working.
 */

/**
 * The page's own grid, on the two elements it lays out: the viewer's root class and the list beside the stage. The class
 * strings come from `styles.ts`, which the extractor folds; a `<style>` here keeps the two columns in the page itself,
 * so a scene is drawn where the viewer says it is even when the atomic stylesheet has not loaded yet.
 */
const layout = `<style>
  #viewer { display: grid; grid-template-columns: 280px minmax(0, 1fr); min-height: 100dvh; background: var(--notre-color-bg, #fafafa); color: var(--notre-color-fg, #171717); }
  @media (max-width: 767px) { #viewer { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); } }
  /* A plugin page's features: one row per declared feature, its proofs under it (plans/sandbox.md §5B). */
  /* The rows a filter writes into, in their own box: a keystroke replaces what it holds and never the input above it. */
  #scene-results { display: flex; flex-direction: column; gap: 0.5rem; }
  /* The way back to the list, drawn only where the crop takes the list away: never on a window that still shows it. */
  #scene-nav { display: none; }
  #scene-features { display: flex; flex-direction: column; gap: 0.75rem; margin-block-start: 1rem; padding-block-start: 1rem; border-block-start: 1px solid rgba(128, 128, 128, 0.3); }
  #scene-features-title { margin: 0; font-size: 0.6875rem; text-transform: uppercase; letter-spacing: 0.06em; opacity: 0.7; }
  #scene-features [data-feature] { display: flex; flex-direction: column; gap: 0.25rem; }
  #scene-features [data-feature] h3 { margin: 0; font-size: 0.8125rem; }
  #scene-features [data-feature] p { margin: 0; font-size: 0.75rem; opacity: 0.75; }
  #scene-features ul { margin: 0; padding-inline-start: 1rem; font-size: 0.6875rem; font-family: ui-monospace, monospace; opacity: 0.8; }
  /* A phone page that draws a scene is the island: the list, the header and the toolbar would sit above it — a list of every
     declared scene is thousands of pixels tall, so a capture of the viewport was a capture of the list and eight plugins'
     pictures came out identical. At a phone width, a link that names a scene draws that scene alone, in the frame that is
     exactly its box; a 390-px viewport toggled on a wide window keeps the list, and a link naming no scene keeps it too, so
     the page is never a dead end. */
  @media (max-width: 767px) {
    /* The frame is the phone's screen and the island draws inside it; the picture is clipped to the island itself, so a
       short one ends where its content does and one taller than the screen keeps every row by scrolling. */
    body:has(#viewer[data-viewport="390"] #scene-frame) { margin: 0; }
    #viewer[data-viewport="390"]:has(#scene-frame) { display: block; block-size: auto; min-block-size: 100dvh; overflow: visible; }
    #viewer[data-viewport="390"]:has(#scene-frame) > #viewer-list { display: none; }
    #viewer[data-viewport="390"]:has(#scene-frame) > main { display: block; min-block-size: 0; overflow: visible; }
    #viewer[data-viewport="390"]:has(#scene-frame) #scene-panel { display: block; padding: 0; overflow: visible; }
    #viewer[data-viewport="390"]:has(#scene-frame) #scene-header, #viewer[data-viewport="390"]:has(#scene-frame) #viewer-toolbar { display: none; }
    #viewer[data-viewport="390"]:has(#scene-frame) #scene-frame { box-sizing: border-box; position: static; inline-size: 100%; block-size: 100dvh; max-inline-size: none; padding: 0; border-width: 0; border-radius: 0; background: none; box-shadow: none; }
    /* The crop hides the list, so the page keeps one way back to it: a pill pinned over the scene, outside the frame and
       above whatever stacking the island brought, that opens the list in place. Choosing a row is what closes it again.
       The pill carries its own box here rather than a styles.ts class: the atomic stylesheet is scanned from the app's
       sources, not from this viewer, so only the viewer's own style element is a rule this page can count on. */
    #viewer[data-viewport="390"]:has(#scene-frame) #scene-nav { display: block; position: fixed; inset-block-end: 0.75rem; inset-inline-start: 0.75rem; z-index: 60; }
    #viewer[data-viewport="390"]:has(#scene-frame) #scene-back { box-sizing: border-box; min-block-size: 44px; padding-block: 0.5rem; padding-inline: 0.875rem; border: 1px solid var(--notre-color-border, #e5e5e5); border-radius: 999px; background: var(--notre-color-bg-raised, #ffffff); color: var(--notre-color-fg, #171717); font-family: inherit; font-size: 0.8125rem; cursor: pointer; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16); }
    #viewer[data-viewport="390"]:has(#scene-frame) #scene-back:hover { background: var(--notre-color-bg-hover, #f0f0f0); }
    #viewer[data-viewport="390"]:has(#scene-frame)[data-listing="true"] #scene-nav { display: none; }
    /* The list is the page while it is open: the crop's scene steps aside, and the deep link is untouched behind it. */
    #viewer[data-viewport="390"]:has(#scene-frame)[data-listing="true"] > #viewer-list { display: flex; block-size: 100dvh; max-block-size: none; }
    #viewer[data-viewport="390"]:has(#scene-frame)[data-listing="true"] > main { display: none; }
  }
</style>`

interface State {
  /** The query the URL carries, as written. */
  readonly query: string
  /** What the filter holds, not yet in the URL. */
  readonly search: string
  /** Whether a phone page shows the list instead of the scene: the page's own state, never the link's. */
  readonly listing: boolean
}

/** The viewer's own state: the URL it shows, the filter being typed, and the list a phone page has open. */
let current: State = { query: globalThis.location.search, search: '', listing: false }

const viewer = document.querySelector('#viewer')
if (viewer === null) throw new Error('the viewer needs a #viewer element')
document.head.insertAdjacentHTML('beforeend', layout)

const element = <Tag extends keyof HTMLElementTagNameMap>(
  tag: Tag,
  attributes: Readonly<Record<string, string>> = {},
  children: ReadonlyArray<Node | string> = [],
) => {
  const created = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) created.setAttribute(name, value)
  for (const child of children) created.append(child)
  return created
}

const onPress = (made: Element, action: () => void) => made.addEventListener('click', action)

/** The list's groups: one row per declared scene, each group in the order discovery found its plugin. */
const grouped = (entries: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<ListedPlugin> =>
  entries.map(entry => {
    const scenes: Array<ListedScene> = []
    for (const scene of entry.scenes.scenes)
      scenes.push({ plugin: entry.scenes.plugin, id: scene.id, label: scene.label, state: scene.state, viewport: scene.viewport })
    return { plugin: entry.scenes.plugin, file: entry.file, scenes }
  })

/** The scene a link names: what the list marks current, and what a redraw keys its kept list on. */
const linkScene = (query: string): string | undefined => Scenes.forQuery(index, query)?.scene.id

/** The link as the URL bar writes it (`?scene=…&viewport=…`): what `history` is replaced with, and a reload reads back. */
const bare = (query: string): string => new URL(normalize(query), 'http://page.invalid').search

/** The link itself, as written: `/?…`, with the leading `/` the URL bar's `?…` omits. */
const normalize = (query: string): string => (query === '' ? '/' : `/${query.replace(/^\//u, '')}`)

/**
 * Writes the next URL and redraws. `scene` omitted keeps the selected one, so a viewport or scheme toggle never moves the
 * scene. The link is read as written — `?…` from the URL bar, `/?…` from `history` — so a page loaded at a deep link
 * selects the same scene as the same link typed by hand. Every navigation is a choice of scene, so it closes the list a
 * phone page had open: the scene the link names is the page again.
 */
const navigate = (options: { readonly scene?: string; readonly viewport?: Viewport; readonly scheme?: Scheme; readonly search?: string }) => {
  const query = normalize(current.query)
  const found = Scenes.forQuery(index, query)
  const scene = options.scene ?? found?.scene.id
  const viewport = options.viewport ?? Link.viewport(query, found === undefined ? '1280' : Scenes.viewportOf(found.scene))
  const scheme = options.scheme ?? Link.scheme(query, 'light')
  current = {
    query: scene === undefined ? query : Link.deepLink({ scene, viewport, scheme, plugin: Plugins.named(query) }),
    search: options.search ?? current.search,
    listing: false,
  }
  if (scene !== undefined) history.replaceState(null, '', bare(current.query))
  draw()
}

/**
 * Shows or hides the list on a phone page. The list is the page's own state and never the link's: the link still names the
 * scene a person followed, so a reload and a shared link draw that scene, and a row is what closes the list.
 */
const showList = (listing: boolean) => {
  current = { ...current, listing }
  viewer.setAttribute('data-listing', String(listing))
}

/** The card a scene that cannot render shows, scoped to its frame: the scene, why, and what to change. */
const refusal = (options: { readonly scene: string; readonly reason: string; readonly hint: string }) => {
  const card = element('div', { id: 'scene-refusal', class: `${styles.card} ${styles.cardError}`, role: 'alert' })
  card.append(
    element('p', { class: styles.cardErrorTitle }, [`Scene ${options.scene} cannot render`]),
    element('p', { class: styles.cardBody }, [options.reason]),
    element('p', { class: styles.cardBody }, [options.hint]),
  )
  const replay = element('button', { id: 'scene-replay', type: 'button', class: styles.toggle }, ['Replay'])
  onPress(replay, () => navigate({}))
  card.append(replay)
  return card
}

/** What the fixture check says about a scene: an empty list when every declared answer decodes. */
const fixtureProblems = (plugin: string, scene: ListedScene, file: string): ReadonlyArray<string> => {
  const declared = Scenes.declarationOf(index, plugin)?.scenes.find(each => each.id === scene.id)
  if (declared === undefined) return [`${scene.id} is not in ${file}: re-run discovery (node packages/ui-scenes/src/main.ts).`]
  return declared.fixtures.flatMap(fixture =>
    schemaFit(fixture).fits ? [] : [`${fixture.operation}: the fixture does not decode as its output — ${schemaFit(fixture).whyNot.join('; ')}`],
  )
}

/** One list row: the scene's label and id, a button that opens it. */
const entry = (options: { readonly scene: ListedScene; readonly query: string }) => {
  const here = linkScene(options.query) === options.scene.id
  const button = element(
    'button',
    {
      type: 'button',
      class: here ? `${styles.entry} ${styles.entrySelected}` : styles.entry,
      'data-scene-id': options.scene.id,
      'aria-current': here ? 'true' : 'false',
    },
    [element('span', {}, [options.scene.label]), element('span', { class: styles.entryId }, [options.scene.id])],
  )
  onPress(button, () => navigate({ scene: options.scene.id }))
  return element('li', {}, [button])
}

/** One plugin's group: its id and how many scenes it declares, then one row per scene. */
const group = (plugin: ListedPlugin, query: string) => {
  const count = String(plugin.scenes.length)
  const heading = element('h2', { class: styles.groupTitle }, [
    element('span', {}, [plugin.plugin]),
    element('span', { class: styles.count, 'data-scene-count': count }, [count]),
  ])
  const rows = plugin.scenes.map(scene => entry({ scene, query }))
  return element('section', { class: styles.group, 'data-plugin': plugin.plugin }, [heading, element('ul', { class: styles.entries }, rows)])
}

/** How a plugin's feature list has read so far: the page says which of the three it is, never an empty list for both. */
type FeatureReading =
  | { readonly _tag: 'reading' }
  | { readonly _tag: 'listed'; readonly features: ReadonlyArray<ListedFeature> }
  | { readonly _tag: 'missing'; readonly reason: string }

const featureReadings = new Map<string, FeatureReading>()

/** One feature: its line in the user's terms, the surfaces it covers, and every proof and capture it names. */
const featureRow = (feature: ListedFeature) => {
  const proofs = feature.proofs.map(proof => element('li', { 'data-proof': proof.kind }, [`${proof.kind}: ${proof.text}`]))
  // A capture is a file in the checkout, like a proof's test: the page names it, and never links to a route it does not serve.
  const screenshots = feature.screenshots.map(path => element('li', { 'data-screenshot': path }, [path]))
  const rows = [...proofs, ...screenshots]
  return element('div', { 'data-feature': feature.id, 'data-feature-title': feature.title }, [
    element('h3', {}, [feature.title]),
    element('p', {}, [feature.summary]),
    element('p', {}, [`${feature.id} · ${feature.surfaces.join(', ')}`]),
    ...(rows.length === 0 ? [] : [element('ul', {}, rows)]),
  ])
}

/** The features half of a plugin page: its declared features, or what the page could not read and what to run. */
const featuresPanel = (plugin: string) => {
  const reading = featureReadings.get(plugin)
  const panel = element('section', { id: 'scene-features', 'data-plugin': plugin })
  panel.append(element('h2', { id: 'scene-features-title' }, ['Features']), element('p', { id: 'scene-features-summary', class: styles.count }, [plugin]))
  if (reading?._tag === 'listed') {
    if (reading.features.length === 0) panel.append(element('p', { class: styles.empty }, [`${plugin} declares no features.`]))
    else panel.append(...reading.features.map(featureRow))
  } else if (reading?._tag === 'missing')
    panel.append(
      element('p', { id: 'scene-features-missing', class: styles.cardBody }, [
        `${Features.route(plugin)} did not read: ${reading.reason}. The standalone viewer serves it; run \`node --run sandbox\` and press Replay.`,
      ]),
    )
  else panel.append(element('p', { id: 'scene-features-loading', class: styles.cardBody }, [`Reading ${Features.route(plugin)}…`]))
  return panel
}

/** Redraws a plugin's panel where it sits, so the list and the scene keep their scroll: only the features arrive late. */
const rerenderFeatures = (plugin: string) => {
  const panel = viewer.querySelector('#scene-features')
  if (panel === null || panel.getAttribute('data-plugin') !== plugin) return
  panel.replaceWith(featuresPanel(plugin))
}

/** Reads a plugin's `features.json` once, then says which of the three readings the page shows. */
const readFeatures = (plugin: string) => {
  featureReadings.set(plugin, { _tag: 'reading' })
  void Effect.runPromise(
    Effect.flatMap(
      Effect.tryPromise({
        try: () => fetch(Features.route(plugin)),
        catch: () =>
          new SandboxReadFailed({
            message: 'the page could not ask for the feature list',
            hint: 'Run `node --run sandbox` again and press Replay: the viewer reads the feature list from its own origin.',
          }),
      }),
      response =>
        response.ok
          ? Effect.tryPromise({
              try: () => response.text(),
              catch: () =>
                new SandboxReadFailed({
                  message: 'the page could not read the answer',
                  hint: 'Press Replay: the viewer asks for the feature list again.',
                }),
            })
          : Effect.fail(
              new SandboxReadFailed({
                message: `the viewer answered ${String(response.status)}`,
                hint: `Add ${plugin}'s feature list to its features.json (\`node --run features:check -- --write\`), then press Replay.`,
              }),
            ),
    ).pipe(
      Effect.flatMap(text => {
        const features = Features.of(text)
        return features === undefined
          ? Effect.fail(
              new SandboxReadFailed({
                message: 'what arrived is not a feature list',
                hint: `Fix the features.json \`node --run features:check\` names for ${plugin}, then press Replay.`,
              }),
            )
          : Effect.succeed(features)
      }),
      Effect.match({
        onFailure: error => featureReadings.set(plugin, { _tag: 'missing', reason: error.message }),
        onSuccess: features => featureReadings.set(plugin, { _tag: 'listed', features }),
      }),
      Effect.map(() => rerenderFeatures(plugin)),
    ),
  )
}

/** The rows a filter selects: one group per plugin, or the one line saying nothing matched and how to get back. */
const rowsOf = (named: string | undefined, query: string, search: string): ReadonlyArray<Node> => {
  const listed = grouped(index).filter(plugin => named === undefined || plugin.plugin === named)
  const matched = Scenes.search(listed, search)
  return matched.length === 0
    ? [element('p', { id: 'scene-search-empty', class: styles.empty }, [`No scene matches “${search}”. Clear the filter to see all of them.`])]
    : matched.map(plugin => group(plugin, query))
}

/**
 * Redraws only the rows a keystroke selects. The input keeps its value and its focus, and the scene keeps the mount it has:
 * a filter reads the list, so it may never replace the field a person is typing into or close the scene they are looking at.
 */
const redrawRows = (query: string, search: string) => {
  const container = viewer.querySelector('#scene-results')
  if (container !== null) container.replaceChildren(...rowsOf(Plugins.named(query), query, search))
}

/**
 * The list on the left: a filter over ids, labels and plugin names, then one group per plugin. A `?plugin=` link narrows
 * the list to that plugin and adds its features under its scenes, so one page is one plugin's whole sandbox. A filter
 * nothing matches empties the rows and says how to get back, so a search never strands the page.
 */
const sidebar = (query: string) => {
  const named = Plugins.named(query)
  const search = element('input', {
    id: 'scene-search',
    class: styles.search,
    type: 'search',
    placeholder: 'Filter scenes',
    'aria-label': 'Filter scenes',
    value: current.search,
  })
  search.addEventListener('input', () => {
    current = { ...current, search: search.value }
    redrawRows(current.query, search.value)
  })
  const aside = element(
    'aside',
    { id: 'viewer-list', class: styles.sidebar },
    named === undefined
      ? [element('h1', { class: styles.title }, ['Scenes']), search]
      : [element('h1', { id: 'scene-plugin-title', class: styles.title }, [named]), search],
  )
  const results = element('div', { id: 'scene-results' })
  results.append(...rowsOf(named, query, current.search))
  aside.append(results)
  if (named !== undefined) {
    if (featureReadings.get(named) === undefined) readFeatures(named)
    aside.append(featuresPanel(named))
  }
  return aside
}

const toggle = (options: { readonly id: string; readonly label: string; readonly on: boolean; readonly action: () => void }) => {
  const made = element(
    'button',
    { id: options.id, type: 'button', class: options.on ? `${styles.toggle} ${styles.toggleOn}` : styles.toggle, 'aria-pressed': String(options.on) },
    [options.label],
  )
  onPress(made, options.action)
  return made
}

const toolbar = (query: string, scene: ListedScene | undefined) => {
  const viewport = Link.viewport(query, scene === undefined ? '1280' : Scenes.viewportOf(scene))
  const scheme = Link.scheme(query, 'light')
  const link = element('input', {
    id: 'scene-link',
    class: styles.link,
    readonly: '',
    'aria-label': 'Deep link to this scene',
    value: scene === undefined ? '' : Link.deepLink({ scene: scene.id, viewport, scheme, plugin: Plugins.named(query) }),
  })
  const copy = element('button', { id: 'scene-copy', type: 'button', class: styles.toggle }, ['Copy link'])
  onPress(copy, () => {
    void Effect.runPromise(
      Effect.tryPromise(() => navigator.clipboard.writeText(`${globalThis.location.origin}${link.value}`)).pipe(
        Effect.match({ onFailure: () => 'Copy failed', onSuccess: () => 'Copied' }),
        Effect.map(text => {
          copy.textContent = text
        }),
      ),
    )
  })
  const replay = element('button', { id: 'scene-replay', type: 'button', class: styles.toggle }, ['Replay'])
  onPress(replay, () => navigate({}))
  return element('div', { id: 'viewer-toolbar', class: styles.bar }, [
    element('div', { class: styles.barGroup }, [
      element('span', { class: styles.barLabel }, ['Viewport']),
      toggle({ id: 'viewport-1280', label: '1280', on: viewport === '1280', action: () => navigate({ viewport: '1280' }) }),
      toggle({ id: 'viewport-390', label: '390', on: viewport === '390', action: () => navigate({ viewport: '390' }) }),
    ]),
    element('div', { class: styles.barGroup }, [
      element('span', { class: styles.barLabel }, ['Scheme']),
      toggle({ id: 'scheme-light', label: 'Light', on: scheme === 'light', action: () => navigate({ scheme: 'light' }) }),
      toggle({ id: 'scheme-dark', label: 'Dark', on: scheme === 'dark', action: () => navigate({ scheme: 'dark' }) }),
    ]),
    replay,
    link,
    copy,
  ])
}

/**
 * The phone page's way back to the list the crop hides. It sits outside the frame — over the scene, which is the only room a
 * full-screen island leaves — so a picture clipped to the island is still the island.
 */
const backToScenes = () => {
  const made = element('button', { id: 'scene-back', type: 'button' }, ['Back to scenes'])
  onPress(made, () => showList(true))
  return element('div', { id: 'scene-nav' }, [made])
}

let mountedScene: MountedScene | undefined

/** Draws one scene into its frame, once anything drawn before it closed: a scene's mount never outlives its frame. */
const show = (plugin: ListedPlugin, scene: ListedScene, viewport: Viewport, frame: HTMLElement) => {
  const fixtures = Scenes.declarationOf(index, plugin.plugin)?.scenes.find(declared => declared.id === scene.id)?.fixtures ?? []
  const problems = fixtureProblems(plugin.plugin, scene, plugin.file)
  if (problems.length > 0) {
    frame.append(refusal({ scene: scene.id, reason: problems.join('\n'), hint: `Fix ${scene.id} in ${plugin.file}, then press Replay.` }))
    return
  }
  void (async () => {
    const mount = await Effect.runPromise(
      Effect.matchEffect(
        Effect.tryPromise({
          try: () => mountScene({ plugin: plugin.plugin, scene: scene.id, fixtures, index: index, element: frame }),
          catch: error => (error instanceof Error ? error : new Error(String(error))),
        }),
        {
          onFailure: error => Effect.succeed({ _tag: 'failed' as const, reason: error.message }),
          onSuccess: mounted => Effect.succeed({ _tag: 'mounted' as const, mounted }),
        },
      ),
    )
    if (mount._tag === 'failed') {
      frame.replaceChildren(refusal({ scene: scene.id, reason: mount.reason, hint: 'Press Replay to try again, and read the browser console for the stack.' }))
      return
    }
    mountedScene = mount.mounted
    if (mount.mounted.outcome._tag === 'failed')
      frame.replaceChildren(
        refusal({ scene: scene.id, reason: mount.mounted.outcome.reason, hint: 'Press Replay to try again, and read the browser console for the stack.' }),
      )
  })()
}

/** Runs `next` once `before` settled, or at once when nothing was drawn before: a scene never outlives its frame. */
const after = (before: MountedScene | undefined, next: () => void) =>
  void Effect.runPromise(
    Effect.flatMap(before === undefined ? Effect.void : Effect.tryPromise(() => before.unmount()).pipe(Effect.ignore), () => Effect.sync(next)),
  )

/**
 * Draws the page for the current state: the list, the toolbar, and the scene whose frame is mounted fresh. A row's click
 * redraws the list from the new link, so the marked row is the one the page shows; a viewport or scheme toggle leaves the
 * list (its filter and its scroll) where the person left it, and only its rows' marks follow the link.
 */
const draw = () => {
  const query = current.query
  const named = Plugins.named(query)
  const found = Scenes.forQuery(index, query)
  // The mount this draw closes: a required snapshot, because the redraw below clears `mountedScene` before closing it.
  // oxlint-disable-next-line antislop/no-passthrough-variable
  const previous = mountedScene
  const viewport = Link.viewport(query, found === undefined ? '1280' : Scenes.viewportOf(found.scene))
  document.documentElement.dataset['scheme'] = Link.scheme(query, 'light')
  // What the page is (`all` or one plugin's), the frame it draws and whether its list is open: the phone rules read all three.
  viewer.setAttribute('data-mode', named === undefined ? 'all' : 'plugin')
  viewer.setAttribute('data-viewport', viewport)
  viewer.setAttribute('data-listing', String(current.listing))
  mountedScene = undefined
  const before = linkScene(current.query)
  const list = viewer.querySelector('#viewer-list')
  viewer.replaceChildren()
  if (found === undefined) {
    after(previous, () => {})
    const missing = new URLSearchParams(query)
    const wanted = missing.get('scene') ?? named ?? 'an earlier one'
    const counted = SceneIndex.ids(index).length
    const plugins = new Set(index.map((entry: SceneIndexEntry) => entry.scenes.plugin)).size
    viewer.append(
      sidebar(query),
      element('main', { class: styles.main }, [
        element('div', { id: 'scene-missing', class: styles.card }, [
          element('p', { class: styles.cardTitle }, [
            missing.get('scene') === null && named !== undefined ? `No plugin named ${named}.` : `No scene named ${wanted}.`,
          ]),
          element('p', { class: styles.cardBody }, [
            `The viewer knows ${plugins} plugin(s) and ${counted} scene(s): pick one on the left, or fix the scene id in the link.`,
          ]),
        ]),
      ]),
    )
    return
  }
  const frame = element('div', {
    id: 'scene-frame',
    class: viewport === '390' ? styles.phoneFrame : styles.frame,
    'data-scene': found.scene.id,
    'data-viewport': viewport,
  })
  const stage = element('section', { id: 'scene-panel', class: styles.stage }, [
    element('div', { id: 'scene-header', class: styles.sceneHeader }, [
      element('h2', { id: 'scene-title', class: styles.sceneTitle }, [found.scene.label]),
      element('p', { id: 'scene-meta', class: styles.sceneMeta }, [`${found.plugin.plugin} · ${found.scene.id} · ${found.scene.state}`]),
    ]),
    frame,
  ])
  const scene = found.scene
  // A viewport or scheme toggle keeps the list (its filter included); a scene change redraws it, so the new row is current.
  viewer.append(
    list !== null && before === scene.id ? list : sidebar(query),
    element('main', { class: styles.main }, [toolbar(query, scene), stage, backToScenes()]),
  )
  document.title = named === undefined ? `${found.scene.id} · scene viewer` : `${named} · plugin scenes`
  after(previous, () => show(found.plugin, found.scene, viewport, frame))
}

/** A back or forward step is a new link: the scene it names is drawn from scratch, with its own mount. */
globalThis.addEventListener('popstate', () => {
  current = { query: globalThis.location.search, search: '', listing: false }
  draw()
})

draw()
