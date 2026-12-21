import { Schema } from 'effect'
import { type Layout as LayoutType, LayoutShape, type Orientation, type SplitNode, type GroupId } from './schema.ts'

/**
 * Every invariant the layout operations rely on, as a check of `Layout`: a decoded layout is a valid one, so an
 * invalid tree cannot enter storage, a preset or the Model through a document. Kept apart from the shapes so the
 * eager half of the layout does not carry it.
 */
const tolerance = 1e-6

const leavesOf = (node: SplitNode): ReadonlyArray<GroupId> => (node._tag === 'Leaf' ? [node.group] : node.children.flatMap(child => leavesOf(child.node)))

const branchProblem = (node: SplitNode, parent: Orientation | null): string | undefined => {
  if (node._tag === 'Leaf') return undefined
  if (node.children.length < 2) return 'a branch holds at least two children'
  if (node.orientation === parent) return 'a branch does not nest in a branch of the same orientation'
  const total = node.children.reduce((sum, child) => sum + child.size, 0)
  if (Math.abs(total - 1) > tolerance) return `a branch's sizes sum to 1, not ${total}`
  for (const child of node.children) {
    const problem = branchProblem(child.node, node.orientation)
    if (problem !== undefined) return problem
  }
  return undefined
}

/** The first broken invariant, or `undefined` for a valid layout. Exported so tests check every operation result. */
export const layoutProblem = (layout: LayoutType): string | undefined => {
  const docked = layout.root === null ? [] : leavesOf(layout.root)
  const floating = layout.floating.map(entry => entry.group)
  const docks = layout.docks === undefined ? [] : [layout.docks.left, layout.docks.right]
  if (docks.some(dock => dock.group === null && dock.stack !== undefined)) return 'an empty dock stacks no group'
  const sides = docks.flatMap(dock => [...(dock.group === null ? [] : [dock.group]), ...(dock.stack === undefined ? [] : [dock.stack.group])])
  const bottom = layout.bottom?.group === undefined || layout.bottom.group === null ? [] : [layout.bottom.group]
  const placed = [...docked, ...floating, ...sides, ...bottom]
  if (new Set(placed).size !== placed.length) return 'a group is placed twice'
  const groupIds = Object.keys(layout.groups)
  if (groupIds.length !== placed.length || placed.some(id => layout.groups[id] === undefined)) return 'every group is placed exactly once'
  if (layout.root !== null) {
    const problem = branchProblem(layout.root, null)
    if (problem !== undefined) return problem
  }
  const seen = new Set<string>()
  for (const id of groupIds) {
    const group = layout.groups[id]
    if (group === undefined || group.id !== id) return `group ${id} is stored under another id`
    if (!group.panels.includes(group.active)) return `group ${id}'s active panel is not one of its panels`
    for (const panel of group.panels) {
      if (seen.has(panel)) return `panel ${panel} is in two groups`
      seen.add(panel)
      if (layout.panels[panel]?.id !== panel) return `panel ${panel} has no record`
    }
  }
  if (Object.keys(layout.panels).length !== seen.size) return 'every panel record is in a group'
  if (layout.active !== null && layout.groups[layout.active] === undefined) return 'the active group does not exist'
  if (layout.maximized !== null && !docked.includes(layout.maximized)) return 'only a docked group can be maximized'
  return railProblem(layout)
}

/** A dock's folders and hidden tabs name tabs of its own group, a tab is in one folder at most, folder ids are unique. */
const railProblem = (layout: LayoutType): string | undefined => {
  const folderIds = new Set<string>()
  for (const dock of layout.docks === undefined ? [] : [layout.docks.left, layout.docks.right]) {
    const tabs: ReadonlyArray<string> = dock.group === null ? [] : (layout.groups[dock.group]?.panels ?? [])
    const foldered = new Set<string>()
    for (const folder of dock.folders ?? []) {
      if (folderIds.has(folder.id)) return `folder ${folder.id} is listed twice`
      folderIds.add(folder.id)
      for (const panel of folder.panels) {
        if (!tabs.includes(panel)) return `folder ${folder.id} holds ${panel}, which is not on its rail`
        if (foldered.has(panel)) return `panel ${panel} is in two folders`
        foldered.add(panel)
      }
    }
    for (const panel of dock.hidden ?? []) if (!tabs.includes(panel)) return `hidden ${panel} is not on its rail`
    for (const panel of dock.foot ?? []) if (!tabs.includes(panel)) return `foot ${panel} is not on its rail`
  }
  return undefined
}

export const Layout = LayoutShape.check(Schema.makeFilter(layout => layoutProblem(layout) ?? true))
