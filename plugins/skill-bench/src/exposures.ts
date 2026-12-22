import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  skillbenchDraft,
  skillbenchEstimate,
  skillbenchLeaderboard,
  skillbenchLint,
  skillbenchLive,
  skillbenchMatch,
  skillbenchMatches,
  skillbenchRun,
} from './contracts.ts'

const matchLines = [
  '{id}\t{a.player} vs {b.player}\t{mode}{dry|yes: · dry}',
  '[[contest {contest.id}: {contest.summary}]]',
  {
    each: 'contest.ranking',
    lines: ['{player}\t{points|fixed:2} of the points\tscore {score|fixed:2}\t{passed}/{runs} passed\tduels {won} won, {lost} lost, {open} open'],
  },
  { each: 'contest.duels', lines: ['duel {id}\t{a} vs {b}\tdelta {scoreDelta|fixed:2}\t{verdict|map:a=first wins,b=second wins,unclear=unclear}'] },
  'verdict {verdict|map:a=A wins,b=B wins,unclear=unclear}: {summary}',
  'A {a.player}\tscore {a.score|fixed:2}\t{a.passed}/{a.runs} passed\tloaded {a.loaded}/{a.runs}\t{a.costMicros} µ$\t{a.inputTokens} in\t{a.outputTokens} out\t{a.millis} ms',
  'B {b.player}\tscore {b.score|fixed:2}\t{b.passed}/{b.runs} passed\tloaded {b.loaded}/{b.runs}\t{b.costMicros} µ$\t{b.inputTokens} in\t{b.outputTokens} out\t{b.millis} ms',
  'score delta {scoreDelta|fixed:2} [{scoreDeltaLow|fixed:2}, {scoreDeltaHigh|fixed:2}]\twin rate {winRate|fixed:2}{winRate|missing:—}[[ [{winRateLow|fixed:2}, {winRateHigh|fixed:2}] ]]\tjudge {judgeCostMicros} µ$',
  'triggers A recall {triggers.a.recall|fixed:2}{triggers.a.recall|missing:—} specificity {triggers.a.specificity|fixed:2}{triggers.a.specificity|missing:—} · B recall {triggers.b.recall|fixed:2}{triggers.b.recall|missing:—} specificity {triggers.b.specificity|fixed:2}{triggers.b.specificity|missing:—}',
  {
    each: 'agents',
    lines: [
      'on {label}\tA {a.score|fixed:2} ({a.passed}/{a.runs})\tB {b.score|fixed:2} ({b.passed}/{b.runs})\tdelta {scoreDelta|fixed:2}\twin {winRate|fixed:2}{winRate|missing:—}\t{verdict|map:a=A wins,b=B wins,unclear=unclear}',
    ],
  },
  {
    each: 'pairs',
    lines: ['{agent|default:}{agent|yes: · }{task}#{attempt}\tA {aScore|fixed:2}\tB {bScore|fixed:2}\t{winner|default:not judged}\t{reason|brief:100}'],
  },
]

/** Skill bench on every channel: agent tools, MCP tools and `notre skill-bench lint|draft|estimate|run|matches|match|leaderboard`. */
export const exposures = whenLoaded(
  exposeTools({
    name: 'skill-bench',
    entries: [
      {
        _tag: 'Tool',
        operation: skillbenchLint.id,
        cli: { path: ['skill-bench', 'lint'] },
        render: {
          _tag: 'Text',
          lines: [
            '{name}\tscore {score}/100\t{tokens} tokens\t{lines} {lines|map:1=line,*=lines}\t{path}',
            { each: 'findings', lines: ['{severity}\t{check}\t{message}\t→ {hint}'], empty: 'no findings' },
          ],
        },
      },
      {
        _tag: 'Tool',
        operation: skillbenchDraft.id,
        cli: { path: ['skill-bench', 'draft'] },
        render: {
          _tag: 'Text',
          lines: [
            { each: 'written', lines: ['wrote {kind}\t{file}'] },
            { each: 'skipped', lines: ['skipped {id}: {reason}'] },
            'cost {costMicros} µ$',
            { status: 'read and edit each file, then: notre skill-bench estimate …' },
          ],
        },
      },
      {
        _tag: 'Tool',
        operation: skillbenchEstimate.id,
        cli: { path: ['skill-bench', 'estimate'] },
        render: {
          _tag: 'Text',
          lines: [
            'tasks {tasks|join}',
            '{runs} runs\t{duels} {duels|map:1=duel,*=duels}\teval {evalMicros} µ$\tpairwise {pairwiseMicros} µ$\ttotal {totalMicros} µ$',
            { each: 'refusals', lines: ['refused: {.}'] },
          ],
        },
      },
      { _tag: 'Tool', operation: skillbenchRun.id, cli: { path: ['skill-bench', 'run'] }, render: { _tag: 'Text', lines: matchLines } },
      {
        _tag: 'Tool',
        operation: skillbenchMatches.id,
        cli: { path: ['skill-bench', 'matches'] },
        render: {
          _tag: 'Text',
          lines: [
            {
              each: '',
              lines: [
                '{id}\t{at|ago}\t{a} vs {b}\t{verdict}\tdelta {scoreDelta|fixed:2}\twin {winRate|fixed:2}{winRate|missing:—}\t{runs} runs{dry|yes: · dry}[[ · contest of {contest.players}]]',
              ],
              empty: 'no match yet: notre skill-bench estimate, then notre skill-bench run',
            },
          ],
        },
      },
      {
        _tag: 'Tool',
        operation: skillbenchMatch.id,
        cli: { path: ['skill-bench', 'match'], positional: ['id'] },
        render: { _tag: 'Text', lines: matchLines },
      },
      {
        _tag: 'Tool',
        operation: skillbenchLeaderboard.id,
        cli: { path: ['skill-bench', 'leaderboard'] },
        render: {
          _tag: 'Text',
          lines: [
            {
              each: '',
              lines: ['{rating|fixed:0}\t{player}\t{wins}W {losses}L {ties}T\t{matches} {matches|map:1=match,*=matches}'],
              empty: 'no match yet: notre skill-bench run plays one',
            },
          ],
        },
      },
      { _tag: 'View', operation: skillbenchLive.id, reason: 'the arena plays it: the live feed of a running match; skillbench.match is the exposed read' },
    ],
  }),
)
