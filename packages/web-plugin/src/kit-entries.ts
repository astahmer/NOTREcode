import { askCardKit } from './ask-card.kit.ts'
import { boardLaneKit } from './board-lane.kit.ts'
import { buttonKit } from './button-classes.kit.ts'
import { cardTabsKit } from './card-tabs.kit.ts'
import { checkboxKit } from './checkbox.kit.ts'
import { codeViewKit } from './code-view.kit.ts'
import { choiceMarkKit } from './choice-mark.kit.ts'
import { columnHandleKit } from './column-handle.kit.ts'
import { comboFieldKit } from './combo-field.kit.ts'
import { threadPickerKit } from './thread-picker.kit.ts'
import { dotKits } from './charts.kit.ts'
import { countBadgeKit } from './count-badge.kit.ts'
import { meterBarKit } from './meter-bar.kit.ts'
import { designKit } from './design.kit.ts'
import { dialogChromeKit } from './dialog-chrome.kit.ts'
import { drawerKit } from './drawer.kit.ts'
import { effectUiKitKit } from './effect-ui-kit.kit.ts'
import { fallbackListKit } from './fallback-list.kit.ts'
import { dragPreviewKit } from './drag-preview.kit.ts'
import { rowDragKit } from './row-drag.kit.ts'
import { gripKit } from './grip.kit.ts'
import { groupHeadingKit } from './group-heading.kit.ts'
import { headerChipKit } from './header-chip.kit.ts'
import { iconsKit } from './icons.kit.ts'
import type { KitEntry } from './kit.ts'
import { markdownKit } from './markdown.kit.ts'
import { noticeKit } from './notice.kit.ts'
import { refusalKit } from './refusal.kit.ts'
import { panelKit } from './panel.kit.ts'
import { providerIconKit } from './provider-icon.kit.ts'
import { qrKit } from './qr.kit.ts'
import { searchFieldKit } from './search-field.kit.ts'
import { segmentedKit } from './segmented.kit.ts'
import { selectFieldKit } from './select-field.kit.ts'
import { stackCardKit } from './stack-card.kit.ts'
import { statusChipKit } from './status-chip.kit.ts'
import { statusDotKit } from './status-dot.kit.ts'
import { statusGlyphKit } from './status-glyph.kit.ts'
import { switchKit } from './switch.kit.ts'
import { sliderKit } from './slider.kit.ts'
import { tabStripKit } from './tab-strip.kit.ts'
import { identityKit } from './identity.kit.ts'
import { referenceChipKit } from './reference-chip.kit.ts'
import { stepTrailKit } from './step-trail.kit.ts'
import { commandLineKit } from './command-line.kit.ts'
import { hintActionsKit } from './hint-actions.kit.ts'
import { retryButtonKit } from './retry-button.kit.ts'
import { staleLineKit } from './stale-line.kit.ts'
import { sandboxedPageKit } from './sandboxed-page.kit.ts'
import { partsKit } from './parts.kit.ts'
import { settingControlsKit } from './settings-form/controls.kit.ts'

/** This package's components in the kit, each declared beside its component (`<component>.kit.ts`). */
export const kitEntries: ReadonlyArray<KitEntry> = [
  buttonKit,
  headerChipKit,
  statusChipKit,
  switchKit,
  sliderKit,
  cardTabsKit,
  checkboxKit,
  codeViewKit,
  choiceMarkKit,
  tabStripKit,
  segmentedKit,
  selectFieldKit,
  searchFieldKit,
  comboFieldKit,
  threadPickerKit,
  countBadgeKit,
  ...dotKits,
  meterBarKit,
  statusDotKit,
  statusGlyphKit,
  noticeKit,
  refusalKit,
  columnHandleKit,
  iconsKit,
  providerIconKit,
  qrKit,
  markdownKit,
  stackCardKit,
  groupHeadingKit,
  askCardKit,
  panelKit,
  designKit,
  gripKit,
  boardLaneKit,
  dragPreviewKit,
  rowDragKit,
  dialogChromeKit,
  drawerKit,
  identityKit,
  referenceChipKit,
  stepTrailKit,
  commandLineKit,
  hintActionsKit,
  retryButtonKit,
  staleLineKit,
  sandboxedPageKit,
  partsKit,
  settingControlsKit,
  fallbackListKit,
  ...effectUiKitKit,
]
