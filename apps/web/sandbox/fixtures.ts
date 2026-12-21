import { Schema } from 'effect'
import { installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { healthDismiss, healthList } from '@notrecode/observability/health'
import type { AnyOperation } from '@notrecode/kernel/operation'
import type { SceneFixtureEntry } from '@notrecode/web-testing/scenes/contracts'

/**
 * The viewer's fixture check (`plans/sandbox.md` §4.3, "contract drift must fail fixture validation"): a success answer
 * is decoded through the operation's own output Schema before anything mounts, so a declaration that drifted from its
 * contract says what is wrong in the scene's own card, instead of rendering a shape the kernel never sends. Only the
 * operations a scene in this repository names are listed; an id this map does not own is decoded by the fake kernel at
 * mount, which runs every success through the same Schema.
 */

const contracts: ReadonlyArray<AnyOperation> = [healthList, healthDismiss, installationDoctor]

/** Whether one fixture decodes as its operation's output, and why not when it does not. */
export interface SchemaFit {
  readonly fits: boolean
  readonly whyNot: ReadonlyArray<string>
}

/** A failure reply promises a failure; a success reply is the operation's own output, field by field. */
export const schemaFit = (fixture: SceneFixtureEntry): SchemaFit => {
  if (!fixture.reply.ok) return { fits: true, whyNot: [] }
  const operation = contracts.find(candidate => candidate.id === fixture.operation)
  if (operation === undefined) return { fits: true, whyNot: [] }
  try {
    Schema.decodeUnknownSync(operation.output)(fixture.reply.output)
    return { fits: true, whyNot: [] }
  } catch (error) {
    return { fits: false, whyNot: [error instanceof Error ? error.message : String(error)] }
  }
}
