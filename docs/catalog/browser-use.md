---
readme: plugins/browser-use/README.md
---

Your own Chrome, for agents, through the OpenCode Browse extension: any website, in a tab of their own, with your sign-ins and without asking each time. An agent can then also buy, send or delete in your name. One press stops it until you say go on, and two settings make it ask first or keep it to the sites you list.

## Use cases

1. **Get something from a site that knows you**: ask an agent to sum up the reviews that wait for you on GitHub. It opens a tab of its own and reads it, signed in as you.
2. **Get a chore done**: it fills the form and sends it. Switch on Ask me first when the button that sends should wait for your yes.
3. **Do the private step**: passwords, codes and card numbers are yours to type. The agent gives you the tab, and goes on when you press Continue.
4. **Stop it**: press Cancel in Chrome's bar, or Stop using Chrome on the card. The agent cannot come back until you press Let it use Chrome again.

## Key settings

1. `browser-use.askFirst`: a question before the first page of a thread and before each button. Off by default.
2. `browser-use.onlyListedSites`: agents use only the sites in `browser-use.sites`, each as `https://example.com`. Off by default.
3. `browser-use.command`: the Browse command, when it is not `browse` on the PATH.
