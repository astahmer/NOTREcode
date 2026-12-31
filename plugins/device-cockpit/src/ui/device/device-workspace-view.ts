import { SelectField } from '@notrecode/web-plugin/select-field'
import type { Renderer, View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { classes } from '@notrecode/web-plugin/design'
import { flatEnabled, threeDEnabled, threeDUnavailableReason } from '../../domain/device-3d.ts'
import type { DeviceDetail } from '../../domain/device-detail.ts'
import type { AccessibilitySnapshot } from '../../domain/device-info.ts'
import {
  androidFoldOptions,
  androidOrientationOptions,
  androidRotateOptions,
  appearanceTooltip,
  colorFilterOptions,
  duoShapeOptions,
  duoStanceOptions,
  formatEventTime,
  isDuoDevice,
  locationFixFromInput,
  locationPresets,
  nextAppearance,
  permissionOptions,
  supportsAndroidFold,
  supportsDuoFold,
  textSizeOptions,
  toggleOptions,
} from '../../domain/device-controls.ts'
import { controlIcons } from './device-controls-icons.ts'
import { DeviceWorkspaceMessage } from './device-workspace-message.ts'
import type { DeviceWorkspaceModel } from './device-workspace-model.ts'
import { availabilityOf } from './device-workspace-model.ts'
import { styles } from './device-workspace-styles.ts'
import type { DeviceInputControl, DeviceWorkspaceProps } from './device-workspace-types.ts'

type H = Html.H<DeviceWorkspaceMessage>

const Icon = (h: H, icon: string, extra?: string | false) => h.span.class(classes(icon, extra ?? false)).attr('aria-hidden', 'true')

export const menuTriggerRef = (menu: 'rotate' | 'textSize' | 'more') => Html.ref(`DeviceMenuTrigger-${menu}`, 'button')

const RailButton = (
  h: H,
  input: {
    readonly label: string
    readonly tip?: string
    readonly icon: string
    readonly pressed?: boolean
    readonly disabled?: boolean
    readonly onPress: DeviceWorkspaceMessage
    readonly testId?: string
    readonly ref?: Renderer.Ref<HTMLButtonElement>
  },
) => {
  const button = h.button
    .attr('type', 'button')
    .attr('aria-label', input.label)
    .attr('data-tip', input.tip ?? input.label)
    .attr('aria-pressed', input.pressed === undefined ? undefined : String(input.pressed))
    .attr('data-control', input.testId)
    .disabled(input.disabled === true)
    .class(classes(styles.railButton, input.pressed === true && styles.railButtonPressed))
    .on('click', input.onPress)
    .children(Icon(h, input.icon))
  return input.ref === undefined ? button : button.ref(input.ref)
}

const MenuItemButton = (
  h: H,
  input: {
    readonly label: string
    readonly icon: string
    readonly role?: 'menuitem' | 'menuitemradio'
    readonly checked?: boolean
    readonly danger?: boolean
    readonly disabled?: boolean
    readonly onPress: DeviceWorkspaceMessage
  },
) =>
  h.button
    .attr('type', 'button')
    .attr('role', input.role ?? 'menuitem')
    .attr('aria-label', input.label)
    .attr('aria-checked', input.role === 'menuitemradio' ? String(input.checked === true) : undefined)
    .disabled(input.disabled === true)
    .class(classes(styles.menuItem, input.danger === true && styles.menuItemDanger))
    .on('click', input.onPress)
    .children(
      input.role === 'menuitemradio'
        ? h.span
            .class(styles.menuItemCheck)
            .attr('aria-hidden', 'true')
            .children(input.checked === true ? Icon(h, controlIcons.check) : '')
        : Icon(h, input.icon),
      input.label,
    )

const Menu = (h: H, input: { readonly label: string; readonly items: ReadonlyArray<View.Content<DeviceWorkspaceMessage>> }) =>
  h.div
    .attr('role', 'menu')
    .attr('aria-label', input.label)
    .class(styles.menu)
    .children(...input.items)

export const DeviceRailView = (
  h: H,
  input: {
    readonly model: DeviceWorkspaceModel
    readonly props: DeviceWorkspaceProps
    readonly detail: DeviceDetail | null
    readonly control: DeviceInputControl | null
  },
) => {
  const { model, props, detail, control } = input
  const availability = availabilityOf(model, props)
  const visible = availability.visible
  const inputReady = control !== null && visible
  const busy = model.pendingAction !== null
  const canAct = detail !== null && !busy && visible
  const streaming = availability.streaming
  const platform = props.platform
  const openMenu = model.openMenu

  const rotateButton =
    platform === 'ios'
      ? RailButton(h, {
          label: 'Rotate device',
          icon: controlIcons.rotate,
          disabled: !inputReady,
          onPress: DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'rotate' } }),
          testId: 'rotate',
        })
      : h.div.class(styles.menuWrap).children(
          RailButton(h, {
            label: 'Rotate device',
            icon: controlIcons.rotate,
            disabled: !canAct,
            onPress: DeviceWorkspaceMessage.ToggledMenu({ menu: 'rotate' }),
            testId: 'rotate',
            ref: menuTriggerRef('rotate'),
          }),
          openMenu === 'rotate' &&
            Menu(h, {
              label: 'Rotate device',
              items: androidRotateOptions.map(option =>
                MenuItemButton(h, {
                  label: option.label,
                  icon: '',
                  disabled: !canAct,
                  onPress: DeviceWorkspaceMessage.PickedRotateOption({ value: option.value }),
                }),
              ),
            }),
        )

  const appearance = detail?.appearance ?? null
  const appearanceAction: DeviceWorkspaceMessage = DeviceWorkspaceMessage.RequestedAction({
    action: { _tag: 'setAppearance', value: nextAppearance(appearance) },
  })

  const appearanceButton = RailButton(h, {
    label: appearanceTooltip(appearance),
    icon: appearance === 'dark' ? controlIcons.sun : controlIcons.moon,
    disabled: !canAct || appearance === null,
    onPress: appearanceAction,
    testId: 'appearance',
  })

  const textSizeButton = h.div.class(styles.menuWrap).children(
    RailButton(h, {
      label: 'Device text size',
      icon: controlIcons.type,
      disabled: !canAct || detail?.textSize === null || detail?.textSize === undefined,
      onPress: DeviceWorkspaceMessage.ToggledMenu({ menu: 'textSize' }),
      testId: 'textSize',
      ref: menuTriggerRef('textSize'),
    }),
    openMenu === 'textSize' &&
      Menu(h, {
        label: 'Device text size',
        items: textSizeOptions.map(option =>
          MenuItemButton(h, {
            label: option.label,
            icon: '',
            role: 'menuitemradio',
            checked: detail?.textSize === option.value,
            disabled: !canAct,
            onPress: DeviceWorkspaceMessage.PickedTextSize({ value: option.value }),
          }),
        ),
      }),
  )

  const toolsButton = RailButton(h, {
    label: 'Device tools',
    icon: controlIcons.sliders,
    pressed: model.toolsOpen,
    onPress: DeviceWorkspaceMessage.ToggledTools(),
    testId: 'tools',
  })

  const screenshotButton = RailButton(h, {
    label: model.screenshotPending ? 'Capturing screenshot' : 'Save screenshot',
    icon: model.screenshotPending ? controlIcons.spinner : controlIcons.camera,
    disabled: !streaming || model.screenshotPending,
    onPress: DeviceWorkspaceMessage.RequestedScreenshot(),
    testId: 'screenshot',
  })

  const moreButton = h.div.class(styles.menuWrap).children(
    RailButton(h, {
      label: 'More device actions',
      icon: controlIcons.more,
      onPress: DeviceWorkspaceMessage.ToggledMenu({ menu: 'more' }),
      testId: 'more',
      ref: menuTriggerRef('more'),
    }),
    openMenu === 'more' &&
      Menu(h, {
        label: 'More device actions',
        items: [
          ...(props.onFloat === undefined
            ? []
            : [MenuItemButton(h, { label: 'Float device over chat', icon: controlIcons.float, onPress: DeviceWorkspaceMessage.ClickedFloat() })]),
          MenuItemButton(h, { label: 'Close device panel', icon: controlIcons.close, onPress: DeviceWorkspaceMessage.ClickedClosePanel() }),
          h.div.key('separator').class(styles.menuSeparator),
          MenuItemButton(h, {
            label: 'Power off device',
            icon: controlIcons.power,
            danger: true,
            disabled: model.powerOffPending,
            onPress: DeviceWorkspaceMessage.RequestedPowerOff(),
          }),
        ],
      }),
  )

  const reason = threeDUnavailableReason(availability)
  const can3d = threeDEnabled(availability)
  const canFlat = flatEnabled(availability)
  const threeDButton = RailButton(h, {
    label: '3D view',
    tip: reason ?? '3D view',
    icon: controlIcons.box,
    pressed: model.viewMode === '3d',
    disabled: !can3d,
    onPress: DeviceWorkspaceMessage.SelectedViewMode({ mode: '3d' }),
    testId: '3d',
  })
  const flatButton = RailButton(h, {
    label: 'Flat view',
    icon: controlIcons.smartphone,
    pressed: model.viewMode === 'flat',
    disabled: !canFlat,
    onPress: DeviceWorkspaceMessage.SelectedViewMode({ mode: 'flat' }),
    testId: 'flat',
  })
  const restoreButton =
    model.viewMode === '3d' &&
    RailButton(h, {
      label: 'Restore 3D view',
      icon: controlIcons.maximize,
      onPress: DeviceWorkspaceMessage.Restored3DView(),
      testId: 'restore',
    })

  return h.aside
    .attr('aria-label', 'Device controls')
    .class(model.openMenu === 'none' ? styles.rail : styles.railMenuOpen)
    .children(
      h.div.class(styles.railPill).children(
        RailButton(h, {
          label: 'Home',
          icon: controlIcons.home,
          disabled: !inputReady,
          onPress: DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'button', button: 'home' } }),
          testId: 'home',
        }),
        platform === 'android' &&
          RailButton(h, {
            label: 'Back',
            icon: controlIcons.back,
            disabled: !inputReady,
            onPress: DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'button', button: 'back' } }),
            testId: 'back',
          }),
        platform === 'android' &&
          RailButton(h, {
            label: 'Recents',
            icon: controlIcons.recents,
            disabled: !inputReady,
            onPress: DeviceWorkspaceMessage.RequestedInput({ event: { _tag: 'button', button: 'recents' } }),
            testId: 'recents',
          }),
        rotateButton,
        h.div.class(styles.railDivider).attr('aria-hidden', 'true'),
        appearanceButton,
        textSizeButton,
        toolsButton,
        screenshotButton,
        moreButton,
        h.div.class(styles.railDivider).attr('aria-hidden', 'true'),
        reason !== null && !can3d
          ? h.span.attr('role', 'group').attr('aria-label', reason).attr('data-tip', reason).attr('tabindex', '0').class(styles.railWrap).children(threeDButton)
          : threeDButton,
        flatButton,
        restoreButton,
      ),
    )
}

