import { UrlStateCheck } from '../../url-state-check/main.ts'
import { treeRule } from '../rule.ts'

/**
 * What each view module does with the address bar: the page's views, the views plugins share and every plugin's UI. Every
 * module read has a fact, so an exemption for one that moved away is seen.
 */
export const urlState = treeRule({
  id: 'url-state',
  reads: path => /^(?:apps\/web\/src\/web\/views|packages\/web-plugin\/src|plugins\/[^/]+\/src\/ui)\/.*\.ts$/u.test(path) && !path.endsWith('.gen.ts'),
  scan: UrlStateCheck.scan,
})
