// Points the development dependencies at another Medusa version, to try the
// plugin on it: `node scripts/use-medusa.mjs 2.25.5 && pnpm install --no-frozen-lockfile`.
// Changes package.json and integration-tests/package.json: do not commit that.
import { readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'

/** The `@medusajs/ui` that each Medusa version's dashboard uses. */
const UI = { '2.23.2': '4.3.2', '2.25.2': '4.3.9', '2.25.5': '4.3.12' }

const version = process.argv[2]
if (!Object.hasOwn(UI, version ?? '')) {
  console.error(`use-medusa: give one of ${Object.keys(UI).join(', ')} (add a version, with its dashboard's @medusajs/ui, in this script).`)
  process.exit(1)
}
for (const file of ['package.json', 'integration-tests/package.json']) {
  const url = new URL(`../${file}`, import.meta.url)
  const manifest = JSON.parse(readFileSync(url, 'utf8'))
  for (const name of Object.keys(manifest.devDependencies).filter(name => name.startsWith('@medusajs/')))
    manifest.devDependencies[name] = name === '@medusajs/ui' ? UI[version] : version
  writeFileSync(url, `${JSON.stringify(manifest, null, 2)}\n`)
}
console.log(`use-medusa: development dependencies on Medusa ${version}. Now: pnpm install --no-frozen-lockfile`)
