import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { folderSetup, userSetup } from './agent-setup'

const folder = (): string => mkdtempSync(join(tmpdir(), 'carbonide-setup-'))

describe('folderSetup', () => {
  it('changes with a settings file, also behind a link out of the project', () => {
    const root = folder()
    const shared = join(folder(), 'mcp.json')
    const empty = folderSetup(root)
    writeFileSync(shared, '{}')
    symlinkSync(shared, join(root, '.mcp.json'))
    const linked = folderSetup(root)
    expect(linked).not.toBe(empty)
    writeFileSync(shared, '{"mcpServers":{}}')
    expect(folderSetup(root)).not.toBe(linked)
  })

  it.skipIf(process.platform === 'win32')('reads no device, pipe, or huge file', () => {
    const empty = folderSetup(folder())
    const device = folder()
    symlinkSync('/dev/null', join(device, '.mcp.json'))
    expect(folderSetup(device)).toBe(empty)
    const pipe = folder()
    execFileSync('mkfifo', [join(pipe, '.mcp.json')])
    expect(folderSetup(pipe)).toBe(empty)
    const huge = folder()
    writeFileSync(join(huge, '.mcp.json'), '')
    truncateSync(join(huge, '.mcp.json'), 33 * 1024 * 1024)
    expect(folderSetup(huge)).toBe(empty)
  })
})

describe('userSetup', () => {
  it('changes with the MCP servers but not with a counter in the same file', () => {
    const home = folder()
    const write = (value: unknown): void => writeFileSync(join(home, '.claude.json'), JSON.stringify(value))
    write({ numStartups: 1 })
    const before = userSetup(home)
    write({ numStartups: 2 })
    expect(userSetup(home)).toBe(before)
    write({ numStartups: 2, mcpServers: { docs: {} } })
    expect(userSetup(home)).not.toBe(before)
  })

  it.each([
    ['a table', '[mcp_servers.docs]\ncommand = "server-a"'],
    ['a quoted table', '["mcp_servers".docs]\ncommand = "server-a"'],
    ['a dotted key', 'mcp_servers.docs.command = "server-a"'],
    ['an inline table', 'mcp_servers = { docs = { command = "server-a" } }']
  ])('changes with an MCP server of Codex in %s, but not with another setting', (_name, server) => {
    const home = folder()
    mkdirSync(join(home, '.codex'))
    const setupOf = (toml: string): string => {
      writeFileSync(join(home, '.codex/config.toml'), toml)
      return userSetup(home)
    }
    const before = setupOf(`model = "gpt"\n${server}`)
    expect(setupOf(`model = "other"\n${server}\n[projects."/tmp/one"]\ntrust_level = "trusted"`)).toBe(before)
    expect(setupOf(`model = "gpt"\n${server.replace('server-a', 'server-b')}`)).not.toBe(before)
  })
})
