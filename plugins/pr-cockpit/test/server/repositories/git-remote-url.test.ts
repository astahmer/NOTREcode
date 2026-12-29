import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Option } from 'effect'
import { parseGitRemoteUrl, sshDestinationOfRemoteUrl } from '../../../src/server/repositories/git-remote-url.ts'

const parsed = (url: string) => Option.getOrNull(parseGitRemoteUrl(url))
const sshDestination = (url: string) => Option.getOrNull(sshDestinationOfRemoteUrl(url))

describe('parseGitRemoteUrl', () => {
  it('reads HTTPS remotes, with or without .git and a trailing slash', () => {
    expect(parsed('https://github.com/octo-org/octo-repo.git')).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
    expect(parsed('https://github.com/octo-org/octo-repo/')).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
  })

  it('drops credentials and a port from the host, and lower-cases it', () => {
    expect(parsed('https://user:secret@GitHub.com:443/Octo-Org/Octo-Repo.git')).toEqual({ host: 'github.com', owner: 'Octo-Org', name: 'Octo-Repo' })
  })

  it('reads scp-like SSH remotes', () => {
    expect(parsed('git@github.com:octo-org/octo-repo.git')).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
    expect(parsed('github.com:octo-org/octo-repo.git')).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
  })

  it('reads ssh:// and git:// remotes', () => {
    expect(parsed('ssh://git@gitlab.example.com:2222/team/project.git')).toEqual({ host: 'gitlab.example.com', owner: 'team', name: 'project' })
    expect(parsed('git://github.com/octo-org/octo-repo')).toEqual({ host: 'github.com', owner: 'octo-org', name: 'octo-repo' })
  })

  it('keeps nested groups in the owner', () => {
    expect(parsed('https://gitlab.com/group/subgroup/project.git')).toEqual({ host: 'gitlab.com', owner: 'group/subgroup', name: 'project' })
  })

  it('reads nothing from an SSH remote whose user or host ssh would take for an option', () => {
    expect(parsed('-oProxyCommand=touch:octo-org/octo-repo.git')).toBeNull()
    expect(parsed('git@-oProxyCommand=touch:octo-org/octo-repo.git')).toBeNull()
    expect(parsed('-oProxyCommand=touch@github-work:octo-org/octo-repo.git')).toBeNull()
    expect(parsed('ssh://-oProxyCommand/octo-org/octo-repo.git')).toBeNull()
  })

  it('reads nothing from a local path or a URL without owner and name', () => {
    expect(parsed('/srv/git/project.git')).toBeNull()
    expect(parsed('file:///srv/git/project.git')).toBeNull()
    expect(parsed('C:/git/team/project.git')).toBeNull()
    expect(parsed('ssh://git@github.com:octo-org/octo-repo.git')).toBeNull()
    expect(parsed('https://github.com/octo-repo')).toBeNull()
    expect(parsed('')).toBeNull()
  })
})

describe('sshDestinationOfRemoteUrl', () => {
  it('names the user and host of scp-like and ssh:// remotes, in the case they write them', () => {
    expect(sshDestination('git@GitHub-Work:octo-org/octo-repo.git')).toBe('git@GitHub-Work')
    expect(sshDestination('ssh://git@GitHub-Work:2222/octo-org/octo-repo.git')).toBe('git@GitHub-Work')
    expect(sshDestination('git+ssh://git@github-work/octo-org/octo-repo.git')).toBe('git@github-work')
  })

  it('names the host alone for a remote without a user, and never a password', () => {
    expect(sshDestination('github-work:octo-org/octo-repo.git')).toBe('github-work')
    expect(sshDestination('ssh://github-work/octo-org/octo-repo.git')).toBe('github-work')
    expect(sshDestination('ssh://git:secret@github-work/octo-org/octo-repo.git')).toBe('git@github-work')
  })

  it('names none for a remote that does not go through SSH', () => {
    expect(sshDestination('https://github.com/octo-org/octo-repo.git')).toBeNull()
    expect(sshDestination('git://github.com/octo-org/octo-repo')).toBeNull()
    expect(sshDestination('/srv/git/octo-repo.git')).toBeNull()
  })
})
