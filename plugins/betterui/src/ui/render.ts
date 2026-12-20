import type { View } from '@effect/ui'
import { Coerce } from '../lang/coerce.ts'
import type { Value } from '../lang/types.ts'
import { Catalog } from './registry.ts'
import type { Drawn, RenderContext } from './render-types.ts'

const { rendererOf } = Catalog
const { isComponent, isList, text } = Coerce

/**
 * Draws an evaluated value through the catalog. A component draws through its renderer with a context whose `path`
 * names it; a list draws each item; text and numbers draw as text; maps, actions and bindings draw nothing. A renderer
 * that throws is left out (upstream: "unknown or broken parts are simply left out"), so one bad argument never blanks
 * the card.
 */

type Host<M> = Omit<RenderContext<M>, 'render' | 'path'>

/** A renderer's several nodes: `Array.isArray` alone narrows a `Drawn` to `any[]` (a node or text is never an array). */
const isDrawnList = <M>(drawn: Drawn<M>): drawn is ReadonlyArray<View.Content<M> | string> => Array.isArray(drawn)

const flatten = <M>(drawn: Drawn<M>): ReadonlyArray<View.Content<M> | string> => (drawn === null ? [] : isDrawnList(drawn) ? drawn : [drawn])

export const renderValue = <M>(host: Host<M>, value: Value | undefined, path: string): ReadonlyArray<View.Content<M> | string> => {
  if (value === undefined || value === null) return []
  if (isList(value)) return value.flatMap((item, index) => renderValue(host, item, `${path}/${String(index)}`))
  if (typeof value === 'string' || typeof value === 'number') return [text(value)]
  if (!isComponent(value)) return []
  const renderer = rendererOf(value.name)
  if (renderer === null) return []
  const ctx: RenderContext<M> = { ...host, path, render: (child, key) => renderValue(host, child, `${path}/${key}`) }
  try {
    return flatten(renderer(ctx, value.args))
  } catch {
    return []
  }
}
