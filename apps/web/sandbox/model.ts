import { Option, Schema } from 'effect'
import type { PluginScenes } from '@notrecode/web-testing/scenes/contracts'
import type { SceneIndexEntry } from '@notrecode/web-testing/scenes/discovery'

/**
 * What the viewer lists and what a URL names (`plans/sandbox.md` §4.5): a plugin and its scenes, the scene's id, the
 * viewport and the scheme. Pure and Node-safe — no DOM, no component — so the list, a deep link and the capture runner
 * agree on one function per fact, and a test proves each without a browser.
 */

export type Viewport = '1280' | '390'
export type Scheme = 'light' | 'dark'

/** One scene as the viewer lists it: its declaration, and the plugin that owns it. */
export interface ListedScene {
  readonly plugin: string
  readonly id: string
  readonly label: string
  readonly state: string
  readonly viewport: string
}

/** One plugin group: its id, its declaration file, and its scenes in declaration order. */
export interface ListedPlugin {
  readonly plugin: string
  readonly file: string
  readonly scenes: ReadonlyArray<ListedScene>
}

/** The plugin a link names (`?plugin=<id>`), or nothing: the viewer then lists every plugin. */
export class Plugins {
  static named(query: string): string | undefined {
    const wanted = new URL(query === '' ? '/' : query, 'http://page.invalid').searchParams.get('plugin')
    return wanted !== null && /^[a-z][a-z\d]*(?:-[a-z\d]+)*$/u.test(wanted) ? wanted : undefined
  }
}

/** The viewer's reads over a discovered index: what a page draws, and what a link names. */
export class Scenes {
  /** The scene a link names: `?scene=` is the whole deep link, read with `URL`. An empty query opens the first listed
   * scene, so the viewer is never a blank page with nothing selected; an id no declaration owns is `undefined`, so the page
   * says which id it does not know and lists what exists. A `?plugin=` narrows both to that plugin's scenes, so a
   * per-plugin page never draws a scene its list does not hold. */
  static forQuery(index: ReadonlyArray<SceneIndexEntry>, query: string): { readonly plugin: ListedPlugin; readonly scene: ListedScene } | undefined {
    const wanted = new URL(query === '' ? '/' : query, 'http://page.invalid').searchParams.get('scene') ?? ''
    const named = Plugins.named(query)
    const plugins = Scenes.groups(index).filter(plugin => named === undefined || plugin.plugin === named)
    if (wanted === '') {
      const first = plugins[0]
      const scene = first?.scenes[0]
      return first === undefined || scene === undefined ? undefined : { plugin: first, scene }
    }
    for (const plugin of plugins) for (const scene of plugin.scenes) if (scene.id === wanted) return { plugin, scene }
    return undefined
  }

