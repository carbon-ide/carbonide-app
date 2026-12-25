import { createHostRuntime, type HostPort } from './runtime'

const runsDir = process.env.CARBONIDE_AGENT_RUNS_DIR
const runtime = createHostRuntime(runsDir ? { runsDir } : {})

process.parentPort?.on('message', (event) => {
  const [nextPort] = event.ports
  if (nextPort) {
    runtime.attachPort(nextPort as HostPort)
  }
})
