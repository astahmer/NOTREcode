import { Html } from '@effect/ui/html'

export const FileHeadRef = Html.ref('DiffFileHead', 'button')

export const DiffSpotUnderRef = Html.ref('DiffSpotUnder', 'div')

export const diffSpotUnderKeyOf = (path: string, hunkIndex: number, rowIndex: number): string => JSON.stringify([path, hunkIndex, rowIndex])
