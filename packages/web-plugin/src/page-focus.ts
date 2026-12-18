/**
 * The thread the page's chrome acts on (the focused thread tab; `''` on the new-thread page or with no thread tab), for
 * any view that follows it without the shell knowing that view, as `PagePanels` gives the page's views. The shell
 * writes it on `<html>` under this attribute, as it writes `data-scheme` and `data-theme`; a view reads it through
 * `FocusedThread` (`./focused-thread`). Its own module, so the page's entry, which only writes it, carries no reader.
 */
export const focusedThreadAttribute = 'data-focused-thread'

/**
 * The project the page's project scope chooses (views-and-projects V1 decision 3): absent while scope is off (a view that
 * follows the project shows its own project dropdown), `''` for All, else a project path. The project-scope plugin writes
 * it on `<html>`; a view reads it through `ScopedProject` (`./scoped-project`).
 */
export const scopedProjectAttribute = 'data-scoped-project'

/**
 * The active tab's project as the project-scope plugin's bubbles follow it (VP9, VP10): present beside
 * `data-scoped-project` while a tab names a project, absent otherwise. The bubbles write it and read it back when they
 * mount again (a hot reload, the phone's menu), so the ring on the active tab's bubble survives the remount.
 */
export const scopedTabProjectAttribute = 'data-scoped-tab-project'

/**
 * Whether the page's layout turns project scope on (views-and-projects VP4): present while `projectScope` is set on the
 * layout shown, absent otherwise. The shell writes it from the layout; the project-scope plugin reads it to decide whether
 * it writes the scoped project at all (`./scoped-project`, `pageScope`).
 */
export const layoutProjectScopeAttribute = 'data-layout-project-scope'

/**
 * The active view's projects (views-and-projects VP1, VP8), a JSON array of project paths in the view's order: present
 * while views are on and the active view names projects, absent otherwise. The views plugin's bar writes it; the
 * project-scope plugin's bubbles read it to show only those projects (absent: every project), so neither imports the
 * other (`./scoped-project`, `pageScope.viewProjects`).
 */
export const viewProjectsAttribute = 'data-view-projects'

/**
 * The id of the view whose projects `data-view-projects` names, written and removed with it by the views plugin's bar:
 * the bubbles name it when a drag reorders those projects (`page.views.projects`), still without importing that plugin.
 */
export const viewIdAttribute = 'data-view-id'

/**
 * The active view's projects the page names next, held until the layout that view shows replaces the one on screen: a
 * view switch reloads the layout (`page.layout.reload`), and the bubbles must not redraw with the next view's projects
 * while the old layout still shows them (owner, 2026-12-18). Present while a switch waits: the JSON array
 * `data-view-projects` takes then, `''` when the next view names none. The views plugin's bar writes it; the shell moves it
 * onto `data-view-projects` (`ViewProjectsOnPage.promote`) in the same pass that writes the reloaded layout's
 * `data-layout-project-scope`, so a reader sees both change together.
 */
export const nextViewProjectsAttribute = 'data-view-projects-next'

/** The id of the view `data-view-projects-next` names, written and moved with it. */
export const nextViewIdAttribute = 'data-view-id-next'

/** Names a view's projects on `root` (`undefined` or none removes them and the view's id), the id first. */
const writeOn = (root: Element, projects: string | undefined, view: string | null): void => {
  if (projects === undefined) {
    root.removeAttribute(viewProjectsAttribute)
    root.removeAttribute(viewIdAttribute)
    return
  }
  if (view === null) root.removeAttribute(viewIdAttribute)
  else root.setAttribute(viewIdAttribute, view)
  root.setAttribute(viewProjectsAttribute, projects)
}

/**
 * The active view's projects on the page, as plain DOM writes the views plugin's bar (`pageScope.setViewProjects`) and
 * the shell both make: neither knows the other.
 */
export class ViewProjectsOnPage {
  /**
   * Names the active view's projects on `root` (`undefined` or none removes them and the view's id). The id goes first,
   * so a reader woken by the projects finds the view they belong to.
   */
  static write(root: Element, projects: ReadonlyArray<string> | undefined, view: string | undefined): void {
    writeOn(root, projects === undefined || projects.length === 0 ? undefined : JSON.stringify(projects), view ?? null)
  }

  /** Drops the projects a view switch held for its layout (`data-view-projects-next`). */
  static dropNext(root: Element): void {
    root.removeAttribute(nextViewProjectsAttribute)
    root.removeAttribute(nextViewIdAttribute)
  }

  /**
   * The layout a view switch reloaded is on screen: the projects held for it become the page's (`data-view-projects`).
   * The shell calls it in the pass that writes that layout's attributes; with none held it changes nothing.
   */
  static promote(root: Element): void {
    const next = root.getAttribute(nextViewProjectsAttribute)
    if (next === null) return
    const view = root.getAttribute(nextViewIdAttribute)
    ViewProjectsOnPage.dropNext(root)
    writeOn(root, next === '' ? undefined : next, view)
  }
}

/**
 * The panel kinds the page shows now, space-separated: the focused tab's and each side dock's shown view (not folded).
 * The shell writes it beside the focused thread; the project-scope plugin's apps read it to mark the app whose view is
 * shown (VP8), as the rail marks its own.
 */
export const shownPanelKindsAttribute = 'data-shown-panel-kinds'

/**
 * The folder the focused new-thread tab opens in (its `params.project`), `''` for none or while a thread tab is focused:
 * a new thread has no thread id to read its project from (VP9). The shell writes it beside the focused thread.
 */
export const focusedDraftProjectAttribute = 'data-focused-draft-project'

/**
 * Who the page follows (owner round 40: presence avatars and follow mode), the participant id or `''` for nobody. The
 * shell writes it on `<html>` beside the focused thread; the watching chip reads it (`./following`) to mark the avatar
 * it follows and to make a second press stop.
 */
export const followingAttribute = 'data-following'
