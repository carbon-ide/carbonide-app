import { describe, expect, it } from 'vitest'
import { rulePath } from './claude-rules'

describe('rulePath', () => {
  it('starts at the filesystem root and escapes pattern characters', () => {
    expect(rulePath('/home/me/app', 'linux')).toBe('//home/me/app')
    expect(rulePath('/home/me/[app] *?', 'linux')).toBe('//home/me/\\[app\\] \\*\\?')
    expect(rulePath('/home/me/back\\slash', 'darwin')).toBe('//home/me/back\\\\slash')
  })

  it('turns a Windows path into the form Claude matches', () => {
    expect(rulePath('C:\\Users\\me\\app', 'win32')).toBe('//c/Users/me/app')
    expect(rulePath('d:\\work\\[app]', 'win32')).toBe('//d/work/\\[app\\]')
  })
})
