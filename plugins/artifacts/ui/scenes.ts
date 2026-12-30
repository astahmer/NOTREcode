import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { MediaItem } from '../src/contracts.ts'

/**
 * The Media panel's scenes (`plugins/artifacts/src/ui/media.ts`, owner round 43): a thread with nothing sent yet, the read
 * in flight, a refused read, a three-day thread (a busy day with hour dividers, a before/after pair, a page card, a file
 * and an image the agent only named by path), the same on a phone, and the all-threads panel. The `artifacts-card-*` scenes
 * are the page and diagram card under an `artifacts.put` tool row (`plugins/artifacts/src/ui/render-card.ts`), the
 * `artifacts-files-*` scenes the delivered files under an `artifacts.deliver` row (`src/ui/file-card.ts`), and the
 * `artifacts-preview-*` scenes the File preview panel (`src/ui/file-preview.ts`), the `artifacts-block-*` scenes a CSV code
 * block of an answer (`src/ui/table-block.ts`).
 */

/** 2026-12-05T17:00:00Z: the scene clock (`apps/web/test/scene-captures.ts`). */
const now = 1_796_490_000_000
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

/** A mock capture as an SVG data URL: a title bar, a sidebar and content rows in the given hue, at the given size. */
const capture = (options: { readonly width: number; readonly height: number; readonly hue: number; readonly phone?: boolean }) => {
  const { width, height, hue } = options
  const side = options.phone === true ? 0 : Math.round(width * 0.22)
  const rows = Array.from({ length: 6 }, (_, index) => {
    const y = 90 + index * Math.round((height - 120) / 6)
    return `<rect x="${side + 32}" y="${y}" width="${Math.round((width - side - 64) * (0.55 + (index % 3) * 0.15))}" height="${Math.round(height / 22)}" rx="6" fill="hsl(${hue} 30% 32%)"/>`
  }).join('')
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<rect width="${width}" height="${height}" fill="hsl(${hue} 22% 14%)"/>` +
    `<rect width="${width}" height="48" fill="hsl(${hue} 26% 20%)"/>` +
    `<circle cx="24" cy="24" r="8" fill="hsl(${hue} 70% 60%)"/>` +
    (side === 0 ? '' : `<rect y="48" width="${side}" height="${height - 48}" fill="hsl(${hue} 24% 18%)"/>`) +
    rows +
    `<rect x="${side + 32}" y="${height - 72}" width="${Math.round((width - side) * 0.4)}" height="40" rx="8" fill="hsl(${hue} 70% 55%)"/>` +
    '</svg>'
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

const person = { id: 'owner', kind: 'human' }
const agent = { id: 'claude', kind: 'agent' }

let next = 0
const item = (over: Partial<MediaItem> & Pick<MediaItem, 'name' | 'at'>): MediaItem => {
  next += 1
  const messageId = over.messageId ?? `msg-${next}`
  return {
    id: `${messageId}:${next % 2}`,
    thread: 't1',
    threadTitle: 'Fix the header on phones',
    messageId,
    seq: next,
    turn: 1,
    sender: agent,
    kind: 'screenshot',
    source: 'stored',
    uri: `artifact:sha256:${String(next).padStart(64, '0')}`,
    mediaType: 'image/png',
    width: 1280,
    height: 800,
    src: capture({ width: 1280, height: 800, hue: 210 }),
    pair: null,
    ...over,
  }
}

/** The busy day: the agent's capture loop, one desktop and one phone capture every 20 minutes from 09:00. */
const busy = Array.from({ length: 26 }, (_, index) => {
  const phone = index % 2 === 1
  return item({
    name: `header-${phone ? 'phone' : 'desktop'}-${String(index + 1).padStart(2, '0')}.png`,
    at: now - 8 * hour + Math.floor(index / 2) * 20 * minute + (phone ? minute : 0),
    turn: 4 + Math.floor(index / 8),
    width: phone ? 390 : 1280,
    height: phone ? 844 : 800,
    src: capture({ width: phone ? 390 : 1280, height: phone ? 844 : 800, hue: 200 + (index % 5) * 12, phone }),
  })
}).toReversed()

const yesterday = now - day
const older = now - 3 * day

/** What `artifacts.media` answers for the thread: newest first. */
const thread: ReadonlyArray<MediaItem> = [
  ...busy,
  item({
    name: 'trace.log',
    at: yesterday + 2 * hour,
    kind: 'file',
    mediaType: 'text/plain',
    sender: person,
    source: 'attachment',
    turn: 3,
    width: null,
    height: null,
    src: '/artifacts/x',
  }),
  item({ name: 'header-plan.html', at: yesterday + hour, kind: 'card', mediaType: 'text/html', turn: 2, width: null, height: null, src: '/artifacts/y' }),
  item({
    messageId: 'msg-pair',
    name: 'header-after.png',
    at: yesterday,
    sender: person,
    source: 'attachment',
    turn: 2,
    pair: 'after',
    src: capture({ width: 1280, height: 800, hue: 150 }),
  }),
  item({
    messageId: 'msg-pair',
    name: 'header-before.png',
    at: yesterday,
    sender: person,
    source: 'attachment',
    turn: 2,
    pair: 'before',
    src: capture({ width: 1280, height: 800, hue: 0 }),
  }),
  item({
    name: 'docs/shots/mobile-nav.png',
    at: older + 3 * hour,
    source: 'named',
    uri: 'docs/shots/mobile-nav.png',
    mediaType: null,
    width: null,
    height: null,
    src: null,
    turn: 1,
  }),
  item({
    name: 'Screenshot 2026-12-02 at 14.10.png',
    at: older + 2 * hour,
    sender: person,
    source: 'attachment',
    turn: 1,
    width: 1440,
    height: 900,
    src: capture({ width: 1440, height: 900, hue: 280 }),
  }),
]

const others: ReadonlyArray<MediaItem> = [
  item({ thread: 't2', threadTitle: 'Onboarding copy', name: 'welcome-desktop.png', at: now - 2 * hour, src: capture({ width: 1280, height: 800, hue: 40 }) }),
  item({
    thread: 't3',
    threadTitle: 'Usage panel',
    name: 'usage-chart.html',
    at: yesterday + 5 * hour,
    kind: 'card',
    mediaType: 'text/html',
    width: null,
    height: null,
    src: '/artifacts/z',
  }),
]

const answer = (items: ReadonlyArray<MediaItem>, threads: number) => ({
  operation: 'artifacts.media',
  reply: { ok: true as const, output: { items: [...items], next: null, threads } },
})

const readImage = {
  operation: 'fs.readImage',
  reply: {
    ok: true as const,
    output: {
      path: 'docs/shots/mobile-nav.png',
      mediaType: 'image/png',
      bytes: 198,
      base64:
        'iVBORw0KGgoAAAANSUhEUgAAADwAAAB4CAIAAAAhVwZfAAAAjUlEQVR42u3XoQkAIBRFUccwGMVkNBgcwf3nMRp/FOHAG+CkBze1Pr9bgoaGhoaGhoaGDtC51O8GDQ0NDQ0NHaHH2m8HDQ0NDQ0NDQ0NLQKgoaGFLTQ0NDQ0NDQ0NLQah4aGVuN+GhoaGhoaGhoaWo0rF2hoaD8NDQ0NDQ0NDQ0NrcahoaGhoaGhoaHvDn7tche0SJUqAAAAAElFTkSuQmCC',
    },
  },
}

/** The tool call a card scene draws under (`apps/web/sandbox/islands.ts` hands it as `callId`). */
const cardCall = 'call-card'

/** The page and diagram card's reads: the tool result `messages.list` answers, then the stored text `artifacts.get` answers. */
const cardFixtures = (stored: { readonly mediaType: string; readonly name: string | null; readonly text: string }) => {
  const id = `sha256:${'c'.repeat(64)}`
  return [
    {
      operation: 'messages.list',
      reply: {
        ok: true as const,
        output: {
          messages: [
            {
              id: 'msg-card',
              thread: 't1',
              seq: 4,
              parts: [
                { _tag: 'ToolCall', callId: cardCall, tool: 'artifacts.put', input: { mediaType: stored.mediaType } },
                { _tag: 'ToolResult', callId: cardCall, output: { id, mediaType: stored.mediaType, name: stored.name }, isError: false },
              ],
              author: { id: 'claude', kind: 'agent', installation: null },
              onBehalfOf: null,
              correlationId: 'turn-4',
              at: now - hour,
            },
          ],
          next: null,
        },
      },
    },
    {
      operation: 'artifacts.get',
      reply: {
        ok: true as const,
        output: {
          artifact: {
            id,
            uri: `artifact:${id}`,
            mediaType: stored.mediaType,
            size: stored.text.length,
            name: stored.name,
            createdAt: now - hour,
            createdBy: agent,
            thread: 't1',
            pinned: false,
            expiresAt: null,
          },
          handle: { token: 'scene', path: `/artifacts/${id}?token=scene`, expiresAt: now + hour },
          text: stored.text,
          truncated: false,
          base64: null,
          thumbnail: null,
        },
      },
    },
  ]
}

const releasePage =
  '<main style="padding:16px"><h1 style="margin:0 0 8px;font-size:18px">Header fix: release plan</h1>' +
  '<ol><li>Collapse the nav under 640 px</li><li>Keep the search field 44 px tall</li><li>Ship behind the flag, then remove it</li></ol></main>'

/** A page that keeps its ticks, and what it reported today: one error twice and one promise nobody caught. */
const tripPage =
  '<head><meta name="notre-page" content="trip"></head><main style="padding:16px"><h1 style="margin:0 0 8px;font-size:18px">Trip plan</h1>' +
  '<p>Day one: the harbour. Day two: the hills.</p></main>'
const tripErrors = {
  operation: 'artifacts.pageErrors.get',
  reply: {
    ok: true as const,
    output: {
      page: 'trip',
      day: '2026-12-02',
      count: 2,
      lines: [
        { kind: 'rejection', text: 'Error: no seats left on the ferry', count: 1 },
        { kind: 'error', text: 'ReferenceError: drawTheMap is not defined (line 1)', count: 2 },
      ],
    },
  },
}
const tripCard = [...cardFixtures({ mediaType: 'text/html', name: 'trip.html', text: tripPage }), tripErrors]

const releaseDiagram = 'graph TD\n  A[Report] --> B{Phone?}\n  B -- yes --> C[Collapse nav]\n  B -- no --> D[Keep bar]\n  C --> E[Ship]\n  D --> E'

/** What the File preview panel reads: one stored file, its bytes as text or none. */
const storedFile = (file: { readonly mediaType: string; readonly name: string; readonly size: number; readonly text: string | null }) => {
  const id = `sha256:${'c'.repeat(64)}`
  return {
    operation: 'artifacts.get',
    reply: {
      ok: true as const,
      output: {
        artifact: {
          id,
          uri: `artifact:${id}`,
          mediaType: file.mediaType,
          size: file.size,
          name: file.name,
          createdAt: now - hour,
          createdBy: agent,
          thread: 't1',
          pinned: true,
          expiresAt: null,
        },
        handle: { token: 'scene', path: `/artifacts/${id}?token=scene`, expiresAt: now + hour },
        text: file.text,
        truncated: false,
        base64: null,
        thumbnail: null,
      },
    },
  }
}

const readme = `# Header fix

The header collapses under 640 px and keeps the search field 44 px tall.

## Install

\`\`\`sh
pnpm install
pnpm run dev
\`\`\`

## What changed

| Part | Before | After |
| --- | --- | --- |
| Nav | overflowed at 390 px | one menu button |
| Search | 32 px tall | 44 px tall |

- [x] Phone, tablet and desktop checked
- [ ] Remove the flag after a week

> The flag is \`header.compact\`, on by default.
`

/** A price list as a French spreadsheet saves it: `;` between cells, commas in the numbers, one row short of a cell. */
const pricesFile = storedFile({
  mediaType: 'text/csv',
  name: 'tarifs-2026.csv',
  size: 286,
  text: [
    'Référence;Désignation;Prix HT;Quantité;Livraison',
    'A-1042;"Câble USB-C, 2 m";12,90 €;140;2026-01-12',
    'A-1043;"Station d\'accueil\n(écran, réseau, charge)";1 249,00 €;8;2026-01-15',
    'B-0007;Clavier compact;89,50 €;32',
    'B-0011;Souris sans fil;39,00 €;210;2026-01-12',
  ].join('\n'),
})

const readmeFile = storedFile({ mediaType: 'text/markdown', name: 'README.md', size: 4_120, text: readme })

export default defineScenes({
  plugin: 'artifacts',
  scenes: [
    { id: 'artifacts-empty', label: 'A thread nothing was sent in yet', state: 'empty', viewport: 'desktop', fixtures: [answer([], 1)] },
    { id: 'artifacts-loading', label: 'Reading the media', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'artifacts-error',
      label: 'The read was refused',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'artifacts.media', reply: { ok: false, error: 'ThreadNotFound: no thread t1 — pick a thread from the list' } }],
    },
    {
      id: 'artifacts-populated',
      label: 'Three days of a thread: a busy day with hour dividers, a before/after pair, a page, a file and a named image',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [answer(thread, 1), readImage],
    },
    { id: 'artifacts-phone', label: 'The same thread on a phone', state: 'phone', viewport: 'phone', fixtures: [answer(thread, 1), readImage] },
    {
      id: 'artifacts-populated-all',
      label: 'All media: three threads, with the thread filter',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        answer(
          [...others, ...thread].toSorted((left, right) => right.at - left.at),
          3,
        ),
        readImage,
      ],
    },
    {
      id: 'artifacts-card-page',
      label: 'The card under an artifacts.put tool row: a stored page in its sandboxed frame',
      state: 'populated',
      viewport: 'desktop',
      fixtures: cardFixtures({ mediaType: 'text/html', name: 'release-plan.html', text: releasePage }),
    },
    {
      id: 'artifacts-card-diagram',
      label: 'The card under an artifacts.put tool row: a stored Mermaid diagram',
      state: 'populated',
      viewport: 'desktop',
      fixtures: cardFixtures({ mediaType: 'text/vnd.mermaid', name: null, text: releaseDiagram }),
    },
    {
      id: 'artifacts-card-phone',
      label: 'The page card on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: cardFixtures({ mediaType: 'text/html', name: 'release-plan.html', text: releasePage }),
    },
    {
      id: 'artifacts-card-errors',
      label: 'A page card whose page reported 2 different errors today, with Tell the agent',
      state: 'populated',
      viewport: 'desktop',
      fixtures: tripCard,
    },
    { id: 'artifacts-card-errors-phone', label: 'The page errors line on a phone', state: 'phone', viewport: 'phone', fixtures: tripCard },
    { id: 'artifacts-files-one', label: 'One delivered file under an artifacts.deliver tool row', state: 'populated', viewport: 'desktop', fixtures: [] },
    { id: 'artifacts-files-many', label: 'Six delivered files: four rows, the rest behind Show 2 more', state: 'populated', viewport: 'desktop', fixtures: [] },
    { id: 'artifacts-files-phone', label: 'Six delivered files on a phone', state: 'phone', viewport: 'phone', fixtures: [] },
    { id: 'artifacts-preview-readme', label: 'The File preview panel on a README', state: 'populated', viewport: 'desktop', fixtures: [readmeFile] },
    {
      id: 'artifacts-preview-none',
      label: 'The File preview panel on a file nothing previews',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [storedFile({ mediaType: 'application/zip', name: 'header-screens.zip', size: 2_840_000, text: null })],
    },
    { id: 'artifacts-preview-phone', label: 'The README on a phone', state: 'phone', viewport: 'phone', fixtures: [readmeFile] },
    { id: 'artifacts-preview-table', label: 'A CSV file as a table', state: 'populated', viewport: 'desktop', fixtures: [pricesFile] },
    { id: 'artifacts-preview-table-phone', label: 'The CSV table on a phone', state: 'phone', viewport: 'phone', fixtures: [pricesFile] },
    { id: 'artifacts-block-table', label: 'A csv code block of an answer as a table', state: 'populated', viewport: 'desktop', fixtures: [] },
    { id: 'artifacts-block-phone', label: 'The csv code block on a phone', state: 'phone', viewport: 'phone', fixtures: [] },
    {
      id: 'artifacts-preview-error',
      label: 'The file was deleted',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'artifacts.get', reply: { ok: false, error: 'ArtifactNotFound: this file is no longer stored' } }],
    },
  ],
})
