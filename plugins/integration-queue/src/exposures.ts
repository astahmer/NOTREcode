import { exposeTools, type Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  integrationsCancel,
  integrationsDismiss,
  integrationsEnqueue,
  integrationsList,
  integrationsMove,
  integrationsRetry,
  integrationsWatch,
} from './contracts.ts'
import { integrationEntryLine, landingExposureEntries } from './landing-exposures.ts'

/** Every operation on every channel: agent tool, MCP tool, the generated `notre integrations …` and `notre landing …` commands, palette action. */
export const integrationExposureEntries: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: integrationsEnqueue.id,
    cli: { positional: ['thread'], server: {} },
    render: { _tag: 'Text', lines: [integrationEntryLine] },
  },
  {
    _tag: 'Tool',
    operation: integrationsCancel.id,
    cli: { positional: ['id'], server: {} },
    render: { _tag: 'Text', lines: [integrationEntryLine] },
  },
  {
    _tag: 'Tool',
    operation: integrationsRetry.id,
    cli: { positional: ['id'] },
    render: { _tag: 'Text', lines: [integrationEntryLine] },
  },
  {
    _tag: 'Tool',
    operation: integrationsMove.id,
    cli: { positional: ['id'] },
    render: { _tag: 'Text', lines: [{ each: '', lines: [integrationEntryLine], empty: 'nothing waiting in that line' }] },
  },
  {
    _tag: 'Tool',
    operation: integrationsDismiss.id,
    cli: { positional: ['thread'] },
    render: { _tag: 'Text', lines: [{ each: '', lines: [integrationEntryLine], empty: 'nothing to dismiss' }] },
  },
  {
    _tag: 'Tool',
    operation: integrationsList.id,
    render: {
      _tag: 'Text',
      lines: [{ each: '', lines: [integrationEntryLine], empty: 'queue empty; notre landing enqueue --thread <thread>' }],
    },
  },
  {
    _tag: 'Internal',
    operation: integrationsWatch.id,
    reason: 'subscription: the queue panels follow the line as it changes; integrations.list is the exposed read',
  },
  ...landingExposureEntries,
]

export const exposures = exposeTools({ name: 'integration-queue', entries: integrationExposureEntries })
