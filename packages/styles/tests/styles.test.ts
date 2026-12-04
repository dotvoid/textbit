import { describe, test, expect } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import postcss, { type Rule } from 'postcss'

const root = resolve(__dirname, '..')
const css = (file: string) => readFileSync(join(root, 'css', file), 'utf8')

function sources(dir: string): string {
  return readdirSync(dir).map((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) {
      return sources(path)
    }
    return /\.(tsx?)$/.test(name) ? readFileSync(path, 'utf8') : ''
  }).join('\n')
}

function selectors(file: string): string[] {
  const out: string[] = []
  postcss.parse(css(file)).walkRules((rule: Rule) => {
    // Keyframe steps (50%, to) are not selectors
    if (rule.parent?.type === 'atrule' && /keyframes$/.test((rule.parent as { name: string }).name)) {
      return
    }
    out.push(...rule.selectors)
  })
  return out
}

/** The hooks named in code: data-tb='x', data-tb="x", data-tb={'x'} and 'data-tb': 'x' */
function hooks(code: string): Set<string> {
  const pattern = /data-tb=\{?(['"])([a-z-]+)\1\}?|(['"])data-tb\3\s*:\s*(['"])([a-z-]+)\4/g
  return new Set([...code.matchAll(pattern)].map((m) => m[2] ?? m[5]))
}

// A textbit attribute (data-tb, data-tb-*, data-spelling-*) or a tb- class
const HOOK = /\[data-(?:tb|spelling)(?:-[\w-]+)?\s*(?:[~|^$*]?=|\])|\.tb-[\w-]/

/**
 * Splits a selector at the top level, outside brackets, parentheses and
 * quotes: into selectors at commas, or into compounds at combinators, each
 * with the combinator before it
 */
function split(selector: string, at: 'comma' | 'combinator'): { part: string, before: string }[] {
  const out: { part: string, before: string }[] = []
  let part = ''
  let before = ''
  let pending = ''
  let depth = 0
  let quote = ''
  const push = () => {
    if (part) {
      out.push({ part, before })
    }
    part = ''
  }

  for (const char of selector) {
    if (quote) {
      quote = char === quote ? '' : quote
    } else if (char === '"' || char === '\'') {
      quote = char
    } else if (char === '[' || char === '(') {
      depth++
    } else if (char === ']' || char === ')') {
      depth--
    } else if (depth === 0 && at === 'comma' && char === ',') {
      push()
      continue
    } else if (depth === 0 && at === 'combinator' && /[\s>+~]/.test(char)) {
      if (part) {
        push()
        pending = ' '
      }
      pending = /[>+~]/.test(char) ? char : pending
      continue
    }
    if (!part && at === 'combinator') {
      before = pending
      pending = ''
    }
    part += char
  }
  push()
  return out.map(({ part, before }) => ({ part: part.trim(), before }))
}

/** A compound without what is in quotes or parentheses, such as :not(.tb-x) */
function plain(compound: string): string {
  let out = compound.replace(/(['"])(?:\\.|(?!\1).)*\1/g, '""')
  while (/\([^()]*\)/.test(out)) {
    out = out.replace(/\([^()]*\)/g, '')
  }
  return out
}

/**
 * Whether a selector reaches only textbit: each compound in it carries a
 * textbit hook or is inside an element that does. A sibling shares the
 * parent of the element before it, so it is inside only if that is.
 */
function isScoped(selector: string): boolean {
  return split(selector, 'comma').every(({ part: one }) => {
    let parentInside = false
    let previousInside = false
    for (const { part, before } of split(one, 'combinator')) {
      if (before === ' ' || before === '>') {
        parentInside = previousInside
      }
      previousInside = parentInside || HOOK.test(plain(part))
      if (!previousInside) {
        return false
      }
    }
    return true
  })
}

describe('textbit-styles', () => {
  test.each(['fonts.css', 'variables.css', 'editor.css', 'plugins.css', 'index.css'])('%s parses', (file) => {
    expect(() => postcss.parse(css(file))).not.toThrow()
  })

  test('styles every part of textbit\'s own UI', () => {
    const emitted = hooks(sources(resolve(root, '../textbit/lib')))
    const styled = css('editor.css')
    const missing = [...emitted].filter((hook) => !styled.includes(`[data-tb="${hook}"]`))

    expect(emitted.size).toBeGreaterThan(10)
    expect(missing).toEqual([])
  })

  test('styles every class the plugins render', () => {
    const code = sources(resolve(root, '../plugins/lib'))
    const literal = [...code.matchAll(/className=['"]([^'"]+)['"]/g)].flatMap((m) => m[1].split(/\s+/))
    // Text renders tb-text plus tb-<role>
    const roles = ['tb-paragraph', 'tb-preamble', ...[1, 2, 3, 4, 5, 6].map((n) => `tb-heading-${n}`)]
    const classes = new Set([...literal, ...roles].filter((c) => c.startsWith('tb-')))
    // Wrappers that need no style of their own
    const unstyled = new Set(['tb-paragraph', 'tb-unordered-list', 'tb-ordered-list', 'tb-table-row', 'tb-image-content', 'tb-audio-content',
      'tb-image-alt', 'tb-image-caption', 'tb-audio-caption'])
    const styled = css('plugins.css')
    const missing = [...classes].filter((c) => !unstyled.has(c) && !new RegExp(`\\.${c}(?![\\w-])`).test(styled))

    expect(classes.size).toBeGreaterThan(20)
    expect(missing).toEqual([])
  })

  test('never styles anything outside textbit', () => {
    const all = [...selectors('editor.css'), ...selectors('plugins.css')]
    const leaks = all.filter((s) => !isScoped(s))
    expect(leaks).toEqual([])
    expect(selectors('variables.css')).toEqual([':root'])
  })

  test('the scope check finds what leaks', () => {
    for (const ok of ['[data-tb="menu"]', '.tb-link:hover', '[data-tb="a"] > p + span',
      '[data-tb="editable"] [data-state="active"] .tb-focus-ring', '.tb-newline::before',
      '[data-spelling-error]', '[data-tb="x"] [role="option"][data-state="active"]']) {
      expect(isScoped(ok), ok).toBe(true)
    }
    for (const leak of ['p', '[data-state="active"] .tb-ring', 'p [data-tb="x"]', '.tb-x, p',
      'div:not(.tb-x)', '[title=".tb-x"]', '.tbx', '[data-tbx]']) {
      expect(isScoped(leak), leak).toBe(false)
    }
  })

  test('the hook check finds hooks however they are written', () => {
    const code = `<a data-tb='one' /><b data-tb="two" /><c data-tb={'three'} />
      const props = { 'data-tb': 'four', "data-tb": "five" }`
    expect([...hooks(code)]).toEqual(['one', 'two', 'three', 'four', 'five'])
  })

  test('every token used is defined', () => {
    const defined = new Set([...css('variables.css').matchAll(/(--tb-[\w-]+):/g)].map((m) => m[1]))
    const used = new Set([...(css('editor.css') + css('plugins.css')).matchAll(/var\((--tb-[\w-]+)/g)].map((m) => m[1]))
    expect([...used].filter((token) => !defined.has(token))).toEqual([])
  })

  test('every font face it declares ships, with its licence, and is packaged', () => {
    const urls = [...css('fonts.css').matchAll(/url\('([^']+)'\)/g)].map((m) => m[1])
    expect(urls.length).toBeGreaterThan(0)
    expect(urls.filter((url) => !existsSync(join(root, 'css', url)))).toEqual([])
    for (const licence of ['Petrona-OFL.txt', 'OverusedGrotesk-OFL.txt']) {
      expect(readFileSync(join(root, 'fonts', licence), 'utf8')).toContain('SIL Open Font License, Version 1.1')
    }
    expect(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).files).toContain('fonts')
  })
})
