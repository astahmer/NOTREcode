import type { KitEntry } from './kit.ts'
import { Notice } from './notice.ts'

export const noticeKit: KitEntry = {
  id: 'notice',
  title: 'Notice',
  group: 'Feedback',
  source: "import { Notice } from '@notrecode/web-plugin/notice'",
  covers: ['@notrecode/web-plugin/notice'],
  description:
    'A warning or error that says what to do, with the button that does it (owner rule: never the instruction alone). Notice.hintActions reads a hint’s `notre config set`, `notre plugins enable`, `notre serve --restart` and `set plugins.builtin.…` steps; Notice.run takes one through its operation.',
  keywords: ['warning', 'error', 'alert', 'callout', 'fix', 'action', 'hint', 'remedy'],
  props: [
    { name: 'tone', type: "'warning' | 'danger'", description: 'Danger is announced as an alert, a warning as a status.' },
    { name: 'text', type: 'string', description: 'What is wrong, one line; backticks are code.' },
    { name: 'actions', type: 'ReadonlyArray<NoticeAction<M>>', description: 'The steps that fix it: one primary, the rest secondary.' },
    { name: 'busy', type: 'boolean', description: 'A step is running: every button is disabled, the running one shows its busyLabel.' },
    { name: 'marker', type: 'string', description: 'The data-notice value tests find it by.' },
  ],
  usage:
    "Notice.view(h, { tone: 'warning', marker: 'insecure-origin', text: 'Plain HTTP: the sign-in link travels in the clear.', actions: [{ label: 'Use Tailscale HTTPS', onPress: msg, primary: true }] })",
  examples: [
    {
      id: 'warning',
      label: 'Warning with its fix',
      states: ['default', 'variant'],
      code: "Notice.view(h, { tone: 'warning', marker: 'insecure-origin', text: 'Plain HTTP: the sign-in link travels in the clear.', actions: [{ label: 'Use Tailscale HTTPS', onPress: msg, primary: true }] })",
      render: (h, act) =>
        Notice.view(h, {
          tone: 'warning',
          marker: 'kit-warning',
          text: 'Plain HTTP: the sign-in link travels in the clear.',
          actions: [{ label: 'Use Tailscale HTTPS', onPress: act('Use Tailscale HTTPS'), primary: true }],
        }),
    },
    {
      id: 'from-hint',
      label: 'Danger, its buttons read from a server hint',
      states: ['error'],
      code: "Notice.view(h, { tone: 'danger', marker: 'hint', text: hint, actions: Notice.hintActions(hint).map(step => ({ label: Notice.label(step), onPress: Ran({ step }) })) })",
      render: (h, act) => {
        const hint = 'Search needs a key: `notre plugins enable web-search`, then `notre config set web-search.provider "brave"`.'
        return Notice.view(h, {
          tone: 'danger',
          marker: 'kit-hint',
          text: hint,
          actions: Notice.hintActions(hint).map((step, index) => ({ label: Notice.label(step), onPress: act(Notice.label(step)), primary: index === 0 })),
        })
      },
    },
    {
      id: 'busy',
      label: 'Running its step',
      states: ['loading'],
      code: "Notice.view(h, { tone: 'warning', marker: 'insecure-origin', busy: true, text, actions: [{ label: 'Use Tailscale HTTPS', busyLabel: 'Turning on…', onPress: msg, primary: true }] })",
      render: (h, act) =>
        Notice.view(h, {
          tone: 'warning',
          marker: 'kit-busy',
          busy: true,
          text: 'Plain HTTP: the sign-in link travels in the clear.',
          actions: [{ label: 'Use Tailscale HTTPS', busyLabel: 'Turning on…', onPress: act('Use Tailscale HTTPS'), primary: true }],
        }),
    },
  ],
}
