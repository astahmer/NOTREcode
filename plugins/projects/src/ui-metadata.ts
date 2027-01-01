import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Projects view: every project with what needs you first, and one project's page whose tabs come from the
 * `project.tabs` slot. Two panels keep their own project and tab in their URL.
 */
const projectsPanel = {
  _tag: 'PanelKind',
  plugin: 'projects',
  id: 'projects',
  title: 'Projects',
  description: 'Every project, what needs you first, and each project’s reviews, working threads, pull requests and history.',
  keywords: 'projects repositories workspaces folders overview',
  icon: 'folder',
  category: 'work',
  multiple: true,
  project: 'follows',
  params: ['project', 'tab'],
  header: 'own',
  source: { _tag: 'Island', module: '@notrecode/projects/ui/projects' },
} satisfies UiContribution

/** The first tab of a project page: its overview of what waits, what works, open pull requests and the last revision. */
const projectsOverviewTab = {
  _tag: 'SlotItem',
  plugin: 'projects',
  slot: 'project.tabs',
  id: 'projects.overview',
  title: 'Overview',
  rank: -1,
  source: { _tag: 'Island', module: '@notrecode/projects/ui/overview' },
} satisfies UiContribution

export const projectsUi = [projectsPanel, projectsOverviewTab] satisfies ReadonlyArray<UiContribution>
