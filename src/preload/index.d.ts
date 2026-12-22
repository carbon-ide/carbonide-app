import type { CarbonideApi } from '../shared/ipc'

declare global {
  interface Window {
    carbonide: CarbonideApi
  }
}

export {}
