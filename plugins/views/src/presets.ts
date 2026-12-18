import type { Workspace, WorkspaceArrangement } from './contracts.ts'
import { Workspaces } from './workspace.ts'

/**
 * Workspace presets (VP5) as pure functions: the screen a workspace is as a preset, and the workspace a preset becomes
 * when it is applied. The plugin reads and writes the rows around them.
 */

/** The screen as a preset: views on or off, every view (the parked ones back in the order they were listed) and the one shown. */
const arrangementOf = (workspace: Workspace, order: ReadonlyArray<string>): WorkspaceArrangement => ({
  enabled: workspace.enabled,
  active: workspace.active,
  views: workspace.enabled ? workspace.list : Workspaces.restored(workspace, order).list,
})

/**
 * The workspace a preset becomes, and the order its parked views come back in. Views off (VP6): its active view is the
 * single layout and its other views are parked, as `views.disable` leaves them.
 */
const workspaceOf = (arrangement: WorkspaceArrangement): { readonly workspace: Workspace; readonly order: ReadonlyArray<string> } => {
  const on: Workspace = { enabled: true, active: arrangement.active, list: arrangement.views, parked: [] }
  return arrangement.enabled ? { workspace: on, order: [] } : { workspace: Workspaces.parked(on), order: arrangement.views.map(view => view.id) }
}

const summaryOf = (name: string, arrangement: WorkspaceArrangement, updatedAt: number) => ({
  name,
  enabled: arrangement.enabled,
  views: arrangement.views.length,
  updatedAt,
})

export class Presets {
  static readonly arrangementOf = arrangementOf
  static readonly workspaceOf = workspaceOf
  static readonly summaryOf = summaryOf
}
