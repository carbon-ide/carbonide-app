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

    expect(
      parseFile(
        'lib/cached.ts',
        ["'use cache'", '/** Cached loader. */', 'export function load() { return null }'].join('\n')
      ).doc
    ).toBe('Cached loader.')

    expect(
      parseFile(
        'next-env.d.ts',
        [
          '/// <reference types="next" />',
          '/// <reference types="next/image-types/global" />',
          '/** Generated Next types. */'
        ].join('\n')
      ).doc
    ).toBe('Generated Next types.')
  })

  it('keeps linked names and ignores tag-only comments', () => {
    const parsed = parseFile(
      'lib/links.ts',
      [
        '/** Wraps {@link fetchUser} with a cache. */',
        'export function wrap() { return null }',
        '',
        '/** @param {string} name */',
        'export function named(name: string) { return name }'
      ].join('\n')
    )
    expect(parsed.functions.find((fun) => fun.name === 'wrap')?.doc).toBe(
      'Wraps {@link fetchUser} with a cache.'
    )
    expect(parsed.functions.find((fun) => fun.name === 'named')?.doc).toBeNull()

    expect(parseFile('next.config.mjs', "/** @type {import('next').NextConfig} */\nconst nextConfig = {}\n").doc).toBeNull()

    expect(
      parseFile(
        'lib/abbrev.ts',
        ['/** Formats a value, e.g. a date. Extra detail. */', 'export function format() { return null }'].join(
          '\n'
        )
      ).functions[0]?.doc
    ).toBe('Formats a value, e.g. a date.')
  })

  it('does not treat a continued string as a file directive', () => {
    expect(
      parseFile(
        'lib/continued.ts',
        ["'use client' /** Internal calculation. */ .toUpperCase();", '/** Real header. */'].join('\n')
      ).doc
    ).toBeNull()
  })

  it('keeps prose that only mentions copyright, license, or eslint', () => {
    expect(
      parseFile(
        'components/Footer.tsx',
        [
          '/** Site footer with the copyright notice and social links. */',
          'export function Footer() { return null }'
        ].join('\n')
      ).doc
    ).toBe('Site footer with the copyright notice and social links.')

    expect(
      parseFile('lib/license.ts', ['/** License key settings form. */', 'export const form = 1'].join('\n'))
        .doc
    ).toBe('License key settings form.')

    expect(
      parseFile(
        'lib/eslint.ts',
        ['/** ESLint rule for route names. */', 'export function rule() { return null }'].join('\n')
      ).doc
    ).toBe('ESLint rule for route names.')

    expect(
      parseFile('app/globals.css', ['/* stylelint-disable */', '/* Shared colors. */', 'body {}'].join('\n'))
        .doc
    ).toBe('Shared colors.')
  })

  it('caps a doc that has no sentence ending', () => {
    const body = 'x'.repeat(300)
    expect(parseFile('lib/long.ts', [`/** ${body} */`, 'export const value = 1'].join('\n')).doc).toBe(
      `${'x'.repeat(237)}...`
    )
  })

  it('returns null when a declaration or file has no usable comment', () => {
    const parsed = parseFile('lib/plain.ts', 'export function greet() { return null }\n')
    expect(parsed.doc).toBeNull()
    expect(parsed.functions[0]?.doc).toBeNull()
  })
})
