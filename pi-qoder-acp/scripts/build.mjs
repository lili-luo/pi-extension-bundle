#!/usr/bin/env node
// Build: compiles `src/*.ts` into pure ESM `lib/*.js` and copies `src/mcp-stdio.js`
// into `lib/mcp-stdio.js`. Uses `tsc` when `typescript` is installed (or found in
// `NODE_PATH`), and falls back to Node's built-in `stripTypeScriptTypes` plus
// relative `.ts` -> `.js` import rewriting so `npm run build` works with zero
// external packages. Every emitted `.js` file is verified with `node --check`.
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(root, 'src')
const libDir = join(root, 'lib')
const mcpShimSrc = join(srcDir, 'mcp-stdio.js')
const checkOnly = process.argv.includes('--check')

function nodePathDirs() {
  return (process.env.NODE_PATH ?? '')
    .split(delimiter)
    .map(entry => entry.trim())
    .filter(Boolean)
}

function findTscBinary() {
  const candidates = [
    join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    join(root, '..', 'node_modules', 'typescript', 'bin', 'tsc'),
    join(root, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc'),
    ...nodePathDirs().map(dir => join(dir, 'typescript', 'bin', 'tsc')),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

function rewriteRelativeTsSpecifiers(jsCode) {
  return jsCode
    .replace(
      /(\b(?:from|import)\s+['"])(\.\.?\/[^'"\n]+)\.ts(['"])/g,
      '$1$2.js$3',
    )
    .replace(
      /(\bimport\s*\(\s*['"])(\.\.?\/[^'"\n]+)\.ts(['"]\s*\))/g,
      '$1$2.js$3',
    )
}

function checkJsFile(path) {
  const syntax = spawnSync(process.execPath, ['--check', path], { stdio: 'pipe' })
  if (syntax.status !== 0) {
    process.stderr.write(syntax.stderr)
    process.exit(syntax.status ?? 1)
  }
}

function verifyAllLibJs() {
  for (const name of readdirSync(libDir).filter(entry => entry.endsWith('.js')).sort()) {
    checkJsFile(join(libDir, name))
  }
}

/**
 * Run `tsc -p tsconfig.json`, augmenting typeRoots/paths from NODE_PATH when Pi
 * peer packages or @types/node are not linked locally. Any temporary tsconfig
 * is written under root and removed in `finally` (never touches lib/ for --check).
 */
function runTscProject(tscBin, noEmit) {
  const searchDirs = [
    join(root, 'node_modules'),
    join(root, '..', 'node_modules'),
    ...nodePathDirs(),
  ].filter(dir => existsSync(dir))

  const paths = {}
  for (const pkg of ['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent']) {
    for (const dir of searchDirs) {
      const pkgDir = join(dir, pkg)
      const pkgJson = join(pkgDir, 'package.json')
      if (!existsSync(pkgJson)) continue
      try {
        const manifest = JSON.parse(readFileSync(pkgJson, 'utf8'))
        const exp = manifest.exports?.['.']
        const relTypes = (typeof exp === 'object' && exp !== null && (exp.types ?? exp.import?.types))
          ?? manifest.types
          ?? manifest.typings
          ?? './dist/index.d.ts'
        const dts = join(pkgDir, relTypes)
        if (existsSync(dts)) {
          paths[pkg] = [dts]
          break
        }
      } catch {
        // Try next search directory.
      }
    }
  }

  const typeRoots = []
  for (const dir of searchDirs) {
    const candidate = join(dir, '@types')
    if (existsSync(join(candidate, 'node')) && !typeRoots.includes(candidate)) typeRoots.push(candidate)
  }

  const overrides = {}
  if (Object.keys(paths).length > 0) overrides.paths = paths
  if (typeRoots.length > 0) overrides.typeRoots = typeRoots
  overrides.noEmit = true

  if (Object.keys(overrides).length === 1) {
    const args = [tscBin, '-p', join(root, 'tsconfig.json')]
    if (noEmit) args.push('--noEmit')
    const res = spawnSync(process.execPath, args, { stdio: 'inherit' })
    return res.status ?? 1
  }

  const tmpTsconfig = join(root, `.tsconfig.build-${process.pid}.json`)
  try {
    writeFileSync(tmpTsconfig, JSON.stringify({
      extends: './tsconfig.json',
      compilerOptions: overrides,
      include: ['src/**/*.ts'],
    }, null, 2))
    const args = [tscBin, '-p', tmpTsconfig]
    if (!noEmit) args.push('--noEmit', 'false')
    const res = spawnSync(process.execPath, args, { stdio: 'inherit' })
    return res.status ?? 1
  } finally {
    try { rmSync(tmpTsconfig, { force: true }) } catch { /* ignore */ }
  }
}

function buildWithNodeStrip() {
  const tsFiles = readdirSync(srcDir).filter(name => name.endsWith('.ts')).sort()
  if (!checkOnly) {
    rmSync(libDir, { recursive: true, force: true })
    mkdirSync(libDir, { recursive: true })
  }
  const tmpCheckDir = checkOnly ? join(root, `.tmp-build-check-${process.pid}`) : undefined
  if (tmpCheckDir !== undefined) {
    rmSync(tmpCheckDir, { recursive: true, force: true })
    mkdirSync(tmpCheckDir, { recursive: true })
  }
  try {
    const targetDir = checkOnly ? tmpCheckDir : libDir
    for (const file of tsFiles) {
      const srcPath = join(srcDir, file)
      const source = readFileSync(srcPath, 'utf8')
      const stripped = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: `../src/${file}` })
      const output = rewriteRelativeTsSpecifiers(stripped)
      const outPath = join(targetDir, file.replace(/\.ts$/, '.js'))
      writeFileSync(outPath, output)
      checkJsFile(outPath)
    }
    const shimOut = join(targetDir, 'mcp-stdio.js')
    copyFileSync(mcpShimSrc, shimOut)
    checkJsFile(shimOut)
  } finally {
    if (tmpCheckDir !== undefined) {
      rmSync(tmpCheckDir, { recursive: true, force: true })
    }
  }
}

const tscBin = findTscBinary()
if (tscBin !== undefined) {
  if (checkOnly) {
    const status = runTscProject(tscBin, true)
    if (status !== 0) process.exit(status)
    checkJsFile(mcpShimSrc)
    console.log('pi-qoder-acp: typecheck passed (tsc --noEmit)')
    process.exit(0)
  }
  rmSync(libDir, { recursive: true, force: true })
  const status = runTscProject(tscBin, false)
  if (status !== 0) process.exit(status)
  copyFileSync(mcpShimSrc, join(libDir, 'mcp-stdio.js'))
  verifyAllLibJs()
  console.log('pi-qoder-acp: built lib/ (tsc) and verified node --check on all lib/*.js')
  process.exit(0)
}

buildWithNodeStrip()
console.log(checkOnly ? 'pi-qoder-acp: syntax check passed (node strip)' : 'pi-qoder-acp: built lib/ (node strip)')
