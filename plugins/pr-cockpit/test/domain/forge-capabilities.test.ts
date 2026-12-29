import '../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { permittedPullRequestActions } from '../../src/domain/forge-capabilities.ts'

describe('permittedPullRequestActions', () => {
  it("narrows the forge's capabilities to what the viewer's permissions and the repository's merge methods allow", () => {
    const permitted = permittedPullRequestActions(
      {
        actions: ['merge', 'ready', 'close', 'reopen', 'enable-auto-merge', 'disable-auto-merge', 'delete-branch', 'revert'],
        mergeMethods: ['merge', 'squash', 'rebase'],
      },
      { viewerPermissions: ['reopen', 'ready', 'close', 'revert', 'delete-branch'], allowedMergeMethods: ['rebase', 'squash'] },
    )

    expect(permitted).toEqual({ actions: ['ready', 'close', 'reopen', 'delete-branch', 'revert'], mergeMethods: ['squash', 'rebase'] })
  })

  it('permits nothing the forge itself does not support', () => {
    const permitted = permittedPullRequestActions(
      { actions: ['merge'], mergeMethods: ['squash'] },
      { viewerPermissions: ['merge', 'ready'], allowedMergeMethods: ['merge', 'squash'] },
    )

    expect(permitted).toEqual({ actions: ['merge'], mergeMethods: ['squash'] })
  })
})
