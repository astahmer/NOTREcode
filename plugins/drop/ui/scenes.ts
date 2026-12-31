import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Drops panel's scenes (`plugins/drop/src/ui/drop.ts`): what `drop.list` answers to a person whose laptop sent a
 * release note, whose phone sent a sealed token and whose peer installation sent a build log. `drop.keys.register` answers
 * the key this browser registers on open; `drop.watch` is a stream, which a scene leaves silent. The screenshot the laptop
 * sent is a picture, so its row draws a thumbnail: `artifacts.get` answers its stored bytes, a small PNG.
 */

const day = 86_400_000
const at = 1_767_225_600_000

const drop = (fields: {
  readonly id: string
  readonly from: string
  readonly kind: 'text' | 'file' | 'secret'
  readonly name: string | null
  readonly size: number
  readonly picture?: string
}) => ({
  id: fields.id,
  from: fields.from,
  kind: fields.kind,
  name: fields.name,
  size: fields.size,
  to: 'owner',
  risky: false,
  mediaType: fields.picture === undefined ? null : 'image/png',
  artifact: fields.picture ?? null,
  note: null,
  thread: null,
  status: 'delivered',
  createdAt: at,
  expiresAt: at + day,
  viewOnce: fields.kind === 'secret',
})

const screenshot = 'sha256:5c3e0a8f1b2d4c6e8a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f'

/** A 160×100 PNG of a window: what the screenshot's thumbnail draws. */
const screenshotBytes =
  'iVBORw0KGgoAAAANSUhEUgAAAKAAAABkBAMAAADzmCa8AAAAMFBMVEUvb97c6PudvPD/0WZMf9Xwym+Psu44c9msqpbRu4HL3Ph2kbXWvn6hpZ2YoaKdo59/WBFPAAAACXBIWXMAAAsTAAALEwEAmpwYAAABJ0lEQVRYw+3WPw4BQRTH8S0E7TaKLRUuMJnERoKG6EeiRVxBIf5EQiPRKWidQeEAW9ArHEVrC3/2qXb3/SIT3vcAn+xkZ96M40iS9ENl9y4zr0vAnsuuQMA9H/QI6AISUEAuCN/Y8KMHHw6SZEPNYvwGccB+ArAUBywmScDv/BT4tpFk2qTYQP1UYAl09OIcwj8E4T8Fvm1SNl4bfT7ivJZRYXqJ8qbq0RXjZYIn6NchYEO9akM+0LxBjfjEiYp0AoCXKFgFrDjqIdacJ6Cas8EhBTts8EDBChtcULDMBgMK+mzQUFCzQfWRfSB8yfCfAt828I0NP3rw4UDHl6qDB2wNMLFHUXBr4yUFv0ad3AZ80Tuz56Jvtj6Wwufcyugd8DknSZI13QEdoxVLzPX0tQAAAABJRU5ErkJggg=='

const inbox = [
  drop({ id: 'drp_4d5e6f7g8h9a2b3c', from: 'MacBook', kind: 'file', name: 'login-screen.png', size: 433, picture: screenshot }),
  drop({ id: 'drp_1a2b3c4d5e6f7g8h', from: 'MacBook', kind: 'file', name: 'release-notes.md', size: 2_048 }),
  drop({ id: 'drp_2b3c4d5e6f7g8h9a', from: 'Pixel 9', kind: 'secret', name: null, size: 0 }),
  drop({ id: 'drp_3c4d5e6f7g8h9a2b', from: 'build-box', kind: 'file', name: 'build-2026-12-06.log', size: 184_320 }),
]

const key = {
  operation: 'drop.keys.register',
  reply: { ok: true as const, output: { participant: 'owner', key: 'c2NlbmUta2V5LWZvci10aGUtZHJvcC1wYW5lbA', registeredAt: at } },
}
/** Where a dropped file can go (`drop.targets`): the owner's laptop, online, and a peer installation that is not. */
const targets = {
  operation: 'drop.targets',
  reply: {
    ok: true as const,
    output: {
      targets: [
        { target: { kind: 'device', deviceId: 'dev_macbook' }, label: 'MacBook', online: true, secretCapable: true },
        {
          target: { kind: 'peer', installation: 'did:key:z6MkhqYWyttFkKKoCiFn718qpMzfEmnMrQKgtppHrFnw3dQP' },
          label: 'build-box',
          online: false,
          secretCapable: false,
        },
      ],
    },
  },
}
/** The screenshot's thumbnail (`include: "thumbnail"`), which its row reads; the PNG is small enough to be its own. */
const stored = {
  operation: 'artifacts.get',
  reply: {
    ok: true as const,
    output: {
      artifact: {
        id: screenshot,
        uri: `artifact:${screenshot}`,
        mediaType: 'image/png',
        size: 433,
        name: 'login-screen.png',
        createdAt: at,
        createdBy: { id: 'owner', kind: 'human' },
        thread: null,
        pinned: false,
        expiresAt: at + day,
      },
      handle: { token: 'scene', path: `/artifacts/${screenshot}?token=scene`, expiresAt: at + day },
      text: null,
      truncated: false,
      base64: screenshotBytes,
      thumbnail: { mediaType: 'image/png', width: 256, height: 160, hint: null },
    },
  },
}
const listed = (drops: ReadonlyArray<ReturnType<typeof drop>>) => ({ operation: 'drop.list', reply: { ok: true as const, output: { drops } } })

export default defineScenes({
  plugin: 'drop',
  scenes: [
    { id: 'drop-empty', label: 'Nothing arrived yet', state: 'empty', viewport: 'desktop', fixtures: [listed([]), key] },
    { id: 'drop-loading', label: 'Reading the drops', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'drop-error',
      label: 'The drop store is locked',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'drop.list', reply: { ok: false, error: 'DropFailure: the drop store is locked; run notre doctor' } }, key],
    },
    {
      id: 'drop-populated',
      label: 'A screenshot, a file, a sealed secret and a build log from another installation arrived',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [listed(inbox), key, targets, stored],
    },
    { id: 'drop-phone', label: 'The same on a phone', state: 'phone', viewport: 'phone', fixtures: [listed(inbox), key, targets, stored] },
  ],
})
