import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { RealProjects } from '../domain/real-projects.ts'
import { PrCockpitProjectsUnavailable } from './pull-request-list-contract.ts'

export const prCockpitProjectsList = defineOperation({
  id: 'prCockpit.projects.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The NOTREcode projects PR Cockpit filters by: `projects.list` without the working folders of threads, and the project each of those folders counts as. Read-only.',
  input: Schema.Struct({}),
  output: RealProjects,
  error: PrCockpitProjectsUnavailable,
})
