import type { Exposure } from '@notrecode/runtime-contracts/exposure'

const guardLine = '{id}\tr{revision}\t{reads|count} read(s)\t{clauses|count} clause(s)\t{objective|firstLine|head:60}'

const guardDetail = [
  'guard {id} · revision {revision} · created {createdAt|time}',
  '{objective}',
  { each: 'reads', lines: ['read {as}: [[{op}]][[the check receipt of thread {threadId}]][[{program} {args|join: } in {cwd}]][[GET {url}]]'] },
  '{clauses|count} clause(s)[[, satisfies {satisfies}]]',
]

/** Every guard operation offered as a tool (agents, MCP, `notre guards …`) with how it prints. */
export const guardExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: 'guards.list',
    cli: { capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [{ each: 'guards', lines: [guardLine], empty: 'no guards yet; `notre guards create` stores one.' }],
    },
  },
  { _tag: 'Tool', operation: 'guards.get', cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: guardDetail } },
  {
    _tag: 'Tool',
    operation: 'guards.eval',
    cli: { positional: ['id'], capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        'guard {guardId} r{revision}: {status} at {evaluatedAt|time}',
        { each: 'residual', lines: ['unmet: {.}'] },
        { each: 'unresolved', lines: ['unknown: {.}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'guards.review',
    cli: { positional: ['id'], capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        'guard {guardId} r{revision}: {objective|firstLine}',
        { each: 'words', lines: ['  {.}'] },
        { each: 'openFields', lines: ['open: {.}'] },
        'now {verdict.status} at {verdict.evaluatedAt|time}',
        { each: 'hits', lines: ['{holds} hold, {fails} fail, {unknown} unknown: {clause}'] },
        { each: 'passing', lines: ['passes: {.}'] },
        '[[boundary: {boundary}]]',
        '[[compiled by {compiled.model}: {compiled.trusted|yes:trusted}{compiled.trusted|no:not trusted}]]',
        'judge beside it: {shadow.agree} agree, {shadow.disagree} disagree',
        '[[propose: {proposal}]]',
      ],
    },
  },
  { _tag: 'Tool', operation: 'guards.create', render: { _tag: 'Text', lines: guardDetail } },
  {
    _tag: 'Tool',
    operation: 'guards.compile',
    cli: { positional: ['objective'] },
    render: {
      _tag: 'Text',
      lines: [
        'compiled guard {guard.id} r{guard.revision} with {model}: {trusted|yes:trusted}{trusted|no:not trusted}',
        { each: 'weakenings', lines: ['weaker: {.}'] },
        { each: 'fixtures', lines: ['{kind}: expected {expected}, got [[{got}]][[{problem}]] · {why}'] },
        { each: 'distrust', lines: ['distrust: {.}'] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: 'guards.approve',
    cli: { positional: ['id'] },
    render: { _tag: 'Text', lines: ['approved guard {id} r{revision} · {hash}', { each: 'commands', lines: ['run {.}'] }] },
  },
  { _tag: 'Tool', operation: 'guards.revise', cli: { positional: ['id'] }, render: { _tag: 'Text', lines: guardDetail } },
  {
    _tag: 'Internal',
    operation: 'guards.consult',
    reason: 'judge seam: the decide guard reads the guard verdict and its memo; guards.get and guards.review are the exposed reads',
  },
  {
    _tag: 'Internal',
    operation: 'guards.observe',
    reason: 'judge seam: the decide guard journals a judge verdict beside the guard; guards.review shows the recorded tally',
  },
]
