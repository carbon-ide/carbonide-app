import { contextBridge } from 'electron'
import { APP_NAME, type CarbonideApi } from '../shared/shell'

export type { CarbonideApi }

const api: CarbonideApi = {
  appName: APP_NAME
}

export function exposeCarbonideApi(
  contextIsolated: boolean,
  expose: typeof contextBridge.exposeInMainWorld = contextBridge.exposeInMainWorld
): void {
  if (!contextIsolated) {
    throw new Error('Carbonide requires context isolation')
  }

  expose('carbonide', api)
}

if (typeof process.contextIsolated === 'boolean') {
  exposeCarbonideApi(process.contextIsolated)
}
