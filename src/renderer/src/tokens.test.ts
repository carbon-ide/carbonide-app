/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const rendererDir = dirname(fileURLToPath(import.meta.url))
const tokensCss = readFileSync(join(rendererDir, 'tokens.css'), 'utf8')
const stylesCss = readFileSync(join(rendererDir, 'styles.css'), 'utf8')
const mainTsx = readFileSync(join(rendererDir, 'main.tsx'), 'utf8')

const sharedTokenNames = [
  '--color-bg',
  '--color-panel',
  '--color-raised',
  '--color-sunken',
  '--color-stroke',
  '--color-stroke-strong',
  '--color-text',
  '--color-text-weak',
  '--color-primary',
  '--color-on-primary',
  '--color-secondary',
  '--color-on-secondary',
  '--color-danger',
  '--color-on-danger',
  '--color-warning',
  '--color-success',
  '--font-ui',
  '--font-code',
  '--radius-button',
  '--radius-control',
  '--control-height',
  '--stroke-width',
  '--gap-1',
  '--gap-2',
  '--gap-3',
  '--text-sm',
  '--text-md',
  '--text-lg'
] as const

const graphiteValues: Record<(typeof sharedTokenNames)[number], string> = {
  '--color-bg': '#101114',
  '--color-panel': '#181a1e',
  '--color-raised': '#202228',
  '--color-sunken': '#0e0f12',
  '--color-stroke': '#3a3e48',
  '--color-stroke-strong': '#6e7686',
  '--color-text': '#e2e4ea',
  '--color-text-weak': '#949aa8',
  '--color-primary': '#f4f5f7',
  '--color-on-primary': '#121316',
  '--color-secondary': '#3a3e48',
  '--color-on-secondary': '#e2e4ea',
  '--color-danger': '#c45454',
  '--color-on-danger': '#ffffff',
  '--color-warning': '#d6a448',
  '--color-success': '#6eb082',
  '--font-ui': '"Switzer", sans-serif',
  '--font-code': '"JetBrains Mono", monospace',
  '--radius-button': '6px',
  '--radius-control': '8px',
  '--control-height': '28px',
  '--stroke-width': '1px',
  '--gap-1': '4px',
  '--gap-2': '8px',
  '--gap-3': '12px',
  '--text-sm': '11px',
  '--text-md': '13px',
  '--text-lg': '16px'
}

const componentOnlyNames = [
  '--color-label',
  '--color-primary-hover',
  '--color-primary-pressed',
  '--color-on-success',
  '--color-field-hover',
  '--color-toggle-pressed',
  '--radius-toggle',
  '--flow-if-fill',
  '--flow-if-stroke',
  '--flow-loop-fill',
  '--flow-loop-stroke',
  '--flow-try-fill',
  '--flow-try-stroke',
  '--flow-return-fill',
  '--flow-return-stroke',
  '--flow-merge-fill',
  '--flow-merge-stroke',
  '--flow-statement-fill',
  '--flow-statement-stroke',
  '--flow-other-fill',
  '--flow-other-stroke'
] as const

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function declarations(css: string): Map<string, string> {
  const map = new Map<string, string>()
  const pattern = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi
  for (const match of stripComments(css).matchAll(pattern)) {
    const name = match[1]
    const value = match[2]
    if (name && value) {
      map.set(name, value.trim())
    }
  }
  return map
}

function firstBlock(css: string, selector: string): string {
  const source = stripComments(css)
  const start = source.indexOf(selector)
  if (start < 0) {
    throw new Error(`Missing selector ${selector}`)
  }
  const open = source.indexOf('{', start)
  const close = source.indexOf('}', open)
  return source.slice(open + 1, close)
}

describe('shared CSS tokens', () => {
  it('loads styles.css from the renderer entry', () => {
    expect(mainTsx).toMatch(/import\s+['"]\.\/styles\.css['"]/)
  })

  it('imports the shared token file from styles.css', () => {
    expect(stylesCss.startsWith("@import './tokens.css';")).toBe(true)
  })

  it('defines every shared name in tokens.css with the graphite values', () => {
    const graphite = declarations(firstBlock(tokensCss, ':root'))
    for (const name of sharedTokenNames) {
      expect(graphite.get(name), name).toBe(graphiteValues[name])
    }
  })

  it('includes the light docs theme block', () => {
    expect(tokensCss).toContain('[data-theme="docs"]')
    const docs = declarations(firstBlock(tokensCss, '[data-theme="docs"]'))
    expect(docs.get('--color-bg')).toBe('#f6f7fa')
    expect(docs.get('--color-text')).toBe('#1c1e26')
  })

  it('does not redeclare shared names in styles.css', () => {
    const local = declarations(stylesCss)
    for (const name of sharedTokenNames) {
      expect(local.has(name), name).toBe(false)
    }
  })

  it('keeps component-only values in styles.css', () => {
    const local = declarations(stylesCss)
    for (const name of componentOnlyNames) {
      expect(local.has(name), name).toBe(true)
      expect(tokensCss.includes(`${name}:`)).toBe(false)
    }
  })

  it('paints the shell from shared variable names', () => {
    expect(stylesCss).toContain('background: var(--color-bg)')
    expect(stylesCss).toContain('color: var(--color-text)')
    expect(stylesCss).toContain('font-family: var(--font-ui)')
    expect(stylesCss).toContain('min-height: var(--control-height)')
    expect(stylesCss).toContain('border-radius: var(--radius-button)')
    expect(stylesCss).toContain('border-radius: var(--radius-control)')
  })

  it('exposes the same graphite values on :root after both files load', () => {
    const style = document.createElement('style')
    style.textContent = `:root {${firstBlock(tokensCss, ':root')}}\n:root {${firstBlock(stylesCss, ':root')}}`
    document.head.append(style)

    const computed = getComputedStyle(document.documentElement)
    expect(computed.getPropertyValue('--color-bg').trim().toLowerCase()).toBe('#101114')
    expect(computed.getPropertyValue('--color-text').trim().toLowerCase()).toBe('#e2e4ea')
    expect(computed.getPropertyValue('--font-ui').trim()).toMatch(/Switzer/)
    expect(computed.getPropertyValue('--radius-button').trim()).toBe('6px')
    expect(computed.getPropertyValue('--color-label').trim().toLowerCase()).toBe('#a2a8b0')

    style.remove()
  })
})
