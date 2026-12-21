/** Plugin files import the layout's operations by this specifier (`plugin-api-modules.ts`); the contract lives in runtime-contracts. */
export {
  DeviceId,
  LayoutDocumentMissing,
  LayoutPresetMissing,
  LayoutStorageFailure,
  layoutGet,
  layoutOperations,
  layoutPresetsApply,
  layoutPresetsGet,
  layoutPresetsList,
  layoutPresetsRemove,
  layoutPresetsSave,
  layoutReset,
  layoutSet,
  PresetName,
  PresetSummary,
} from '@notrecode/runtime-contracts/layout-operations'
