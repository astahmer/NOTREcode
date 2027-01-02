/**
 * The floating phone look's rules, as plain CSS on the page's token names (`--notre-*`), the way a theme's are written:
 * the page's own stylesheet is one file that every page loads, so rules only this look needs stay out of it. `:root` with
 * its attribute outweighs the page's single-class rules; what a phone draws without the look is in each view's `css()`.
 * Every rule is inside the phone width: the setting never changes a computer's screen.
 */
export const phoneLookCss = `
@media (max-width: 767px) {
  :root[data-phone-look] {
    /* The bar as a floating dock, with New detached beside it. */
    & [data-phone-dock] {
      display: flex; align-items: center; justify-content: space-between; gap: var(--notre-space-0-75);
      box-sizing: border-box; width: 100%; max-width: 480px; margin: 0 auto;
      /* The app's own bottom padding already clears the home indicator. */
      padding: var(--notre-space-0-75) var(--notre-space-1-5);
      border-top-width: 0; background-color: var(--notre-color-bg);
    }
    &[data-keyboard] [data-phone-dock] { display: none; }
    & [data-phone-dock-places] {
      display: flex; align-items: center; gap: var(--notre-space-0-25); flex: 1 1 auto; min-width: 0;
      padding: var(--notre-space-0-25); border: 1px solid var(--notre-color-border-strong);
      border-radius: var(--notre-radius-xl); background-color: var(--notre-color-bg-raised); box-shadow: var(--notre-elevation-popover);
    }
    & [data-phone-dock-places] [data-phone-nav-item] {
      flex: 1 1 0; min-height: 44px; padding: var(--notre-space-0-25); border-radius: var(--notre-radius-lg);
      font-size: var(--notre-text-3xs); line-height: var(--notre-leading-snug);
    }
    & [data-phone-dock-places] [data-phone-nav-item]:is([aria-current='page'], [aria-expanded='true']) {
      background-color: var(--notre-color-bg-muted); color: var(--notre-color-fg); font-weight: var(--notre-weight-medium);
    }
    & [data-phone-dock-places] [data-phone-nav-item]:active { background-color: var(--notre-color-bg-active); }
    & [data-phone-dock-places] [data-phone-nav-item] > span:first-child > span:first-child { width: 18px; height: 18px; }
    & [data-phone-dock-places] [data-phone-nav-item] [data-tone] { top: -6px; left: 10px; }
    & [data-phone-dock] > [data-phone-new] { display: block !important; position: relative; flex: none; }
    & [data-phone-dock] > [data-phone-new] > #phone-nav-new {
      position: relative; right: auto; bottom: auto; margin-bottom: 0; width: 46px; height: 46px;
      border: 1px solid var(--notre-color-border-strong); background-color: var(--notre-color-bg-raised); color: var(--notre-color-fg);
    }
    & [data-phone-dock] > [data-phone-new] > #phone-nav-new:active { background-color: var(--notre-color-bg-active); }
    & [data-phone-dock] > [data-phone-new] > #phone-nav-new > span:first-child { width: 20px; height: 20px; }
    & [data-phone-dock] > [data-phone-new] > #phone-quick-menu { right: 0; bottom: 0; margin-bottom: 0; width: 46px; height: 46px; }

    /* Search's App group: button rows take the same 12 px inset as wrapped rows (4 px wrapper + 8 px button), so icons, labels, chevrons
       and close buttons line up across every card; the hairline starts at the words (12 px + a 30 px tile + 12 px). */
    & [data-wb-tile-group='app'] [role='menu']:not(:where([popover] *)) > button { padding-inline: var(--notre-space-1-5); }
    & [data-wb-tile-group='app'] [role='menu']:not(:where([popover] *)) > div:has([data-wb-switch-close]) { padding-right: 0; }
    & [data-wb-tile-group='app'] [role='menu']:not(:where([popover] *)) > :not(p):not(:last-child) { position: relative; }
    & [data-wb-tile-group='app'] [role='menu']:not(:where([popover] *)) > :not(p):not(:last-child)::before {
      content: ''; position: absolute; left: 54px; right: 0; bottom: 0; height: 1px; background-color: var(--notre-color-border);
    }
    /* Centres the chevron under the 44 px close button's cross in the card above. */
    & [data-wb-tile-group='app'] :is([data-ui-item='core:settings'] button, [data-ui-item='open-notifications'] button)::after {
      padding-right: var(--notre-space-0-75);
    }

    /* A panel's head: one 44 px line. */
    & .look-panel-header { align-items: center; gap: var(--notre-space-1); padding-top: var(--notre-space-0-5); padding-bottom: var(--notre-space-0-5); }
    & .look-panel-heading { flex: 1 1 auto; }

    /* Sheets. */
    & .look-sheet-backdrop[data-open] {
      display: block; position: fixed; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0; border: 0;
      background-color: var(--notre-color-backdrop);
    }
    & :is([data-project-picker], [data-start-where-popup]) { border-top-left-radius: var(--notre-radius-xl); border-top-right-radius: var(--notre-radius-xl); }
    /* Over the iOS keyboard a sheet with a search field fills what the person can see, so the field stays in view. */
    &[data-keyboard] :is([data-project-picker], [data-start-where-popup]) { bottom: auto; border-radius: 0; top: var(--app-top, 0px); max-height: var(--app-height, 80dvh); }
    /* With the popup's 1 px gap, 6 px under the handle, as in the model sheet. */
    & [data-sheet-search] { margin-top: 5px; }
    /* In a sheet laid out as a grid the handle stands in the middle too. */
    & .look-sheet-handle { margin-inline: auto; }
    & #model-picker { grid-template-rows: auto minmax(0, 1fr); }
    &[data-keyboard] #model-picker {
      bottom: auto; border-radius: 0; padding-bottom: var(--notre-space-1); top: var(--app-top, 0px); height: var(--app-height, 85dvh);
    }
    /* The details beside the list; the ones a narrow sheet draws inside the list keep their own room. */
    & #model-picker > #picker-details { padding: var(--notre-space-1) var(--notre-space-1-5); gap: var(--notre-space-1); }

    /* Segments: the 44 px box stays the touch target while ::before draws a 34 px track and a 30 px chosen segment. */
    & :is(#picker-efforts, [data-usage-segments]) {
      position: relative; isolation: isolate; padding-block: 0; background-color: transparent;
    }
    & #picker-efforts { padding-inline: var(--notre-space-0-25); }
    & [data-usage-segments] { border-width: 0; }
    & :is(#picker-efforts, [data-usage-segments])::before {
      content: ''; position: absolute; inset-inline: 0; inset-block: 5px; z-index: -1; border: 1px solid var(--notre-color-border);
      border-radius: var(--notre-radius-md); background-color: var(--notre-color-bg-muted);
    }
    & :is(#picker-efforts, [data-usage-segments]) > button {
      position: relative; isolation: isolate; min-height: 44px; font-size: var(--notre-text-xs);
    }
    & #picker-efforts > button { padding-inline: var(--notre-space-0-75); white-space: nowrap; text-align: center; }
    & :is(#picker-efforts, [data-usage-segments]) > button::before {
      content: ''; position: absolute; inset-inline: 0; inset-block: 7px; z-index: -1; border: 1px solid transparent;
      border-radius: var(--notre-radius-sm); background-color: transparent;
    }
    & :is(#picker-efforts, [data-usage-segments]) > button:is([aria-checked='true'], [aria-pressed='true']) {
      background-color: transparent; box-shadow: none; color: var(--notre-color-fg);
    }
    & :is(#picker-efforts, [data-usage-segments]) > button:is([aria-checked='true'], [aria-pressed='true'])::before {
      background-color: var(--notre-color-bg-raised); border-color: var(--notre-color-border-strong); box-shadow: var(--notre-elevation-control);
    }

    /* The look keeps the review's Wrap button; without it a phone has none and long lines scroll sideways. */
    & [data-review-wrap] { display: inline-flex; }

    /* The thread. */
    & [data-part='thread-header'] {
      min-height: 48px; border-bottom: 1px solid var(--notre-color-border); background-color: var(--notre-color-bg);
    }
    & [data-look-field] {
      min-height: 44px; padding-top: var(--notre-space-1-25); padding-bottom: var(--notre-space-1-25); font-size: var(--notre-text-field);
    }

    /* The thread list. */
    & .look-group-head {
      font-size: var(--notre-text-2xs); font-weight: var(--notre-weight-semibold); letter-spacing: var(--notre-tracking-open);
    }
    & [data-filter-chip][aria-pressed='true'] { color: var(--notre-color-bg); }
    & [data-filter-chip] > span { border-color: var(--notre-color-border); background-color: var(--notre-color-bg-raised); }
    & [data-filter-chip][aria-pressed='true'] > span { border-color: var(--notre-color-fg); background-color: var(--notre-color-fg); }
    & [data-filter-chip]:active > span { background-color: var(--notre-color-bg-active); }
    & [data-list-option='sort:flip'] {
      width: auto; padding-inline: var(--notre-space-1-25); gap: var(--notre-space-0-5); font-size: var(--notre-text-xs); white-space: nowrap;
    }
    & [data-look-words] { display: inline; }
    & [data-look-spacer] { display: none; }
    & [data-look-foot] {
      flex: 0 1 auto; padding-inline: var(--notre-space-1-5); border: 1px solid var(--notre-color-border);
      border-radius: var(--notre-radius-md); background-color: var(--notre-color-bg-raised); color: var(--notre-color-fg-muted); font-weight: var(--notre-weight-medium);
    }
    & [data-look-foot][aria-pressed='true'] { border-color: var(--notre-color-fg); background-color: var(--notre-color-fg); color: var(--notre-color-bg); }
    /* In the archive the button names the way out; a wide page keeps its name and count, and its tip says it. */
    & [data-look-foot][aria-pressed='true'] > [data-look-wide] { display: none; }
    & [data-look-foot] > [data-look-back] { display: inline-flex; align-items: center; gap: var(--notre-space-0-75); }

    &[data-phone] [data-part='conversation'], & [data-phone] [data-part='conversation'] { overflow-x: clip; }
    &[data-phone] [data-part='composer-card'], & [data-phone] [data-part='composer-card'] { box-shadow: none; }

    /* Search: a section label sits flush with the list's top edge, so scrolled rows never show above it. */
    & [data-palette-list] { padding: 0 var(--notre-space-0-75) var(--notre-space-1-5); }
    & [data-palette-list] [data-palette-section] { padding-top: var(--notre-space-1); padding-bottom: var(--notre-space-0-5); }

    /* Quota: a healthy bar wears its provider's colour. */
    & [data-tone='accent'][data-brand='claude'] { background-color: var(--notre-color-maker-anthropic); }
    & [data-tone='accent'][data-brand='codex'] { background-color: var(--notre-color-maker-openai); }
    & [data-tone='accent'][data-brand='opencode'] { background-color: var(--notre-color-maker-opencode); }
    & [data-tone='accent'][data-brand='google'] { background-color: var(--notre-color-maker-google); }
    & [data-tone='accent']:is([data-brand='mistral'], [data-brand='vibe']) { background-color: var(--notre-color-maker-mistral); }
    & [data-tone='accent'][data-brand='deepseek'] { background-color: var(--notre-color-maker-deepseek); }
  }
}
`
