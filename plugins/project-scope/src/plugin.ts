import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import { moveProject, projectApps, projectBubbles, projectChip, setProjectImage } from './ui-metadata.ts'

/**
 * Project scope (views-and-projects V2, V3): the rail's project bubbles choose the project of the views that follow one
 * (Threads, VCS history), for layouts that turn it on (`page.layout.projectscope`). It adds no operation and no table:
 * the bubbles read `projects.list` and `threads.get`, reorder through `projects.move` (or the view's own order), set a
 * project's picture through `projects.setImage` (VP17), and the layout keeps whether scope is on.
 */
export const projectScopePlugin = () =>
  definePlugin({
    id: 'project-scope',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'project-scope', entries: [projectBubbles, projectApps, projectChip, moveProject, setProjectImage] })]),
  })
