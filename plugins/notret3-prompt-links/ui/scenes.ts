import { defineScenes, type SceneReply } from '@notrecode/ui-scenes/contracts'
import type { PromptLinkDraft } from '../src/contracts.ts'

/**
 * The prompt-link notice (`plugins/notret3-prompt-links/src/ui/landing.ts`) on the shell: a valid link with a note, the
 * resolved draft on a phone, a malformed link, the read in flight, and no link at all. The shell shows the notice in its
 * notices region; the draft is what the composer applier fills.
 */

const draft: PromptLinkDraft = {
  prompt: 'Fix the failing build',
  project: { path: '/dev/widget', name: 'widget' },
  model: { model: 'scripted/alt', provider: 'scripted', agent: '' },
  notes: [
    {
      code: 'model-unknown',
      message: 'No model acme/missing is available here, so the default model is used.',
      hint: '`notre models list` shows what can run; add an account with `notre setup`, or open the draft on the default model.',
    },
  ],
  hiddenCharacters: 0,
}

const opened = (value: PromptLinkDraft): SceneReply => ({ ok: true, output: value })

export default defineScenes({
  plugin: 'notret3-prompt-links',
  scenes: [
    {
      id: 'notret3-prompt-links-empty',
      label: 'No prompt link on the page: the notice draws nothing',
      state: 'empty',
      viewport: 'desktop',
      drawsNothing: 'A page opened without a prompt link has no notice to show.',
      fixtures: [],
    },
    {
      id: 'notret3-prompt-links-loading',
      label: 'The prompt link is being resolved',
      state: 'loading',
      viewport: 'desktop',
      drawsNothing: 'The notice waits for promptLinks.open before it draws.',
      fixtures: [],
    },
    {
      id: 'notret3-prompt-links-error',
      label: 'A malformed prompt link names what to fix',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'promptLinks.open', reply: { ok: false, error: 'PromptLinkInvalid' } }],
    },
    {
      id: 'notret3-prompt-links-populated',
      label: 'A resolved prompt link opens with a note for what it could not apply',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'promptLinks.open', reply: opened(draft) }],
    },
    {
      id: 'notret3-prompt-links-phone',
      label: 'The prompt-link notice on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'promptLinks.open', reply: opened(draft) }],
    },
  ],
})
