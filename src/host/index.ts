import { createHostRuntime, type HostPort } from './runtime'

const runtime = createHostRuntime()

process.parentPort?.on('message', (event) => {
  const [nextPort] = event.ports
  if (nextPort) {
    runtime.attachPort(nextPort as HostPort)
  }
})
