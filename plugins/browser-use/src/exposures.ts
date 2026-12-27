import type { Exposure, ToolExposure } from '@notrecode/runtime-contracts/exposure'

/** The thread argument falls back to the thread of the agent turn the command runs in. */
const threadArgument = { field: 'threadId', env: 'NOTRE_THREAD_ID' }

/** The command `notre chrome <verb>` and what it prints. The operation id stays spelled out in each entry: the exposure audit reads the source. */
const shown = (verb: string, lines: ReadonlyArray<string>, also: ReadonlyArray<string> = []): Pick<ToolExposure, 'cli' | 'render'> => ({
  cli: { capabilities: [], path: ['chrome', verb], positional: [threadArgument, ...also] },
  render: { _tag: 'Text', lines: [...lines] },
})

/** Every action on every channel from one declaration: agent tool, MCP tool, `notre chrome …` and palette. */
export const chromeExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'chrome.status',
    cli: { capabilities: [], path: ['chrome', 'status'] },
    render: {
      _tag: 'Text',
      lines: [
        'ready: {ready}',
        '{next}',
        'only listed sites: {onlyListed}',
        'agents ask first: {askFirst}',
        { each: 'sites', lines: ['{.}'], empty: 'no site listed' },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'chrome.session',
    ...shown('session', ['{session._tag}  {session.question}{session.reason}{session.site}  {session.warning}  {session.detail}  {session.scope}']),
  },
  { _tag: 'Tool', operation: 'chrome.answer', ...shown('answer', ['answered in {threadId}'], ['id', 'answer']) },
  { _tag: 'Tool', operation: 'chrome.goOn', ...shown('go-on', ['the agent of {threadId} may use Chrome again']) },
  { _tag: 'Tool', operation: 'chrome.open', ...shown('open', ['opened in {threadId}'], ['url']) },
  { _tag: 'Tool', operation: 'chrome.read', ...shown('read', ['{title}', '{url}', '{outline}']) },
  { _tag: 'Tool', operation: 'chrome.click', ...shown('click', ['clicked in {threadId}'], ['ref']) },
  { _tag: 'Tool', operation: 'chrome.fill', ...shown('fill', ['filled in {threadId}'], ['ref', 'value']) },
  { _tag: 'Tool', operation: 'chrome.choose', ...shown('choose', ['chosen in {threadId}'], ['ref', 'value']) },
  { _tag: 'Tool', operation: 'chrome.press', ...shown('press', ['pressed in {threadId}'], ['key']) },
  { _tag: 'Tool', operation: 'chrome.scroll', ...shown('scroll', ['scrolled in {threadId}'], ['by']) },
  { _tag: 'Tool', operation: 'chrome.wait', ...shown('wait', ['shown: {found}'], ['text']) },
  { _tag: 'Tool', operation: 'chrome.back', ...shown('back', ['went back in {threadId}']) },
  { _tag: 'Tool', operation: 'chrome.picture', ...shown('picture', ['{base64|head:40}… (PNG, base64)']) },
  { _tag: 'Tool', operation: 'chrome.handOver', ...shown('hand-over', ['given back in {threadId}'], ['reason']) },
  { _tag: 'Tool', operation: 'chrome.stop', ...shown('stop', ['stopped in {threadId}']) },
  { _tag: 'Internal', operation: 'chrome.watch', reason: 'subscription: the thread card follows it; chrome.session is the exposed read' },
]
