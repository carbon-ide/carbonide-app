import { readFileSync, writeFileSync } from 'node:fs'
import { Agent, CursorAgentError } from '@cursor/sdk'

const mode = process.env.CURSOR_AGENT_MODE
const promptPath = process.env.CURSOR_AGENT_PROMPT_PATH
const prompt = promptPath ? readFileSync(promptPath, 'utf8') : process.env.CURSOR_AGENT_PROMPT
const apiKey = process.env.CURSOR_API_KEY
const cwd = process.env.CURSOR_AGENT_CWD || process.cwd()
const resultPath = process.env.CURSOR_AGENT_RESULT_PATH

if (!apiKey) {
  console.error('CURSOR_API_KEY is not available to this workflow')
  process.exit(1)
}
if (!prompt) {
  console.error('CURSOR_AGENT_PROMPT_PATH or CURSOR_AGENT_PROMPT is required')
  process.exit(1)
}
if (mode !== 'check' && mode !== 'apply') {
  console.error('CURSOR_AGENT_MODE must be check or apply')
  process.exit(1)
}

const tools =
  mode === 'check'
    ? ['read', 'grep', 'glob', 'ls']
    : ['read', 'grep', 'glob', 'ls', 'edit']

let agent
try {
  agent = await Agent.create({
    apiKey,
    model: { id: 'composer-2.5' },
    tools,
    local: { cwd, settingSources: [] }
  })
  const run = await agent.send(prompt)
  const result = await run.wait()
  if (result.status === 'error') {
    console.error(`Cursor agent run failed: ${result.id}`)
    process.exit(2)
  }
  const text = String(result.result ?? '')
  if (resultPath) writeFileSync(resultPath, text)
  console.log(`Cursor agent finished ${mode}`)
} catch (error) {
  if (error instanceof CursorAgentError) {
    console.error(`Cursor agent did not start: ${error.message}`)
    process.exit(1)
  }
  throw error
} finally {
  if (agent && typeof agent[Symbol.asyncDispose] === 'function') {
    await agent[Symbol.asyncDispose]()
  }
}
