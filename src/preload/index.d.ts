import type { CarbonideApi } from '../shared/shell'

declare global {
  interface Window {
    carbonide: CarbonideApi
  }
}

export {}
