import type { ResolutionErrorKind } from './errors.ts'

/**
 * Recovery text for kernel errors: what to change or do next. Kept apart from dispatch so a boundary (CLI, web, MCP)
 * and the core share one wording, and the core does not depend on the plugins the text suggests.
 */
export const errorHints = {
  denied: (operationId: string, by: string) =>
    `${by} refused this call: run operations.explain on ${operationId} to see the guard, then change its configuration or ask a person to allow the call.`,
  approval: (operationId: string) =>
    `A person must approve this exact call of ${operationId}: approve the waiting run (runs.approve) or retry with a permission grant, or relax the guard (approvals.setMode).`,
  boundaryInput: (operationId: string) => `Pass input matching the ${operationId} input Schema; tools.list shows its JSON Schema.`,
  preparedInput: (by: string) => `${by} rewrote the input into one the Schema rejects: fix or disable that prepare contribution (operations.explain lists it).`,
  drift: (removed: ReadonlyArray<string>) =>
    removed.length > 0
      ? `Reinstall ${removed.join(', ')} (plugins.revert restores a recorded version), or re-pin the run on the current plugins.`
      : 'The pinned plugin versions changed: revert them (plugins.revert), or re-pin the run on the current plugins.',
  failed: (operationId: string) => `Read the encoded \`error\` for the cause; the error Schema of ${operationId} is listed by tools.list.`,
  rejected: 'Fix each listed resolution error (each carries its own hint); the previous generation stays live until then.',
}

export const resolutionHint = (operationId: string, kind: ResolutionErrorKind, involved: ReadonlyArray<string>): string => {
  const named = involved.join(', ') || 'none'
  switch (kind) {
    case 'UnknownOperation':
      return `Enable the plugin that defines ${operationId} (plugins.list, plugins.enable), or check the id against tools.list.`
    case 'MissingImpl':
      return `No implementation of ${operationId} applies to this caller: enable a plugin that implements it, or check the scope and match of its impl contributions with operations.explain.`
    case 'ImplConflict':
      return `Add \`overrides\` to one of ${named}, or give them different scopes or strengths.`
    case 'Cycle':
      return `Remove one before/after constraint among ${named}, or move one contribution to another band.`
    case 'DanglingConstraint':
      return `Drop the before/after entries that name unknown contributions (${named}), or load the plugin that provides them.`
    case 'ForceBelowFloor':
      return `Give ${named} strength normal, or move it to a scope at or above the force floor of the scope model: force is reserved for those.`
    case 'UnknownScope':
      return `Scope ${named} with a level the scope model registers, or register the level in the kernel's \`scopes\` option.`
    case 'DuplicateOperation':
      return `Define ${operationId} in one plugin only: remove it from ${named}, or disable the duplicate plugin.`
    case 'SetupFailed':
      return `Fix the setup of ${named} (the generation diagnostics say why), or reload without strict to commit the generation without it.`
  }
}
