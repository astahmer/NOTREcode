import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { evalsAsk, evalsEstimate, evalsHistory, evalsNew, evalsProgress, evalsResults, evalsRoutes, evalsRun, evalsTasks } from './contracts.ts'

const summaryLines = {
  each: 'summary',
  lines: [
    '{config}\tscore {score|fixed:2}\t{passed}/{runs} passed\t{costEstimated|yes:~}{costMicros} µ$ (+{judgeCostMicros} µ$ judge)\t{inputTokens} in\t{outputTokens} out\t{millis} ms',
  ],
}
const resultLines = {
  each: 'results',
  lines: [
    '{task}\t{config}\tscore {score|fixed:2}/{threshold}\tpass {pass}\t{costEstimated|yes:~}{costMicros} µ$\t{inputTokens}/{outputTokens} tokens\t{millis} ms\t{detail}',
  ],
}

/** Evals on every channel: agent tools, MCP tools and `notre evals tasks|estimate|run|results`. */
export const exposures = whenLoaded(
  exposeTools({
    name: 'evals',
    entries: [
      {
        _tag: 'Tool',
        operation: evalsTasks.id,
        render: {
          _tag: 'Text',
          lines: [
            { each: 'tasks', lines: ['{task.id}\t{task.title}\t{source}'], empty: 'no eval tasks: notre evals new <name> writes one' },
            { each: 'skipped', lines: ['skipped {file}: {reason}'] },
          ],
        },
      },
      {
        _tag: 'Tool',
        operation: evalsNew.id,
        cli: { path: ['evals', 'new'], positional: ['name'] },
        render: { _tag: 'Text', lines: ['wrote {file}', { status: 'edit it, then: notre evals estimate --tasks {id} …' }] },
      },
      {
        _tag: 'Tool',
        operation: evalsHistory.id,
        render: {
          _tag: 'Text',
          lines: [
            {
              each: '',
              lines: [
                '{evalId}\t{task}\t{config}\tscore {score|fixed:2}\t{passed}/{runs} passed\t{costEstimated|yes:~}{costMicros} µ$\t{millis} ms\t{model}\ttask {taskHash|head:8} role {roleHash|head:8}',
              ],
              empty: 'no eval has run yet: notre evals estimate, then notre evals run',
            },
          ],
        },
      },
      {
        _tag: 'Tool',
        operation: evalsEstimate.id,
        render: {
          _tag: 'Text',
          lines: [
            { each: 'runs', lines: ['{task}\t{config}\t{estimateMicros} µ$'] },
            'total {totalMicros} µ$ (judge {judgeMicros} µ$) · per-run budget {budgetMicros} µ$',
            { each: 'refusals', lines: ['refused: {.}'] },
          ],
        },
      },
      { _tag: 'Tool', operation: evalsRun.id, render: { _tag: 'Text', lines: ['eval {evalId}', resultLines, summaryLines] } },
      {
        _tag: 'Tool',
        operation: evalsResults.id,
        render: { _tag: 'Text', lines: ['eval {evalId}{evalId|missing:none yet; notre evals estimate, then notre evals run}', resultLines, summaryLines] },
      },
      {
        _tag: 'Tool',
        operation: evalsRoutes.id,
        render: {
          _tag: 'Text',
          lines: [
            {
              each: 'accounts',
              lines: ['subscription {id}\t{kind} via {agent}{judges|yes: · can judge}\t{models|join}'],
              empty: 'no subscription account in evals.accounts',
            },
            {
              each: 'models',
              lines: ['api {id}\t{provider}{available|no: · no key}\t{price.inputPerMillion}/{price.outputPerMillion} µ$ per M{price|missing:unpriced}'],
            },
          ],
        },
      },
      {
        _tag: 'Internal',
        operation: evalsAsk.id,
        reason: 'plugin seam: one judge call on an evals route, made by skill-bench; an agent runs evals.run or skillbench.run instead',
      },
      { _tag: 'View', operation: evalsProgress.id, reason: 'live feed of a running eval; evals.results is the exposed read' },
    ],
  }),
)
