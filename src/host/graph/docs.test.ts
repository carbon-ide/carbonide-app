import { describe, expect, it } from 'vitest'
import { parseFile } from './parse'

describe('doc comments', () => {
  it('reads the first sentence of JSDoc on functions, arrows, classes, and methods', () => {
    const parsed = parseFile(
      'lib/docs.ts',
      [
        '/** Greets a person. Extra detail. */',
        'export function greet(name: string) { return name }',
        '',
        '/** Adds two numbers. */',
        'export const add = (left: number, right: number) => left + right',
        '',
        '/** Renders a button. */',
        'export class Button {',
        '  /** Draws the label. */',
        '  render() { return null }',
        '}'
      ].join('\n')
    )

    expect(parsed.functions.find((fun) => fun.name === 'greet')?.doc).toBe('Greets a person.')
    expect(parsed.functions.find((fun) => fun.name === 'add')?.doc).toBe('Adds two numbers.')
    expect(parsed.classes[0]?.doc).toBe('Renders a button.')
    expect(parsed.functions.find((fun) => fun.name === 'render')?.doc).toBe('Draws the label.')
  })

  it('reads a file header comment and skips license, lint, and @ts- comments', () => {
    expect(
      parseFile(
        'lib/header.ts',
        ['/** Shared helpers for names. */', 'export function greet() { return null }'].join('\n')
      ).doc
    ).toBe('Shared helpers for names.')

    expect(
      parseFile(
        'lib/licensed.ts',
        [
          '/** Copyright 2026 Carbon. All rights reserved. */',
          '/* eslint-disable no-console */',
          '// @ts-nocheck',
          '/** Actual file docs. */',
          'export function greet() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Actual file docs.')

    expect(
      parseFile(
        'lib/tagged.ts',
        ['/** @license MIT */', '/** Shared helpers. */', 'export function greet() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'lib/directive.ts',
        ['// @ts-nocheck', '', '// Shared helpers.', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'lib/adjacent.ts',
        ['// @ts-nocheck', '// Shared helpers.', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'lib/joined.ts',
        ['// Shared helpers', '// for names.', 'export const value = 1'].join('\n')
      ).doc
    ).toBe('Shared helpers for names.')

    expect(
      parseFile(
        'lib/notice.ts',
        [
          '// Copyright 2026 Carbon.',
          '// Permission is hereby granted, free of charge, to any person obtaining a copy.',
          '/** Shared helpers. */',
          'export const value = 1'
        ].join('\n')
      ).doc
    ).toBe('Shared helpers.')

    expect(
      parseFile(
        'components/Button.tsx',
        ['"use client";', '/** Client button. */', 'export function Button() { return null }'].join(
          '\n'
        )
      ).doc
    ).toBe('Client button.')
  })

  it('returns null when a declaration or file has no usable comment', () => {
    const parsed = parseFile('lib/plain.ts', 'export function greet() { return null }\n')
    expect(parsed.doc).toBeNull()
    expect(parsed.functions[0]?.doc).toBeNull()
  })
})
