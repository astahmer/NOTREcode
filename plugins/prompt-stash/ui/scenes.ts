import { defineScenes } from '@notrecode/ui-scenes/contracts'

/** Prompt history (`src/ui/history.ts`) above the message box: read, refused, without a prompt, and with some, on a desktop and on a phone. */

const at = 1_796_490_000_000
const minute = 60_000

const page = (prompts: ReadonlyArray<{ readonly text: string; readonly title: string; readonly minutes: number }>) => ({
  operation: 'prompts.history',
  reply: {
    ok: true as const,
    output: {
      prompts: prompts.map(({ text, title, minutes }, index) => ({ id: `m-${index}`, thread: `t-${index}`, title, text, at: at - minutes * minute })),
      next: null,
    },
  },
})

const written = page([
  { text: 'Continue', title: 'Fix the login redirect', minutes: 4 },
  { text: 'Review the diff before merging.\n\nCheck the edge cases a test would catch.', title: 'Release 2.4', minutes: 90 },
  {
    text: 'The upload loses the file when the connection drops half way. Retry it with a queue, keep the progress bar where it was, and say so when the third try fails instead of spinning for ever.',
    title: 'Uploads that survive a dropped connection on a train, a lift and a bad hotel network',
    minutes: 60 * 26,
  },
  { text: 'Write the release notes from the last tag', title: 'Release 2.4', minutes: 60 * 24 * 9 },
])

export default defineScenes({
  plugin: 'prompt-stash',
  scenes: [
    { id: 'prompt-stash-history-loading', label: 'The past prompts are still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'prompt-stash-history-error',
      label: 'The past prompts could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'prompts.history', reply: { ok: false, error: 'PromptStorageFailure: your threads could not be read' } }],
    },
    { id: 'prompt-stash-history-empty', label: 'A person who sent nothing yet', state: 'empty', viewport: 'desktop', fixtures: [page([])] },
    { id: 'prompt-stash-history-populated', label: 'Past prompts of three threads', state: 'populated', viewport: 'desktop', fixtures: [written] },
    { id: 'prompt-stash-history-phone', label: 'The same prompts on a phone', state: 'phone', viewport: 'phone', fixtures: [written] },
  ],
})
