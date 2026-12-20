import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import { faceFixtures } from '../../../tooling/ui-scenes/faces.ts'
import type { Comment, ThreadComments } from '../src/contracts.ts'

/**
 * Comment beside a message (`plugins/comments/src/ui/message.ts`), opened: a commenter on a message nobody discussed yet,
 * the watch still in flight, a refused watch (the island draws nothing, as the page does), and two discussions — one open
 * with a reply and an @mention, one resolved — on a desktop and on a phone, read by Sam, the owner: his edited reply offers
 * Edit, and every comment Quote. The commenter's Comment bar has two scenes of its own. Lee and Sam wear their profile
 * pictures in the discussions (M37), read as the running page reads them.
 */

const at = 1_796_490_000_000

const author = (id: string, name: string) => ({ id, kind: 'human' as const, installation: null, name })

const lee = author('guest:inv:1', 'Lee')
const sam = author('local', 'Sam')

const anchor = { kind: 'message' as const, id: 'm1', excerpt: 'Retry the upload with a queue, so a dropped connection no longer loses the file.', rev: '' }

const comment = (id: string, over: Partial<Comment>): Comment => ({
  id,
  thread: 't1',
  anchor,
  anchorState: 'current',
  parent: null,
  author: lee,
  text: '',
  createdAt: at - 3_600_000,
  editedAt: null,
  resolvedAt: null,
  resolvedBy: null,
  ...over,
})

const discussed: ThreadComments = {
  thread: 't1',
  canComment: true,
  editable: ['c2'],
  canSend: true,
  comments: [
    comment('c1', { text: '@Sam should the queue keep the file on disk, or only its path?', createdAt: at - 3_600_000 }),
    comment('c2', {
      parent: 'c1',
      author: sam,
      text: 'Only the path: the workspace already holds the file.',
      createdAt: at - 1_800_000,
      editedAt: at - 1_500_000,
    }),
    comment('c3', { text: 'The retry count belongs in settings.', createdAt: at - 7_200_000, resolvedAt: at - 600_000, resolvedBy: sam }),
  ],
}

/** Lee's and Sam's pictures: both are people of this installation, a guest and its owner. */
const faces = faceFixtures([
  { id: lee.id, installation: null, name: lee.name },
  { id: sam.id, installation: null, name: sam.name },
])

const watch = (output: ThreadComments) => ({ operation: 'comments.watch', reply: { ok: true as const, output } })

export default defineScenes({
  plugin: 'comments',
  scenes: [
    {
      id: 'comments-empty',
      label: 'A commenter opens Comment on a message nobody discussed yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [watch({ thread: 't1', canComment: true, editable: [], canSend: false, comments: [] })],
    },
    { id: 'comments-loading', label: 'The comments are still being read: no button yet', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'comments-error',
      label: 'The comments could not be read: the message shows no button',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'comments.watch', reply: { ok: false, error: 'CommentStorageFailure: comments could not be read: database is locked' } }],
    },
    {
      id: 'comments-populated',
      label: 'One open discussion with a reply and an @mention, one resolved',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [watch(discussed), ...faces],
    },
    { id: 'comments-phone', label: 'The same discussions in a sheet on a phone', state: 'phone', viewport: 'phone', fixtures: [watch(discussed), ...faces] },
    // The commenter's Comment bar (multiplayer M8, `plugins/comments/src/ui/bar.ts`): it reads nothing until a send.
    { id: 'comments-bar', label: 'A commenter’s Comment bar in the composer’s place', state: 'populated', viewport: 'desktop', fixtures: [] },
    { id: 'comments-bar-phone', label: 'The Comment bar on a phone', state: 'phone', viewport: 'phone', fixtures: [] },
  ],
})
