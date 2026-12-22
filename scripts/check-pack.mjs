import { Buffer } from 'node:buffer'
// Checks what `npm pack` would put in the package: every file is the build
// output or one npm always adds, every entry point is there, and nothing in it
// names a path of the computer that built it. Run after `pnpm build`.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import process from 'node:process'

const root = new URL('../', import.meta.url)
const read = path => readFileSync(new URL(path, root), 'utf8')
const manifest = JSON.parse(read('package.json'))
const [{ files, size, unpackedSize }] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' }))
const paths = files.map(file => file.path)
const problems = []

const EXPECTED = /^(?:LICENSE|README\.md|package\.json|\.medusa\/server\/src\/.+(?:\.d\.ts|\.js|\.mjs))$/
for (const path of paths) {
  if (!EXPECTED.test(path) || /(?:^|\/)(?:tests?|__tests__|integration-tests)\/|\.(?:test|spec)\./.test(path))
    problems.push(`unexpected file: ${path}`)
}
for (const path of ['LICENSE', 'README.md']) {
  if (!paths.includes(path))
    problems.push(`missing file: ${path}`)
}

// The entry points: `exports` without a pattern, the ones Medusa reads by pattern, and `bin`.
const targets = value => typeof value === 'string' ? [value] : Object.values(value).flatMap(targets)
const entries = [
  ...Object.entries(manifest.exports).filter(([name]) => !name.includes('*')).flatMap(([, value]) => targets(value)),
  ...Object.values(manifest.bin),
  './.medusa/server/src/modules/boxtal/index.js',
  './.medusa/server/src/providers/boxtal/index.js',
].map(path => path.replace(/^\.\//, ''))
for (const entry of new Set(entries)) {
  if (!paths.includes(entry))
    problems.push(`missing entry point: ${entry}`)
}
for (const command of Object.values(manifest.bin)) {
  if (!read(command).startsWith('#!'))
    problems.push(`no shebang: ${command}`)
}

// Medusa's build puts source maps inside the .js files: only relative paths into src/ may be there.
const folders = [homedir(), process.cwd()]
for (const path of paths) {
  const text = read(path)
  if (folders.some(folder => text.includes(folder)))
    problems.push(`names a folder of this computer: ${path}`)
  const map = text.match(/sourceMappingURL=data:[^,]+;base64,(\S+)/)?.[1]
  const { sources = [], sourcesContent } = map ? JSON.parse(Buffer.from(map, 'base64').toString('utf8')) : {}
  if (sourcesContent || sources.some(source => !/^(?:\.\.\/)+src\//.test(source)))
    problems.push(`source map with more than relative paths into src/: ${path}`)
}

if (problems.length) {
  console.error(`check-pack: ${problems.length} problem(s)\n${problems.map(problem => `- ${problem}`).join('\n')}`)
  process.exit(1)
}
console.log(`check-pack: ${paths.length} files, ${Math.round(size / 1000)} kB packed, ${Math.round(unpackedSize / 1000)} kB unpacked, all expected.`)
