import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { ChromeSession } from '../src/contracts.ts'

/**
 * The card above the composer while a thread uses the owner's own Chrome (`src/ui/session-card.ts`): the first
 * question, one about the owner's own network and one about a button on a phone, the agent at work, the tab in the owner's hands, and a lasting stop.
 */
const session = (shown: ChromeSession) => [{ operation: 'chrome.session', reply: { ok: true as const, output: { session: shown } } }]

export default defineScenes({
  plugin: 'browser-use',
  scenes: [
    {
      id: 'browser-use-empty',
      label: 'A thread that never used Chrome',
      state: 'empty',
      viewport: 'desktop',
      drawsNothing: 'a thread that does not use Chrome shows no card',
      fixtures: session({ _tag: 'None' }),
    },
    {
      id: 'browser-use-loading',
      label: 'The thread’s use of Chrome is still being read',
      state: 'loading',
      viewport: 'desktop',
      drawsNothing: 'the card waits for what the agent does',
      fixtures: [],
    },
    {
      id: 'browser-use-error',
      label: 'The thread’s use of Chrome could not be read',
      state: 'error',
      viewport: 'desktop',
      drawsNothing: 'with no known use of Chrome there is nothing to stop',
      fixtures: [{ operation: 'chrome.session', reply: { ok: false, error: 'the server did not answer' } }],
    },
    {
      id: 'browser-use-first-question',
      label: 'The agent asks to use Chrome',
      state: 'populated',
      viewport: 'desktop',
      fixtures: session({
        _tag: 'Asking',
        id: 1,
        question: 'Let the agent use your Chrome on shop.example?',
        warning: '',
        detail: 'For “Order the spare parts”, signed in as you, starting at https://shop.example/cart',
        scope: 'Yes covers every website in this thread until you stop it. You are asked again before it presses any button.',
        yes: 'Yes, allow',
        begins: true,
      }),
    },
    {
      id: 'browser-use-own-network-phone',
      label: 'The agent asks to open an address of the owner’s own network',
      state: 'populated',
      viewport: 'phone',
      fixtures: session({
        _tag: 'Asking',
        id: 1,
        question: 'Let the agent open 192.168.1.1, on this computer or your own network?',
        warning: 'Pages there can control devices and programs, often without a password.',
        detail: '',
        scope: 'Yes covers this address in this thread until you stop it.',
        yes: 'Yes, allow',
        begins: false,
      }),
    },
    {
      id: 'browser-use-button-phone',
      label: 'The agent asks before a button',
      state: 'populated',
      viewport: 'phone',
      fixtures: session({
        _tag: 'Asking',
        id: 2,
        question: 'Press the button “Place order” on shop.example?',
        warning: 'It looks like it pays or sends something in your name.',
        detail: '',
        scope: 'Yes covers this one press only.',
        yes: 'Yes, press once',
        begins: false,
      }),
    },
    {
      id: 'browser-use-acting',
      label: 'The agent uses Chrome',
      state: 'populated',
      viewport: 'desktop',
      fixtures: session({ _tag: 'Acting', site: 'shop.example', note: '' }),
    },
    {
      id: 'browser-use-handed-over',
      label: 'The tab is the owner’s for one step',
      state: 'populated',
      viewport: 'desktop',
      fixtures: session({ _tag: 'HandedOver', reason: 'Sign in to the shop.' }),
    },
    {
      id: 'browser-use-stopped',
      label: 'Stopped by the button on the card',
      state: 'populated',
      viewport: 'desktop',
      fixtures: session({ _tag: 'Ended', reason: 'you stopped it' }),
    },
    {
      id: 'browser-use-stopped-phone',
      label: 'Stopped by Cancel in Chrome',
      state: 'populated',
      viewport: 'phone',
      fixtures: session({ _tag: 'Ended', reason: 'you pressed Cancel in Chrome' }),
    },
  ],
})
