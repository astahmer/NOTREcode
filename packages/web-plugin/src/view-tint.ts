import { css } from '@notrecode/design/css'

/**
 * The six identity tones a plugin or a view wears: `tint` is the subtle wash and its glyph ink (a tile behind an icon:
 * the rail, the launcher, the rail menus, the palette's plate), `ink` the glyph colour alone where the icon sits inline
 * with its words (a tab, a Settings row), `solid` the filled plate Discover's glyph tile uses, `ring` an outline in the
 * tone around a plate (a project bubble the active tab names while another drives the side panels). Every surface hashes the
 * same plugin id, so one plugin's view, tab, palette row, Settings row and card carry one stable colour.
 */
const viewTones = [
  {
    tint: css.class({ backgroundColor: 'agent-1-subtle', color: 'agent-1' }),
    ink: css.class({ color: 'agent-1' }),
    solid: css.class({ backgroundColor: 'agent-1', color: 'fg-inverse' }),
    ring: css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-1', outlineOffset: '2px' }),
  },
  {
    tint: css.class({ backgroundColor: 'agent-2-subtle', color: 'agent-2' }),
    ink: css.class({ color: 'agent-2' }),
    solid: css.class({ backgroundColor: 'agent-2', color: 'fg-inverse' }),
    ring: css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-2', outlineOffset: '2px' }),
  },
  {
    tint: css.class({ backgroundColor: 'agent-3-subtle', color: 'agent-3' }),
    ink: css.class({ color: 'agent-3' }),
    solid: css.class({ backgroundColor: 'agent-3', color: 'fg-inverse' }),
    ring: css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-3', outlineOffset: '2px' }),
  },
  {
    tint: css.class({ backgroundColor: 'agent-4-subtle', color: 'agent-4' }),
    ink: css.class({ color: 'agent-4' }),
    solid: css.class({ backgroundColor: 'agent-4', color: 'fg-inverse' }),
    ring: css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-4', outlineOffset: '2px' }),
  },
  {
    tint: css.class({ backgroundColor: 'agent-5-subtle', color: 'agent-5' }),
    ink: css.class({ color: 'agent-5' }),
    solid: css.class({ backgroundColor: 'agent-5', color: 'fg-inverse' }),
    ring: css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-5', outlineOffset: '2px' }),
  },
  {
    tint: css.class({ backgroundColor: 'agent-6-subtle', color: 'agent-6' }),
    ink: css.class({ color: 'agent-6' }),
    solid: css.class({ backgroundColor: 'agent-6', color: 'fg-inverse' }),
    ring: css.class({ outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'agent-6', outlineOffset: '2px' }),
  },
] as const

/** A stable hash of the plugin or view id: one id keeps one colour on every surface. */
const viewToneIndex = (id: string): number => [...id].reduce((hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) % 9_973, 7) % viewTones.length

/** The tone a plugin id (or a view's fallback id) wears. */
export const viewToneOf = (id: string) => viewTones[viewToneIndex(id)] ?? viewTones[0]

/** The tone class of a view: its plugin's when it has one, so it matches the plugin's Discover card. */
export const viewToneClassOf = (view: { readonly id: string; readonly plugin?: string | null | undefined }): string => viewToneOf(view.plugin ?? view.id).tint
