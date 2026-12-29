import { css } from '@notrecode/design/css'

const FILE_TREE_LAYER_WIDTH = 'min(16rem, 40%)'
const layerWidthParts = /^min\((\d+(?:\.\d+)?)rem, (\d+(?:\.\d+)?)%\)$/u.exec(FILE_TREE_LAYER_WIDTH)
const FILE_TREE_WIDTH_REM = Number(layerWidthParts?.[1] ?? 0)
const FILE_TREE_WIDTH_PERCENT = Number(layerWidthParts?.[2] ?? 0)
const FILE_TREE_WIDTH_SHARE = FILE_TREE_WIDTH_PERCENT / 100
export const FILE_TREE_COLUMN_GAP_PX = 16

export const fileTreeLayerWidthOf = (availableWidth: number): number => Math.min(FILE_TREE_WIDTH_REM * 16, Math.max(0, availableWidth) * FILE_TREE_WIDTH_SHARE)

export const fileTreeLayerWidth = css.class({ width: FILE_TREE_LAYER_WIDTH })
