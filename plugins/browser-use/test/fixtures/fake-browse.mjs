// oxlint-disable-next-line no-restricted-imports -- a stand-in program: its process has no Effect runtime
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

/**
 * A stand-in for the `browse` command: it answers what OpenCode Browse 0.5.2 printed for the same call on a real Chrome.
 * `state.json` in the folder it is given is the page and what the person did in Chrome; `calls.jsonl` is what it ran.
 */
const [folder, name, ...rest] = process.argv.slice(2)
const file = `${folder}/state.json`
const state = JSON.parse(readFileSync(file, 'utf8'))
const save = change => writeFileSync(file, JSON.stringify({ ...state, ...change }))
const say = (text, code = 0) => {
  process.stdout.write(`${typeof text === 'string' ? text : JSON.stringify(text)}\n`)
  process.exit(code)
}

if (name === 'version') say(state.version)
// What 0.5.2 prints while nothing of it runs, read from the real program: no `connected`, no `extension`.
if (name === 'status' && state.relay === null)
  say({ relay: { running: false, endpoint: 'http://127.0.0.1:1' }, setup: { installed: false, version: state.version, mcp: null, agents: [] } })
if (name === 'status') say({ connected: state.connected, relay: { version: state.relay }, extension: { version: state.extension } })

const input = JSON.parse(rest[rest.indexOf('--json') + 1])
appendFileSync(`${folder}/calls.jsonl`, `${JSON.stringify({ name, input })}\n`)

if (name === 'tabs' && input.action === 'new') {
  save({ tab: input.id, url: input.url })
  say({ tab: 7, url: input.url, title: state.title, id: input.id, group: input.group, allowedOrigins: input.allowedOrigins })
}
if (name === 'tabs' && input.action === 'list')
  say({ tabs: state.tab === null || state.gone !== null ? [] : [{ tab: 7, url: state.url, title: state.title, id: state.tab }] })
if (name === 'tabs' && input.group !== undefined) say({ closed: [7] })

// Everything below works on the tab, and says so when the person ended it.
if (state.gone !== null)
  say(
    `\`${input.tab}\` is gone (${state.gone}). Open it again with tabs { action: "new", id: "${input.tab}", url }, or list the tabs you can use with tabs.`,
    1,
  )
if (state.during !== null && name === state.during.tool) say(state.during.says, 1)
if (name === 'tabs') {
  save({ gone: 'it was closed with the tabs tool' })
  say({ closed: [7] })
}
if (name === 'wait_for') {
  const { selector } = input
  const looksForOwnPage = selector?.includes('data-wb-root') === true
  // `>> nth=1` is there when the page has two of them.
  const found =
    selector === undefined
      ? state.outline.join('\n').includes(input.text)
      : looksForOwnPage
        ? state.ownPage === 'yes' || (state.ownPage === 'loading' && selector.includes('notrecode-served'))
        : state.privateFields > Number(/>> nth=(\d+)$/u.exec(selector)?.[1])
  if (found) say({ found: true })
  if (looksForOwnPage && state.ownPage === 'unknown') say('The page is paused.', 1)
  if (selector !== undefined && !looksForOwnPage && state.waitFails !== undefined) say(state.waitFails, 1)
  say(`Timed out after ${input.timeout} ms waiting for ${input.selector ?? input.text}`, 1)
}
if (name === 'snapshot') {
  if (input.within === undefined) say(state.outline.join('\n'))
  // As the real one: an outline of one element alone gives it a new number.
  say(`- button "One element" [ref=e99]`)
}
if (name === 'navigate' && input.url !== undefined) save({ url: input.url })
if (name === 'screenshot') {
  const out = rest[rest.indexOf('--output') + 1]
  writeFileSync(out, 'picture')
  say(`${out}\n{"width":1280,"height":720,"format":"png"}`)
}
if (name === 'handoff') say({ outcome: state.handoff, tab: 7 }, state.handoff === 'continued' ? 0 : 1)
say({ ok: true })
