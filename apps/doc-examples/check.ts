// Type-checks every TypeScript example in the guides and the package READMEs.
//
// Each ```ts or ```tsx block becomes a module of its own in examples/, checked against the
// packages' sources. Names an example uses without defining, such as `handle` or `tell`, are
// declared once in examples.d.ts. A block that cannot compile on its own, such as 2.x code
// shown for comparison, is preceded by a comment saying why: <!-- not checked: 2.x code -->.
// An example may end in the JSX it renders: see rendered().
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const out = join(here, 'examples')

type Example = { source: string, line: number }

const sources = [
  ...readdirSync(join(root, 'docs/guides')).map((name) => join('docs/guides', name)),
  ...readdirSync(join(root, 'packages')).map((name) => join('packages', name, 'README.md')),
  'README.md'
].filter((path) => path.endsWith('.md') && existsSync(join(root, path)))

rmSync(out, { recursive: true, force: true })
mkdirSync(out)
// What an example imports from the app's own './types': the plan of the server's guide
writeFileSync(join(out, 'types.ts'), 'const definition = plan\nexport { definition as plan }\n')

const examples = new Map<string, Example>()
let skipped = 0
for (const source of sources) {
  const lines = readFileSync(join(root, source), 'utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!/^```(ts|tsx|typescript)\s*$/.test(lines[i])) {
      continue
    }
    const end = lines.indexOf('```', i + 1)
    if (end < 0) {
      throw new Error(`${source}:${i + 1}: an example that never ends`)
    }
    if (/^<!-- not checked: .+ -->$/.test(lines[i - 1] ?? '')) {
      skipped++
      i = end
      continue
    }
    // A module of its own, so that examples never see each other's names. One that names its
    // file, `// factbox/index.tsx`, is written there, beside the others of its page it imports.
    const named = /^\/\/ ([\w./-]+\.tsx?)$/.exec(lines[i + 1])
    const page = source.replace(/[/.]/g, '_')
    const name = named ? join(page, named[1]) : `${page}_${i + 2}.tsx`
    if (examples.has(name)) {
      throw new Error(`${source}:${i + 2}: a second example named ${named?.[1]}`)
    }
    const code = rendered(lines.slice(i + 1, end))
    mkdirSync(dirname(join(out, name)), { recursive: true })
    writeFileSync(join(out, name), [...code, 'export {}', ''].join('\n'))
    examples.set(name, { source, line: i + 2 })
    i = end
  }
}

let output = ''
try {
  execFileSync(join(root, 'node_modules/.bin/tsc'), ['-p', here, '--pretty', 'false'], {
    cwd: here,
    encoding: 'utf8'
  })
} catch (error) {
  output = (error as { stdout?: string }).stdout ?? String(error)
}

// Point each error at the line in the Markdown it came from
const errors = output.split('\n').filter(Boolean).map((line) => {
  const at = /^(.+?)\((\d+),(\d+)\): (.*)$/.exec(line)
  const example = at && examples.get(relative(out, resolve(here, at[1])))
  if (!at || !example) {
    return line
  }
  return `${example.source}:${example.line + Number(at[2]) - 1}:${at[3]} ${at[4]}`
})

const checked = `${examples.size} examples checked, ${skipped} marked not checked`
if (errors.length) {
  console.error(errors.join('\n'))
  console.error(`\n${errors.length} errors; ${checked}`)
  process.exit(1)
}
console.log(checked)

// An example may end in the JSX it renders, after the code that sets it up. It is checked as
// what a component returns; the lines keep their numbers.
function rendered (code: string[]): string[] {
  const at = code.findIndex((line, i) => line.startsWith('<') &&
    code.slice(i).every((rest) => rest === '' || /^[<\s]/.test(rest)))
  if (at < 0) {
    return code
  }
  return [
    ...code.slice(0, at),
    `export const View = () => (${code[at]}`,
    ...code.slice(at + 1),
    ')'
  ]
}

