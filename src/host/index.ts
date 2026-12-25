import { HOST_MESSAGE } from '../shared/ipc'
import { createHostRuntime, type HostPort } from './runtime'

const runsDir = process.env.CARBONIDE_AGENT_RUNS_DIR
const runtime = createHostRuntime(runsDir ? { runsDir } : {})

process.parentPort?.on('message', (event) => {
  if (event.data?.type === HOST_MESSAGE.shutdown) {
    // A normal exit also lets the Claude SDK end any process it still has. A signal would not.
    void runtime.stop().finally(() => process.exit(0))
    return
  }
  const [nextPort] = event.ports
  if (nextPort) {
    runtime.attachPort(nextPort as HostPort)
  }
})
