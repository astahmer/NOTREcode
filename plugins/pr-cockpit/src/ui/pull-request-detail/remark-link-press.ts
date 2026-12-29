import { parsePullRequestRemarkLink } from '../../domain/pull-request-remark-link.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { samePullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'

export const remarkLinkMessageFor = (address: string, current: PullRequestTarget): PullRequestDetailPanelMessage | undefined => {
  const link = parsePullRequestRemarkLink(address)
  if (link === null) {
    return undefined
  }
  if (samePullRequestTarget(link.target, current) && link.remark === null) {
    return undefined
  }
  return PullRequestDetailPanelMessage.ClickedRemarkLink({ address })
}
