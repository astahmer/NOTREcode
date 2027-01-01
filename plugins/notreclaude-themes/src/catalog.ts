import type { ThemeContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The six NOTREclaude themes, offered in Settings › Appearance like any contributed `Theme`.
 *
 * The colour values are our own, chosen to read like Claude Code's `/theme` choices, the desktop app's Code view and
 * claude.ai/code (a near-black neutral dark ground and a white page on an off-white sidebar, measured on Anthropic's public
 * video thumbnails youtube.com/watch?v=rWaQSQEm_aY and youtube.com/watch?v=s-avRazvmLg, read 2026-12-31; quiet greys, one
 * terracotta-orange accent, green and red diffs). The anchors are the public
 * colours of Anthropic's brand guidelines skill (github.com/anthropics/skills, `brand-guidelines`, read 2026-12-31: dark
 * `#141413`, light `#faf9f5`, mid grey `#b0aea5`, light grey `#e8e6dc`, orange `#d97757`); the steps between are ours.
 * Nothing was extracted from Claude Code, its binary, npm package or repository, which are all rights reserved
 * (plans/work/notreclaude.md C3). The daltonized pair
 * swaps the green/red diff roles for blue/orange; the ANSI pair takes the standard 16 ANSI colours for its text and
 * status roles. `@notrecode/design/theme` maps each scheme's roles onto NOTREcode's semantic colors and fits every text
 * role to WCAG AA.
 */
const provenance = {
  source:
    'notrecode plugins/notreclaude-themes/src/catalog.ts: original NOTREclaude values picked to read like Claude Code around the public brand colours of github.com/anthropics/skills brand-guidelines, none copied from Claude Code (plans/work/notreclaude.md C3); ANSI pair from the standard 16 ANSI colours',
  license: 'MIT',
} as const

export const themeCatalog: ReadonlyArray<ThemeContribution> = [
  {
    _tag: 'Theme',
    plugin: 'notreclaude-themes',
    id: 'notreclaude-dark',
    title: 'Dark',
    description: 'Near-black ground, neutral greys and a warm terracotta accent, with green additions and red removals.',
    provenance,
    quiet: true,
    dark: {
      colors: {
        bg: '#0b0b0b',
        panel: '#111111',
        raised: '#1f1f1f',
        selected: '#1f1f1f',
        line: '#262626',
        border: '#333333',
        borderStrong: '#4a4a4a',
        strong: '#5f5f5f',
        faint: '#7b7b79',
        muted: '#979795',
        text: '#ececec',
        accent: '#d97757',
        onAccent: '#1a120b',
        success: '#6fbf8b',
        warning: '#e0b25c',
        danger: '#e87a70',
        info: '#7fa7d4',
      },
    },
  },
  {
    _tag: 'Theme',
    plugin: 'notreclaude-themes',
    id: 'notreclaude-light',
    title: 'Light',
    description: 'White page on an off-white sidebar, quiet warm greys and a terracotta accent, with green additions and red removals.',
    provenance,
    quiet: true,
    light: {
      colors: {
        bg: '#ffffff',
        panel: '#faf9f5',
        raised: '#f4f4ec',
        selected: '#e8e6dc',
        line: '#e8e6dc',
        border: '#dedcd1',
        borderStrong: '#c2c0b6',
        strong: '#9c9a92',
        faint: '#73726c',
        muted: '#5e5d59',
        text: '#141413',
        accent: '#c96442',
        onAccent: '#fffaf5',
        success: '#2c7a4c',
        warning: '#875600',
        danger: '#b23a30',
        info: '#2d608f',
      },
    },
  },
  {
    _tag: 'Theme',
    plugin: 'notreclaude-themes',
    id: 'notreclaude-daltonized-dark',
    title: 'Dark, colour-blind friendly',
    description: 'The dark ground, with blue additions and orange removals instead of green and red.',
    provenance,
    quiet: true,
    dark: {
      colors: {
        bg: '#0b0b0b',
        panel: '#111111',
        raised: '#1f1f1f',
        selected: '#1f1f1f',
        line: '#262626',
        border: '#333333',
        borderStrong: '#4a4a4a',
        strong: '#5f5f5f',
        faint: '#7b7b79',
        muted: '#979795',
        text: '#ececec',
        accent: '#d97757',
        onAccent: '#1a120b',
        success: '#64a8e8',
        warning: '#e0d06a',
        danger: '#f09a55',
        info: '#b39ddb',
      },
    },
  },
  {
    _tag: 'Theme',
    plugin: 'notreclaude-themes',
    id: 'notreclaude-daltonized-light',
    title: 'Light, colour-blind friendly',
    description: 'The light ground, with blue additions and orange removals instead of green and red.',
    provenance,
    quiet: true,
    light: {
      colors: {
        bg: '#ffffff',
        panel: '#faf9f5',
        raised: '#f4f4ec',
        selected: '#e8e6dc',
        line: '#e8e6dc',
        border: '#dedcd1',
        borderStrong: '#c2c0b6',
        strong: '#9c9a92',
        faint: '#73726c',
        muted: '#5e5d59',
        text: '#141413',
        accent: '#c96442',
        onAccent: '#fffaf5',
        success: '#2f5fa8',
        warning: '#7d6a00',
        danger: '#b85c12',
        info: '#6b3fa0',
      },
    },
  },
  {
    _tag: 'Theme',
    plugin: 'notreclaude-themes',
    id: 'notreclaude-ansi-dark',
    title: 'Dark, terminal colours',
    description: 'On black, with the standard 16 ANSI colours for text, accents and changes.',
    provenance,
    quiet: true,
    dark: {
      colors: {
        bg: '#000000',
        panel: '#0c0c0c',
        raised: '#151515',
        selected: '#1f1f1f',
        line: '#2a2a2a',
        border: '#3a3a3a',
        borderStrong: '#4f4f4f',
        strong: '#666666',
        faint: '#8f8f8f',
        muted: '#b8b8b8',
        text: '#e5e5e5',
        accent: '#3b8eea',
        onAccent: '#000000',
        success: '#23d18b',
        warning: '#e5e510',
        danger: '#f14c4c',
        info: '#29b8db',
      },
    },
  },
  {
    _tag: 'Theme',
    plugin: 'notreclaude-themes',
    id: 'notreclaude-ansi-light',
    title: 'Light, terminal colours',
    description: 'On white, with the standard 16 ANSI colours for text, accents and changes.',
    provenance,
    quiet: true,
    light: {
      colors: {
        bg: '#ffffff',
        panel: '#f4f4f4',
        raised: '#e9e9e9',
        selected: '#dfdfdf',
        line: '#d2d2d2',
        border: '#c2c2c2',
        borderStrong: '#a5a5a5',
        strong: '#808080',
        faint: '#666666',
        muted: '#555555',
        text: '#000000',
        accent: '#0451a5',
        onAccent: '#ffffff',
        success: '#00bc00',
        warning: '#949800',
        danger: '#cd3131',
        info: '#0598bc',
      },
    },
  },
]
