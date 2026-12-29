import { defineScenes, type SceneReply } from '@notrecode/ui-scenes/contracts'
import { sceneDraft } from '../src/scene-draft.ts'

/** The one file list every scene answers the drawer's `fs.mentions` read with. Invented paths only. */
const fileList: SceneReply = { ok: true, output: { paths: [sceneDraft.file, 'billing/invoices.ts', 'billing/tax.ts'], total: 3, truncated: false } }

/**
 * The files drawer above the composer (`plugins/draft-names/src/ui/draft-drawer.ts`) as it asks about a named file: the
 * composer's editor and the drawer's host, in one card. The island reads only `fs.mentions`, so only that is answered.
 */
export default defineScenes({
  plugin: 'draft-names',
  scenes: [
    {
      id: 'draft-names-empty',
      label: 'A draft that names no file asks nothing',
      state: 'empty',
      viewport: 'desktop',
      // No file of the draft matches a path in the checkout, so the drawer has no question to show; the draft stays as written.
      fixtures: [{ operation: 'fs.mentions', reply: { ok: true, output: { paths: [], total: 0, truncated: false } } }],
    },
    {
      id: 'draft-names-loading',
      label: 'The file list is still being read: the drawer waits for it',
      state: 'loading',
      viewport: 'desktop',
      // The drawer shows its question only once the file list has arrived, so the scene has no reply to answer.
      fixtures: [],
    },
    {
      id: 'draft-names-error',
      label: 'A file list that cannot be read asks nothing',
      state: 'error',
      viewport: 'desktop',
      // Without a file list the drawer has nothing to ask, so the draft stays as written.
      fixtures: [{ operation: 'fs.mentions', reply: { ok: false, error: 'the file list could not be read' } }],
    },
    {
      id: 'draft-names-populated',
      label: 'A named file asks which one is meant',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'fs.mentions', reply: fileList }],
    },
    {
      id: 'draft-names-phone',
      label: 'A named file asks which one is meant',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'fs.mentions', reply: fileList }],
    },
  ],
})