const iconOfShape = (shape: string) => {
  switch (shape) {
    case 'closed':
      return controlIcons.closed
    case 'open':
      return controlIcons.open
    case 'book':
      return controlIcons.book
    default:
      return controlIcons.laptop
  }
}

const iconOfStance = (stance: string) => (stance === 'tent' ? controlIcons.tent : controlIcons.laptop)

export const DeviceFoldControlsView = (
  h: H,
  input: {
    readonly model: DeviceWorkspaceModel
    readonly props: DeviceWorkspaceProps
    readonly detail: DeviceDetail | null
    readonly control: DeviceInputControl | null
  },
) => {
  const { model, props, detail, control } = input
  const availability = availabilityOf(model, props)
  const visible = availability.visible
  const busy = model.pendingAction !== null
  const inputReady = control !== null && visible
  const streaming = availability.streaming
  const fold = detail?.fold

  if (props.platform === 'ios' && (supportsDuoFold(detail) || isDuoDevice(props.deviceName))) {
    const disabled = !inputReady || busy || detail === null || !visible
    const shapes = duoShapeOptions(fold?.stance ?? null)
    return h.div
      .attr('role', 'group')
      .attr('aria-label', 'iPhone Duo stands')
      .class(styles.foldWrap)
      .children(
        h.span.class(styles.foldLabel).children('iPhone Duo stands'),
        h.div
          .class(styles.foldGroup)
          .attr('role', 'group')
          .attr('aria-label', 'Fold shape')
          .children(
            ...shapes.map(shape =>
              h.button
                .key(shape.value)
                .attr('type', 'button')
                .attr('aria-label', shape.label)
                .attr('data-tip', shape.label)
                .attr('aria-pressed', String(fold?.shape === shape.value))
                .disabled(disabled)
                .class(classes(styles.foldButton, fold?.shape === shape.value && styles.railButtonPressed))
                .on('click', DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setDuoFoldShape', shape: shape.value } }))
                .children(Icon(h, iconOfShape(shape.value))),
            ),
          ),
        h.div
          .class(styles.foldGroup)
          .attr('role', 'group')
          .attr('aria-label', 'Device stance')
          .children(
            ...duoStanceOptions.map(stance =>
              h.button
                .key(stance.value)
                .attr('type', 'button')
                .attr('aria-label', stance.label)
                .attr('data-tip', stance.label)
                .attr('aria-pressed', String(fold?.stance === stance.value))
                .disabled(disabled)
                .class(classes(styles.foldButton, fold?.stance === stance.value && styles.railButtonPressed))
                .on('click', DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setDuoStance', stance: stance.value } }))
                .children(Icon(h, iconOfStance(stance.value))),
            ),
          ),
        model.foldError !== null &&
          h.span.attr('role', 'img').attr('aria-label', model.foldError).attr('data-tip', model.foldError).class(styles.foldAlert).children('!'),
      )
  }

  if (props.platform === 'android' && supportsAndroidFold(detail)) {
    const disabled = busy || !streaming || detail === null || !visible
    return h.div
      .attr('role', 'group')
      .attr('aria-label', 'Android fold controls')
      .class(styles.foldWrap)
      .children(
        h.div
          .class(styles.foldGroup)
          .attr('role', 'group')
          .attr('aria-label', 'Android fold controls')
          .children(
            ...androidFoldOptions.map(option =>
              h.button
                .key(option.value)
                .attr('type', 'button')
                .attr('aria-label', option.label)
                .attr('data-tip', option.label)
                .attr('aria-pressed', String(fold?.posture === option.value))
                .disabled(disabled)
                .class(classes(styles.foldButton, fold?.posture === option.value && styles.railButtonPressed))
                .on('click', DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setFoldPosture', posture: option.value } }))
                .children(Icon(h, option.value === 'closed' ? controlIcons.closed : controlIcons.open)),
            ),
          ),
        model.foldError !== null &&
          h.span.attr('role', 'img').attr('aria-label', model.foldError).attr('data-tip', model.foldError).class(styles.foldAlert).children('!'),
      )
  }

  return null
}

const picked = <Value extends string>(options: ReadonlyArray<{ readonly value: Value }>, value: string): Value | null =>
  options.find(option => option.value === value)?.value ?? null

const Spinner = (h: H) => h.span.class(controlIcons.spinner).attr('aria-hidden', 'true')

const Switch = (
  h: H,
  input: {
    readonly label: string
    readonly checked: boolean
    readonly disabled: boolean
    readonly onPress: DeviceWorkspaceMessage
  },
) =>
  h.button
    .attr('type', 'button')
    .attr('role', 'switch')
    .attr('aria-label', input.label)
    .attr('data-tip', input.label)
    .attr('aria-checked', String(input.checked))
    .disabled(input.disabled)
    .class(styles.switch)
    .on('click', input.onPress)
    .children(h.span.class(styles.switchKnob).attr('aria-hidden', 'true'))

const ToolButton = (
  h: H,
  input: {
    readonly label: string
    readonly disabled?: boolean
    readonly ghost?: boolean
    readonly type?: 'button' | 'submit'
    readonly onPress?: DeviceWorkspaceMessage
  },
) => {
  const button = h.button
    .attr('type', input.type ?? 'button')
    .disabled(input.disabled === true)
    .class(input.ghost === true ? styles.ghostButton : styles.button)
    .children(input.label)
  return input.onPress === undefined ? button : button.on('click', input.onPress)
}

const TextInput = (
  h: H,
  input: {
    readonly value: string
    readonly placeholder: string
    readonly label: string
    readonly disabled: boolean
    readonly onInput: (value: string) => DeviceWorkspaceMessage
  },
) =>
  h.input
    .attr('type', 'text')
    .attr('placeholder', input.placeholder)
    .attr('aria-label', input.label)
    .attr('autocomplete', 'off')
    .attr('spellcheck', 'false')
    .value(input.value)
    .disabled(input.disabled)
    .class(styles.inputSmall)
    .on('input', ({ value }) => input.onInput(value))

const Select = (
  h: H,
  input: {
    readonly label: string
    readonly value: string
    readonly placeholder: string
    readonly options: ReadonlyArray<{ readonly value: string; readonly label: string }>
    readonly disabled: boolean
    readonly onChange: (value: string) => DeviceWorkspaceMessage
  },
) =>
  SelectField(h, {
    key: input.label,
    props: {
      id: 'device-' + input.label.toLowerCase().replaceAll(' ', '-'),
      label: input.label,
      value: input.value,
      disabled: input.disabled,
      placeholder: input.placeholder,
      options: input.options,
    },
    onEmit: ({ value }) => input.onChange(value),
  })

export const DeviceToolsPanelView = (
  h: H,
  input: {
    readonly model: DeviceWorkspaceModel
    readonly props: DeviceWorkspaceProps
    readonly detail: DeviceDetail | null
  },
) => {
  const { model, props, detail } = input
  const platform = props.platform
  const availability = availabilityOf(model, props)
  const visible = availability.visible
  const busy = model.pendingAction !== null
  const controlsDisabled = busy || detail === null || !visible
  const overlayDisabled = !visible
  const foreground = model.foregroundApp?.trim() ?? ''
  const hasForeground = foreground !== ''
  const resolvedPermissionApp = model.permissionAppId.trim() !== '' ? model.permissionAppId.trim() : foreground
  const locationFix = locationFixFromInput(model.latitude, model.longitude)
  const topError = model.actionError ?? model.detailFailed
  const heading = platform === 'ios' ? 'Simulator' : 'Emulator'

  const actionButton = (action: Parameters<typeof DeviceWorkspaceMessage.RequestedAction>[0]['action'], disabled: boolean, label: string) =>
    ToolButton(h, {
      label,
      disabled,
      onPress: DeviceWorkspaceMessage.RequestedAction({ action }),
    })

  const toggleRow = (setting: ReturnType<typeof toggleOptions>[number]['value'], label: string) => {
    const value = detail === null ? null : detail[setting]
    return h.div
      .key(setting)
      .class(styles.row)
      .children(
        h.span.class(styles.label).children(label),
        Switch(h, {
          label,
          checked: value === true,
          disabled: controlsDisabled || value === null || value === undefined,
          onPress: DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setToggle', setting, value: value !== true } }),
        }),
      )
  }

  const appSection = h.section
    .key('app')
    .class(styles.section)
    .children(
      h.h3.class(styles.sectionHead).children('App'),
      h.div.class(styles.row).children(
        h.span.class(styles.label).children('Foreground'),
        h.div.class(styles.foregroundRow).children(
          h.span
            .class(classes(styles.mono, styles.foregroundApp))
            .attr('data-foreground-app', foreground)
            .attr('data-tip', hasForeground ? foreground : undefined)
            .children(hasForeground ? foreground : '-'),
          hasForeground && actionButton({ _tag: 'terminateApp', appId: foreground }, controlsDisabled, 'Terminate'),
          hasForeground && actionButton({ _tag: 'launchApp', appId: foreground }, controlsDisabled, 'Relaunch'),
        ),
      ),
      h.form
        .class(styles.form)
        .on('submit', DeviceWorkspaceMessage.SubmittedOpenUrl())
        .children(
          h.div.class(styles.field).children(
            TextInput(h, {
              value: model.openUrl,
              placeholder: 'https://… or myapp://',
              label: 'Open URL',
              disabled: controlsDisabled,
              onInput: value => DeviceWorkspaceMessage.UpdatedOpenUrl({ value }),
            }),
          ),
          ToolButton(h, { label: 'Open', type: 'submit', disabled: controlsDisabled || model.openUrl.trim() === '' }),
        ),
      h.form
        .class(styles.form)
        .on('submit', DeviceWorkspaceMessage.SubmittedLaunchApp())
        .children(
          h.div.class(styles.field).children(
            TextInput(h, {
              value: model.launchApp,
              placeholder: platform === 'ios' ? 'Bundle ID to launch' : 'Package name to launch',
              label: platform === 'ios' ? 'Bundle ID to launch' : 'Package name to launch',
              disabled: controlsDisabled,
              onInput: value => DeviceWorkspaceMessage.UpdatedLaunchApp({ value }),
            }),
          ),
          ToolButton(h, { label: 'Launch', type: 'submit', disabled: controlsDisabled || model.launchApp.trim() === '' }),
        ),
    )

  const appearance = detail?.appearance ?? null
  const liquidGlass = detail?.liquidGlass ?? null
  const colorFilter = detail?.colorFilter ?? ''
  const platformSection = h.section
    .key('platform')
    .class(styles.section)
    .children(
      h.h3.class(styles.sectionHead).children(heading),
      h.div.class(styles.row).children(
        h.span.class(styles.label).children('Appearance'),
        h.div
          .attr('role', 'group')
          .attr('aria-label', 'Appearance')
          .class(styles.toggleGroup)
          .children(
            ...(['light', 'dark'] as const).map(value =>
              h.button
                .key(value)
                .attr('type', 'button')
                .attr('aria-label', value === 'light' ? 'Light' : 'Dark')
                .attr('aria-pressed', String(appearance === value))
                .disabled(controlsDisabled || appearance === null)
                .class(classes(styles.toggleOption, appearance === value && styles.toggleOptionPressed))
                .on('click', DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setAppearance', value } }))
                .children(value === 'light' ? 'Light' : 'Dark'),
            ),
          ),
      ),
      h.div.class(styles.row).children(
        h.span.class(styles.label).children('Text size'),
        Select(h, {
          label: 'Text size',
          value: detail?.textSize ?? '',
          placeholder: 'Unknown',
          options: textSizeOptions,
          disabled: controlsDisabled,
          onChange: value => {
            const pickedValue = picked(textSizeOptions, value)
            return pickedValue === null
              ? DeviceWorkspaceMessage.OverlayToggledNoop()
              : DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setTextSize', value: pickedValue } })
          },
        }),
      ),
      platform === 'ios' &&
        h.div.class(styles.row).children(
          h.span.class(styles.label).children('Liquid Glass'),
          h.div
            .attr('role', 'group')
            .attr('aria-label', 'Liquid Glass')
            .class(styles.toggleGroup)
            .children(
              ...(['clear', 'tinted'] as const).map(value =>
                h.button
                  .key(value)
                  .attr('type', 'button')
                  .attr('aria-label', value === 'clear' ? 'Clear' : 'Tinted')
                  .attr('aria-pressed', String(liquidGlass === value))
                  .disabled(controlsDisabled || liquidGlass === null)
                  .class(classes(styles.toggleOption, liquidGlass === value && styles.toggleOptionPressed))
                  .on('click', DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setLiquidGlass', value } }))
                  .children(value === 'clear' ? 'Clear' : 'Tinted'),
              ),
            ),
        ),
      platform === 'ios' &&
        h.div.class(styles.row).children(
          h.span.class(styles.label).children('Color filter'),
          Select(h, {
            label: 'Color filter',
            value: colorFilter,
            placeholder: 'Unknown',
            options: colorFilterOptions,
            disabled: controlsDisabled,
            onChange: value => {
              const pickedValue = picked(colorFilterOptions, value)
              return pickedValue === null
                ? DeviceWorkspaceMessage.OverlayToggledNoop()
                : DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setColorFilter', value: pickedValue } })
            },
          }),
        ),
      platform === 'android' &&
        h.div.class(styles.row).children(
          h.span.class(styles.label).children('Orientation'),
          Select(h, {
            label: 'Orientation',
            value: '',
            placeholder: 'Rotate to…',
            options: androidOrientationOptions,
            disabled: controlsDisabled,
            onChange: value => {
              const pickedValue = picked(androidOrientationOptions, value)
              return pickedValue === null
                ? DeviceWorkspaceMessage.OverlayToggledNoop()
                : DeviceWorkspaceMessage.RequestedAction({ action: { _tag: 'setOrientation', value: pickedValue } })
            },
          }),
        ),
      ...toggleOptions(platform).map(option => toggleRow(option.value, option.label)),
    )

  const accessibilitySection = h.section
    .key('accessibility')
    .class(styles.section)
    .children(
      h.h3.class(styles.sectionHead).children('Accessibility'),
      h.div.class(styles.row).children(
        h.span.class(styles.label).children('Overlay element frames'),
        Switch(h, {
          label: 'Overlay element frames',
          checked: model.overlayOn,
          disabled: overlayDisabled,
          onPress: DeviceWorkspaceMessage.ToggledOverlay(),
        }),
      ),
      model.accessibilityError !== null && h.p.class(styles.hint).children(model.accessibilityError),
    )

  const locationSection = h.section
    .key('location')
    .class(styles.section)
    .children(
      h.h3.class(styles.sectionHead).children('Location'),
      h.div.class(styles.form).children(
        h.div.class(styles.field).children(
          TextInput(h, {
            value: model.latitude,
            placeholder: 'Latitude',
            label: 'Latitude',
            disabled: controlsDisabled,
            onInput: value => DeviceWorkspaceMessage.UpdatedLatitude({ value }),
          }),
        ),
        h.div.class(styles.field).children(
          TextInput(h, {
            value: model.longitude,
            placeholder: 'Longitude',
            label: 'Longitude',
            disabled: controlsDisabled,
            onInput: value => DeviceWorkspaceMessage.UpdatedLongitude({ value }),
          }),
        ),
      ),
      Select(h, {
        label: 'Location preset',
        value: '',
        placeholder: 'Preset…',
        options: locationPresets.map(preset => ({ value: preset.id, label: preset.label })),
        disabled: controlsDisabled,
        onChange: value => (value === '' ? DeviceWorkspaceMessage.OverlayToggledNoop() : DeviceWorkspaceMessage.PickedLocationPreset({ presetId: value })),
      }),
      h.div.class(styles.row).children(
        h.div.class(styles.row).children(
          ToolButton(h, {
            label: 'Set',
            disabled: controlsDisabled || locationFix === null,
            onPress: DeviceWorkspaceMessage.SubmittedLocation(),
          }),
          platform === 'ios' &&
            ToolButton(h, {
              label: 'Clear',
              ghost: true,
              disabled: controlsDisabled,
              onPress: DeviceWorkspaceMessage.SubmittedClearLocation(),
            }),
        ),
      ),
    )

  const permissions = permissionOptions(platform)
  const permissionsSection = h.section
    .key('permissions')
    .class(styles.section)
    .children(
      h.h3.class(styles.sectionHead).children('Permissions'),
      TextInput(h, {
        value: model.permissionAppId,
        placeholder: hasForeground ? foreground : 'App ID',
        label: 'App ID',
        disabled: controlsDisabled,
        onInput: value => DeviceWorkspaceMessage.UpdatedPermissionAppId({ value }),
      }),
      Select(h, {
        label: 'Permission',
        value: model.permission,
        placeholder: '',
        options: permissions,
        disabled: controlsDisabled,
        onChange: value => {
          const pickedValue = picked(permissions, value)
          return pickedValue === null ? DeviceWorkspaceMessage.OverlayToggledNoop() : DeviceWorkspaceMessage.UpdatedPermission({ value: pickedValue })
        },
      }),
      h.div.class(styles.row).children(
        h.div.class(styles.row).children(
          ToolButton(h, {
            label: 'Grant',
            disabled: controlsDisabled || resolvedPermissionApp === '',
            onPress: DeviceWorkspaceMessage.SubmittedPermission({ decision: 'grant' }),
          }),
          ToolButton(h, {
            label: 'Revoke',
            disabled: controlsDisabled || resolvedPermissionApp === '',
            onPress: DeviceWorkspaceMessage.SubmittedPermission({ decision: 'revoke' }),
          }),
          platform === 'ios' &&
            ToolButton(h, {
              label: 'Reset',
              ghost: true,
              disabled: controlsDisabled || resolvedPermissionApp === '',
              onPress: DeviceWorkspaceMessage.SubmittedPermission({ decision: 'reset' }),
            }),
        ),
      ),
    )

  let pushSection: View.Content<DeviceWorkspaceMessage> | null = null
  let eventLogSection: View.Content<DeviceWorkspaceMessage> | null = null
  if (platform === 'ios') {
    pushSection = h.section
      .key('push')
      .class(styles.section)
      .children(
        h.h3.class(styles.sectionHead).children('Push notification'),
        h.div.class(styles.form).children(
          h.div.class(styles.field).children(
            TextInput(h, {
              value: model.pushText,
              placeholder: 'Notification text',
              label: 'Notification text',
              disabled: controlsDisabled || !hasForeground,
              onInput: value => DeviceWorkspaceMessage.UpdatedPushText({ value }),
            }),
          ),
          ToolButton(h, {
            label: 'Send',
            disabled: controlsDisabled || !hasForeground,
            onPress: DeviceWorkspaceMessage.SubmittedPush(),
          }),
        ),
        !hasForeground && h.p.class(styles.hint).children('Open an app first.'),
      )

    eventLogSection = h.section
      .key('event-log')
      .class(styles.section)
      .children(
        h.button
          .attr('type', 'button')
          .attr('aria-expanded', String(model.eventLogOpen))
          .attr('aria-controls', 'device-event-log')
          .disabled(controlsDisabled)
          .class(styles.eventButton)
          .on('click', DeviceWorkspaceMessage.ToggledEventLog())
          .children(
            h.span
              .class(classes(styles.chevron, model.eventLogOpen && styles.chevronOpen))
              .attr('aria-hidden', 'true')
              .children(Icon(h, controlIcons.chevron)),
            'Event log',
          ),
        model.eventLogOpen &&
          h.div
            .attr('id', 'device-event-log')
            .class(styles.rowStack)
            .children(
              model.eventLogError !== null && h.p.class(styles.hint).children(model.eventLogError),
              model.eventLogEntries.length === 0
                ? h.p.class(styles.hint).children('No events yet.')
                : h.ol.class(styles.eventList).children(
                    ...model.eventLogEntries.map((entry, index) =>
                      h.li
                        .key(`${entry.at}-${index}`)
                        .class(styles.eventEntry)
                        .children(h.span.class(styles.eventTime).children(formatEventTime(entry.at)), h.span.children(entry.summary)),
                    ),
                  ),
            ),
      )
  }

  const sections: Array<View.Content<DeviceWorkspaceMessage>> = [
    appSection,
    platformSection,
    accessibilitySection,
    locationSection,
    permissionsSection,
    ...(pushSection === null ? [] : [pushSection]),
    ...(eventLogSection === null ? [] : [eventLogSection]),
  ]

  return h.section
    .attr('aria-label', 'Tools')
    .class(styles.tools)
    .children(
      h.header
        .class(styles.toolsHeader)
        .children(
          h.span.class(styles.toolsTitle).children('Tools'),
          busy && Spinner(h),
          h.button
            .attr('type', 'button')
            .attr('aria-label', 'Close tools')
            .attr('data-tip', 'Close tools')
            .class(styles.closeTools)
            .on('click', DeviceWorkspaceMessage.ToggledTools())
            .children(Icon(h, controlIcons.close)),
        ),
      h.div
        .class(styles.toolsBody)
        .children(
          topError !== null && h.div.class(styles.banner).children(topError),
          model.detailReading && h.div.class(styles.loadingRow).children(Spinner(h), h.span.children('Reading device settings…')),
          ...sections,
        ),
    )
}

export const AccessibilityOverlayView = (h: H, snapshot: AccessibilitySnapshot | null) => {
  if (snapshot === null) {
    return null
  }
  return h.div
    .attr('aria-hidden', 'true')
    .attr('data-accessibility-overlay', '')
    .class(styles.overlay)
    .children(
      ...snapshot.elements.map(element =>
        h.div
          .key(element.id)
          .class(styles.overlayBox)
          .style({
            left: `${element.frame.x * 100}%`,
            top: `${element.frame.y * 100}%`,
            width: `${element.frame.width * 100}%`,
            height: `${element.frame.height * 100}%`,
          })
          .children(
            h.div.class(styles.overlayFill),
            h.span.class(styles.overlayLabel).children(element.label !== '' ? element.label : (element.value ?? element.role)),
          ),
      ),
    )
}
