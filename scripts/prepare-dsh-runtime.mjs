/**
 * Materialize the bundled dsh sidecar runtime into build/dsh-runtime/ (see
 * docs/dsh-electron-desktop.md §4.2): a self-contained npm install of a
 * pinned @deepseek-ai/dsh, copied verbatim into the app's resources by
 * electron-builder's extraResources.
 *
 * Deliberately not a root dependency: dsh's native deps stay ABI-independent
 * (N-API, run under the app's own Electron-as-Node) and pnpm's symlinked
 * store is useless for a copyable runtime directory — a plain npm tree is.
 */
import { execSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const version = pkg.config?.dshVersion
if (typeof version !== 'string' || version === '') {
  throw new Error('package.json config.dshVersion is missing')
}

const target = join(root, 'build', 'dsh-runtime')
rmSync(target, { recursive: true, force: true })
mkdirSync(target, { recursive: true })
writeFileSync(
  join(target, 'package.json'),
  `${JSON.stringify({ name: 'dsh-runtime', private: true }, null, 2)}\n`
)

console.log(`installing @deepseek-ai/dsh@${version} into ${target}`)
execSync(
  `npm install @deepseek-ai/dsh@${version} --omit=dev --no-audit --no-fund --loglevel=error`,
  { cwd: target, stdio: 'inherit' }
)

writeFileSync(join(target, 'DSH_VERSION'), `${version}\n`)

const bin = join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
readFileSync(bin) // throws if the install produced no CLI

// electron-builder's copier hard-excludes node_modules from extraResources
// (verified: even for sources outside the project, and filter cannot
// re-include). Ship the runtime as one tarball instead; the app extracts it
// into userData on first launch. The version rides in the filename so stale
// extractions never satisfy the lookup.
const archive = join(root, 'build', `dsh-runtime-${version}.tgz`)
rmSync(archive, { force: true })
execSync(`tar -czf ${JSON.stringify(archive)} -C ${JSON.stringify(target)} .`, { stdio: 'inherit' })
console.log(`dsh runtime ready: ${bin}`)
console.log(`dsh runtime archive: ${archive}`)
