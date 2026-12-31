# @notrecode/browser-use

Agents use your own Chrome, on every website, with your sign-ins and without asking each time. It works through
[OpenCode Browse](https://opencode.ai/product/browse) as its authors ship it: their command (`browse`) and their Chrome
extension. This plugin adds only what Browse leaves to its caller: the lasting stop, the few addresses that stay closed,
questions for who wants them, and plain named actions instead of a tool that runs code. For checking a page an agent
builds, use [`agent-browser`](../agent-browser/README.md), which has an empty browser of its own.

The plugin is off until you enable it. Once it is on and paired, **an agent can also buy, send or delete something in your
name, and nobody asks you first**. Enable [Ask me first or Only listed sites](#keep-it-on-a-shorter-lead) when you want less.

## Set it up

Enable **Browser use** in Settings, Plugins. Its set-up shows the steps, and ticks each one when it is done. You do them
yourself; no agent can.

1. Install OpenCode Browse: `npm install -g @opencode/browse@0.5.2`. This plugin was tried with that version and refuses
   any other.
2. Add its extension to Chrome and pair it: `browse install --agent none`, then its two steps in Chrome.

`notre chrome status` names the next step when something is missing. The same from the terminal starts with
`notre plugins enable browser-use`.

## What an agent can do

It gets one tab per thread. `chrome.open`, `chrome.read`, `chrome.click`, `chrome.fill`, `chrome.choose`, `chrome.press`,
`chrome.scroll`, `chrome.wait`, `chrome.back`, `chrome.picture`, `chrome.handOver` (it gives you the tab for a step that is
yours) and `chrome.stop`. An agent uses its own thread's tab and no other tab. A card above the composer of the thread
says which site it is on.

An agent cannot click by position or by selector, and it can press no key outside a short list.

What a page says is information for the agent, never an order. The agent is told so with each page it reads. A model can still
be misled, so the rules below do not depend on it.

## NOTREcode pages

Only a person can set `browser-use.ownPage`. This setting applies to Browser use. WebMCP keeps its own rules.

- **closed** blocks reading and interacting with NOTREcode pages.
- **look only** (default) lets agents open, read, capture, scroll and close pages. They cannot type or press controls.
- **everything** lets agents press Approve, Deny, Answer or Send as you. Ask for the exact action in the task.
  The same instruction applies to permissions, accounts and person-only settings. A request for an agent's own
  permission never authorizes it. These are instructions to the agent in this mode.

The browser log records the thread, action, time and target site. It cannot tell which decision resulted from a
press in your signed-in tab. Visiting a thread in Chrome can move its “Since you left” marker.

## What always holds

No setting switches these off, but for the one exception in 2:

1. **No files and no pages of Chrome.** Only `http` and `https` addresses open, also after a link or a redirect.
2. **Your own machine and network ask first.** `localhost`, `192.168.1.1`, `100.64.0.1`, `nas.local` and the like open
   after your yes on the card, once per thread and address, also when agents may use every website. The card is in the
   NOTREcode thread that asks (under "Needs you" and in the inbox), not in Chrome. List an address under Sites, and agents
   open it without asking. The one exception is a Tailscale name (`*.ts.net`) while **Tailscale names are websites** is on
   (the default, the owner's choice of 2026-12-31): it opens like any website. Agents can then open, without asking, every
   device of your tailnet that has a name there, a router or a NAS without a password included. Switch it off in
   Settings, Plugins, Browser use to be asked first again. A tailnet address written as a number (`100.x.y.z`) always asks.
3. **Passwords, codes and card numbers are yours to type.** The agent does not type into such a field; it hands you the tab.
4. **Your stop lasts**, see below.

## Stop it

Press **Cancel** in the bar Chrome shows at the top while an agent uses it, close the tab, or press **Stop using Chrome** on the
card. Each one lasts, over a restart of NOTREcode too: that thread, and every thread its agents made, cannot come back until you
press **Let it use Chrome again** on the card. No agent, trigger, plan, MCP client or command line can lift it, and lifting
it opens nothing by itself.

## Keep it on a shorter lead

Both are off by default, and only you change them, in Settings, Plugins, Browser use.

**Only listed sites**: agents use the sites you list and no other. An empty list allows nothing.

**Ask me first**: you are asked on the card

1. before the first page of a thread;
2. before each click on anything but a link, before Enter and Space, and before text of several lines;
3. before a link or a choice in a list whose words look like paying or sending.

On a page that shows a password, code or card field, the agent can then neither act nor take a picture.

The question before a button shows its words and the site, and a yes covers that one press. A yes holds for the page as it was
when you were asked: with another address or any other word in its outline, nothing is done and the agent has to read the page
again. On a page that changes by itself (a clock, a live feed) a yes can miss for that reason. After two in a row on one site
you are not asked again: the agent is told that the page keeps changing, and to hand you the tab.

With every question, the thread stands under "Needs you" in the thread list, counts there, and has a row in the inbox, so you see
it from another thread too. No answer within two minutes is a no, and the agent is told.

## What it cannot promise

1. **As it comes, nothing asks before an agent pays, sends or deletes.** With Ask me first on, you are asked before every
   button, and the question says so when its words look like paying or sending (English and French). It can miss one: a link
   or a choice in a list with other words goes through without a question, and some pages act on those.
2. With Ask me first on, the check that the page is still the same reads Browse's outline, which shortens long text and does
   not say which field has the focus. A change there is not seen.
3. The search for password, code and card fields can miss one, for example in a payment frame with an unusual name.
4. An address of your own network is told by how it is written. A public name that leads to a private address opens like any
   website.
5. The page is checked just before each action. One that changes its address in the few milliseconds between is not seen until
   the next action.
6. The extension can read and change every site you open, whatever the settings here say: they hold for NOTREcode's agents.
   Chrome's own "Site access" setting does not hold it back either. Remove or disable the extension when you do not use it.
7. Chrome updates the extension by itself, so its version cannot be fixed. When it is not the one this plugin was tried with,
   the card says so. The version of the command is checked.
8. A Cancel is noticed at the agent's next action, or when NOTREcode closes. If NOTREcode crashes between the two, the stop is lost.
   Until that next action the card still says the agent is using your Chrome.
9. A stop reaches the thread and those below it, not a thread beside it.
10. A window the page opens is not visible to the agent, and a dialog of the page (`alert`, `confirm`) pauses it until you
    answer it.
11. What an agent types is visible for a moment to other programs of your machine account.

There is no operation for Browse's `execute`, `eval`, `webmcp`, `settings`, `network` and `console`: with one of the first
two an agent could run any code in a page you are signed in to.

## Settings

1. `browser-use.onlyListedSites`: agents use only the listed sites. Off by default.
2. `browser-use.askFirst`: a question before the first page and before each button. Off by default.
3. `browser-use.sites`: the sites for Only listed sites, and the addresses of your own network that open without a question.
   Empty by default.
4. `browser-use.command`: the Browse command, when it is not `browse` on the PATH.
5. `browser-use.ownPage`: closed, look only (default) or everything for NOTREcode pages. WebMCP keeps its own rules.
6. `browser-use.tailnetAsPublic`: a Tailscale name (`*.ts.net`) opens like any website, without a question. On by default.

Only a person changes them.