  /** Every plugin that declares scenes, each with its scenes in declaration order: the page's list. */
  static groups(index: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<ListedPlugin> {
    return index.map(entry => {
      const rows: Array<ListedScene> = []
      for (const scene of entry.scenes.scenes)
        rows.push({ plugin: entry.scenes.plugin, id: scene.id, label: scene.label, state: scene.state, viewport: scene.viewport })
      return { plugin: entry.scenes.plugin, file: entry.file, scenes: rows }
    })
  }

  /** Every scene id the index declares, sorted: what its list and a capture runner both name. */
  static ids(index: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<string> {
    const ids: Array<string> = []
    for (const entry of index) for (const scene of entry.scenes.scenes) ids.push(scene.id)
    return ids.sort()
  }

  /** The declared viewport of a scene, as the storyboard names it: a phone scene opens at 390 px. */
  static viewportOf(scene: ListedScene): Viewport {
    return scene.viewport === 'phone' ? '390' : '1280'
  }

  /** One plugin's declaration, by id, or nothing: what a scene's fake kernel is built from. */
  static declarationOf(index: ReadonlyArray<SceneIndexEntry>, plugin: string): PluginScenes | undefined {
    for (const entry of index) if (entry.scenes.plugin === plugin) return entry.scenes
    return undefined
  }

  /** The scenes whose label, id or plugin contains the query, case-insensitively: `''` matches every scene. */
  static search(listed: ReadonlyArray<ListedPlugin>, query: string): ReadonlyArray<ListedPlugin> {
    const needle = query.trim().toLowerCase()
    if (needle === '') return listed
    const result: Array<ListedPlugin> = []
    for (const plugin of listed) {
      const every = plugin.plugin.toLowerCase().includes(needle)
      const scenes = plugin.scenes.filter(scene => every || scene.id.toLowerCase().includes(needle) || scene.label.toLowerCase().includes(needle))
      if (scenes.length > 0) result.push({ plugin: plugin.plugin, file: plugin.file, scenes })
    }
    return result
  }
}

const viewports: ReadonlyArray<Viewport> = ['1280', '390']
const schemes: ReadonlyArray<Scheme> = ['light', 'dark']

/** A query value the viewer allows, or the default: an unknown `viewport`/`scheme` never leaves the page unstyled. */
export class Link {
  static viewport(query: string, fallback: Viewport): Viewport {
    const wanted = new URLSearchParams(query).get('viewport')
    return viewports.find(viewport => viewport === wanted) ?? fallback
  }

  static scheme(query: string, fallback: Scheme): Scheme {
    const wanted = new URLSearchParams(query).get('scheme')
    return schemes.find(scheme => scheme === wanted) ?? fallback
  }

  /**
   * The copyable deep link for a scene at a viewport and scheme: the page a person reopens and the capture runner loads.
   * A real URL — `?scene=health-loading&viewport=390` — so its `search` reads back what it wrote, `/` included. A plugin
   * page carries `?plugin=` too, so a row's click stays on the plugin the page is about.
   */
  static deepLink(options: { readonly scene: string; readonly viewport: Viewport; readonly scheme: Scheme; readonly plugin?: string | undefined }): string {
    const url = new URL('/?', 'http://page.invalid')
    url.searchParams.set('scene', options.scene)
    url.searchParams.set('viewport', options.viewport)
    url.searchParams.set('scheme', options.scheme)
    if (options.plugin !== undefined) url.searchParams.set('plugin', options.plugin)
    return `${url.pathname}${url.search}`
  }
}

/** One proof as the page lists it: its kind, and the file, test, recording or debt it points at. */
interface ListedProof {
  readonly kind: string
  readonly text: string
}

/** One feature as `plugins/<id>/features.json` declares it, and the page lists it. */
export interface ListedFeature {
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly surfaces: ReadonlyArray<string>
  readonly proofs: ReadonlyArray<ListedProof>
  /** The screenshots the feature's proofs name: the desktop capture, then the phone one when it has a pair. */
  readonly screenshots: ReadonlyArray<string>
}

/**
 * A plugin's `features.json` as its own page lists it (`verification/src/features/schema.ts` declares the file). The
 * schema here decodes only what the page draws — the id, the user-facing line, and each proof's pointer — and is applied
 * once at the page's boundary: the file arrives over HTTP, so a viewer shows what it can check and says so when it cannot.
 */
const DeclaredProof = Schema.Struct({
  kind: Schema.String,
  file: Schema.optionalKey(Schema.String),
  test: Schema.optionalKey(Schema.String),
  desktop: Schema.optionalKey(Schema.String),
  phone: Schema.optionalKey(Schema.String),
  recording: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  check: Schema.optionalKey(Schema.String),
})

const DeclaredFeature = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  surfaces: Schema.Array(Schema.String),
  proof: Schema.Array(DeclaredProof),
})

type DeclaredProof = typeof DeclaredProof.Type

const DeclaredFeatures = Schema.Struct({ plugin: Schema.String, features: Schema.Array(DeclaredFeature) })

/** What a proof points at, in the declaration's own words: a file and its test, a capture pair, a recording, a debt. */
const proofText = (proof: DeclaredProof): string => {
  const pair = [proof.desktop, proof.phone].filter((path): path is string => path !== undefined)
  const pointer =
    pair.length > 0
      ? pair.join(', ')
      : proof.file !== undefined
        ? `${proof.file}${proof.test === undefined ? '' : `: ${proof.test}`}`
        : (proof.recording ?? proof.id ?? proof.check ?? '')
  return pointer
}

/** Every plugin's feature page: the URL a page fetches, and the list it draws from the file it gets. */
export class Features {
  /** Where the standalone viewer serves a plugin's list: one route per plugin, read from its `features.json`. */
  static route(plugin: string): string {
    return `/plugins/${plugin}/features.json`
  }

  /** The features a served `features.json` declares, or `undefined` when what arrived is not one: a page says which
   * file it could not read instead of drawing an empty list that looks like "this plugin has no features". */
  static of(json: string): ReadonlyArray<ListedFeature> | undefined {
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(DeclaredFeatures))(json)
    if (Option.isNone(decoded)) return undefined
    return decoded.value.features.map(feature => ({
      id: feature.id,
      title: feature.title,
      summary: feature.summary,
      surfaces: feature.surfaces,
      proofs: feature.proof.map(proof => ({ kind: proof.kind, text: proofText(proof) })),
      screenshots: feature.proof.flatMap(proof => [proof.desktop, proof.phone]).filter((path): path is string => path !== undefined),
    }))
  }
}
