import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { addProjects, moveProject, projectApps, projectBubbles, projectChip } from './ui-metadata.ts'

/**
 * Bubblify (views-and-projects V2, V3, VP19): the rail's project bubbles choose the project of the panels that follow one
 * (Threads, VCS history), for layouts that enable it (`page.layout.projectscope`). It adds no operation and no table:
 * the bubbles read `projects.list` and `threads.get`, reorder through `projects.move` (or the view's own order), set a
 * project's picture through the threads plugin's shared sheet (`page.threads.project.image`, VP17), and the layout keeps
 * whether scope is on.
 */
export const bubblifyPlugin = () =>
  definePlugin({
    id: 'bubblify',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'bubblify', entries: [projectBubbles, projectApps, projectChip, moveProject, addProjects] })]),
  })
