import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import type { AddMachineDraft } from './add-machine-draft.ts'
import type { KernelClient } from './client.ts'

/**
 * The two add dialogs a page draws over its new-thread view: Clone a repository… (`page.composer.clone`) and Add a
 * machine… (`page.composer.machine.add`). Both dialogs are their plugin's UI and call the operations of the machine they
 * show (`projects.clone`, `servers.*`), and `workspace` and `web-app` both depend on `threads`, so the panel that opens
 * them cannot import either plugin without a workspace cycle; the page can, and names the views at boot
 * (`apps/web/src/web/shell/add-flow.ts`), the `page-registry` shape.
 *
 * Each view is a lazy component's call: the page hands `h`, the child's key, the popover's props and what the page hears,
 * exactly as it would draw the dialog itself.
 */

/** `Clone a repository…` closed: the folder it added (`''` when dismissed), and what was left typed. */
interface CloneClosed {
  readonly _tag: 'Closed'
  readonly path: string
  readonly source: string
  readonly destination: string
}

/** Back to the folder picker it came from, with the draft the next open restores. */
interface CloneWentBack {
  readonly _tag: 'WentBack'
  readonly draft: { readonly source: string; readonly destination: string }
}

/** What the page hears of `Clone a repository…`. */
type CloneAddEvent = CloneClosed | CloneWentBack

/** The clone popover, as the page draws it: its id, the folder chip it hangs from, and the draft it opens with. */
interface CloneAdd<M> {
  readonly key: string
  readonly props: {
    readonly id: string
    /** The id of the element the popover hangs from (the folder chip). */
    readonly anchor: string
    /** The paired server the clone runs on; `''` is this machine. */
    readonly host: string
    /** Where the new folder goes, as the picker shows it (`~/dev`). */
    readonly parent: string
    /** A repository already typed or pasted (`page.composer.clone { source }`), or a dismissal kept. */
    readonly source: string
    /** A folder typed before a dismissal; `''` names it after the repository. */
    readonly destination: string
  }
  readonly onEmit: (event: CloneAddEvent) => M
}

/** `Add a machine…` closed, with the paired machine it picked (`''` when dismissed) and the draft it leaves. */
interface MachineClosed {
  readonly _tag: 'Closed'
  readonly name: string
  readonly draft: AddMachineDraft
}

/** Back to the Runs on menu, with the draft the next open restores. */
interface MachineWentBack {
  readonly _tag: 'WentBack'
  readonly draft: AddMachineDraft
}

/** Connect: the page runs the pairing in the background while the person types. */
interface MachineConnecting {
  readonly _tag: 'Connecting'
  readonly name: string
  readonly url: string
  readonly code: string
  readonly draft: AddMachineDraft
}

/** What the page hears of `Add a machine…`. */
type MachineAddEvent = MachineClosed | MachineWentBack | MachineConnecting

/** The add-machine popover, as the page draws it: its id, the Runs on chip it hangs from, and the draft it opens with. */
interface MachineAdd<M> {
  readonly key: string
  readonly props: {
    readonly id: string
    /** The id of the element the popover hangs from (the Runs on chip). */
    readonly anchor: string
    readonly draft: AddMachineDraft
    /** A background pairing's refusal (`servers.add`), shown under the fields instead of testing the address again. */
    readonly error: string
  }
  readonly onEmit: (event: MachineAddEvent) => M
}

/** The dialogs as the page names them, or `null` where the page names none (a view drawn outside a page). */
export interface AddFlowView {
  readonly clone: <M>(h: Html.H<M>, input: CloneAdd<M>) => View.Children<M, KernelClient>[number]
  readonly machine: <M>(h: Html.H<M>, input: MachineAdd<M>) => View.Children<M>[number]
}

const missing: AddFlowView = {
  clone: () => null,
  machine: () => null,
}

let view: AddFlowView = missing

/** The add dialogs as a view draws them, named by the shell at boot (`apps/web/src/web/shell/add-flow.ts`). */
export const pageAddFlow = {
  of: (): AddFlowView => view,
  provide: (next: AddFlowView): void => {
    view = next
  },
}
