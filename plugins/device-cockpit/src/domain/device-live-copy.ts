/* oxlint-disable antislop/no-export-bag -- the live-view message helpers are read together by the live screen, its runtime and their tests; a namespace class would only add a level between them. */
export const LIVE_CONNECTING_TEXT = 'Connecting video…'
export const LIVE_WAITING_TEXT = 'Waiting for device video…'
export const LIVE_RECONNECT_LABEL = 'Reconnect'
export const LIVE_PROGRESS_LABEL = 'Step 2 of 2: connect video'
export const LIVE_STREAM_FAILED_TEXT = 'Stream failed.'

export const liveInputDisconnectedText = (reason: string | null): string =>
  reason === null || reason === '' ? 'Input disconnected, reconnecting…' : `Input disconnected (${reason}), reconnecting…`

export const LIVE_RETRY_STOPPED_RECEIVING = 'Device stream stopped receiving video. Reconnecting…'
export const LIVE_RETRY_CONNECTION_FAILED = 'Device stream connection failed. Reconnecting…'
export const LIVE_RETRY_DECODER_RESTARTED = 'Video decoder restarted.'

export const LIVE_ERROR_NO_VIDEO = 'No video received from the device. Reconnect to try again.'
export const LIVE_ERROR_COULD_NOT_RECEIVE = 'Could not receive the device stream. Reconnect to try again.'
export const LIVE_ERROR_COULD_NOT_DISPLAY = 'Could not display the device stream. Reconnect to try again.'
export const LIVE_ERROR_DEVICE_GONE = 'This device is no longer available. Open it again to continue.'
export const liveDecoderMessageText = (message: string): string => `Video decoder: ${message}`
export const liveLeaseEndedText = (reason: string): string => `Device lease ended: ${reason}`

export const liveScreenAccessibleName = (platform: 'ios' | 'android'): string => (platform === 'ios' ? 'iOS Simulator screen' : 'Android Emulator screen')
