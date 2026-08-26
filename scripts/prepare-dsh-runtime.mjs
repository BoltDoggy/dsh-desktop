/**
 * Materialize the bundled dsh sidecar runtime into build/dsh-runtime/ (see
 * docs/dsh-electron-desktop.md §4.2): a self-contained install of a pinned
 * @deepseek-ai/dsh, tarred into the app's resources by electron-builder's
 * extraResources.
 *
 * Deliberately not a root dependency: dsh's native deps stay ABI-independent
 * (N-API, run under the app's own Electron-as-Node).
 *
 * Installed with pnpm's hoisted node-linker: a flat npm-style tree of real
 * files (no .pnpm virtual store, no symlinks/junctions), so the directory
 * survives tar/extract into userData. npm was tried first and takes 16–30+
 * uncached minutes per platform in CI (serial resolve + postinstalls);
 * pnpm's parallel store hardlinks do the same tree in seconds. The local
 * pnpm-workspace.yaml keeps this dir its own workspace root (cut off from
 * the repo's) and re-enables the native deps' install scripts.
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
  `${JSON.stringify(
    { name: 'dsh-runtime', private: true, dependencies: { '@deepseek-ai/dsh': version } },
    null,
    2
  )}\n`
)
writeFileSync(
  join(target, 'pnpm-workspace.yaml'),
  `# Isolates this dir from the repo's workspace and allows the native deps'\n# install scripts (pnpm >= 10 skips non-allowlisted builds silently).\n# koffi fetches native prebuilds; the rest are dsh's runtime deps whose\n# postinstalls npm always ran.\nallowBuilds:\n  '@deepseek-ai/dsh-subprocess-local': true\n  '@google/genai': true\n  esbuild: true\n  koffi: true\n  node-pty: true\n  protobufjs: true\n`
)

console.log(`installing @deepseek-ai/dsh@${version} into ${target}`)
execSync('pnpm install --prod --node-linker=hoisted --no-frozen-lockfile', {
  cwd: target,
  stdio: 'inherit'
})

writeFileSync(join(target, 'DSH_VERSION'), `${version}\n`)

const bin = join(target, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
readFileSync(bin) // throws if the install produced no CLI

// electron-builder's copier hard-excludes node_modules from extraResources
// (verified: even for sources outside the project, and filter cannot
// re-include). Ship the runtime as one tarball instead; the app extracts it
// into userData on first launch. The version rides in the filename so stale
// extractions never satisfy the lookup. No --hard-dereference needed (also
// unsupported by bsdtar): each hoisted file maps 1:1 to a path, so tar never
// emits hard-link entries; the store hardlinks themselves don't survive
// archiving, which is exactly what we want.
// --force-local only on Windows GNU tar (GH runners ship GNU tar there):
// it otherwise parses "D:\..." as host:path remote syntax. macOS/Linux
// (bsdtar/GNU) neither need nor accept the flag uniformly (bsdtar errors).
const tarFlags = process.platform === 'win32' ? '--force-local' : ''
const archive = join(root, 'build', `dsh-runtime-${version}.tgz`)
rmSync(archive, { force: true })
execSync(
  `tar ${tarFlags} -czf ${JSON.stringify(archive)} -C ${JSON.stringify(target)} .`.replace('  ', ' '),
  { stdio: 'inherit' }
)
console.log(`dsh runtime ready: ${bin}`)
console.log(`dsh runtime archive: ${archive}`)
