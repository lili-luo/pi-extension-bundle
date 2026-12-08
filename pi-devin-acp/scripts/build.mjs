#!/usr/bin/env node
// Build: compiles `src/**/*.ts` into pure ESM `lib/**/*.js`.
// Uses `tsc` when `typescript` is installed (or found in `NODE_PATH`), and
// falls back to Node's built-in `stripTypeScriptTypes` plus relative `.ts` ->
// `.js` import rewriting so `npm run build` works with zero external packages.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = join(root, 'src')
const libDir = join(root, 'lib')
const checkOnly = process.argv.includes('--check')

function findTscBinary() {
  const nodePathDirs = (process.env.NODE_PATH ?? '')
    .split(delimiter)
    .map(entry => entry.trim())
    .filter(Boolean)
  const candidates = [
    join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    join(root, '..', 'node_modules', 'typescript', 'bin', 'tsc'),
    join(root, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc'),
    ...nodePathDirs.map(dir => join(dir, 'typescript', 'bin', 'tsc')),
  ]
  return candidates.find(candidate => existsSync(candidate))
}

function collectTsFiles(dir, base = dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full, base))
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(relative(base, full))
    }
  }
  return files.sort()
}

function rewriteRelativeTsSpecifiers(jsCode) {
  return jsCode
    .replace(
      /(\b(?:from|import)\s+['"])((?:\.\.?\/)+[^'"\n]+)\.ts(['"])/g,
      '$1$2.js$3',
    )
    .replace(
      /(\bimport\s*\(\s*['"])((?:\.\.?\/)+[^'"\n]+)\.ts(['"]\s*\))/g,
      '$1$2.js$3',
    )
}

function buildWithNodeStrip() {
  const tsFiles = collectTsFiles(srcDir)
  if (!checkOnly) {
    rmSync(libDir, { recursive: true, force: true })
    mkdirSync(libDir, { recursive: true })
  }
  const tmpCheckDir = checkOnly ? join(root, '.tmp-build-check') : undefined
  if (tmpCheckDir !== undefined) {
    rmSync(tmpCheckDir, { recursive: true, force: true })
    mkdirSync(tmpCheckDir, { recursive: true })
  }
  try {
    for (const relFile of tsFiles) {
      const srcPath = join(srcDir, relFile)
      const source = readFileSync(srcPath, 'utf8')
      const stripped = stripTypeScriptTypes(source, { mode: 'strip', sourceUrl: `../src/${relFile}` })
      const output = rewriteRelativeTsSpecifiers(stripped)
      const outPath = join(checkOnly ? tmpCheckDir : libDir, relFile.replace(/\.ts$/, '.js'))
      mkdirSync(dirname(outPath), { recursive: true })
      writeFileSync(outPath, output)
      const syntax = spawnSync(process.execPath, ['--check', outPath], { stdio: 'pipe' })
      if (syntax.status !== 0) {
        process.stderr.write(syntax.stderr)
        process.exit(syntax.status ?? 1)
      }
    }
  } finally {
    if (tmpCheckDir !== undefined) {
      rmSync(tmpCheckDir, { recursive: true, force: true })
    }
  }
}

const tscBin = findTscBinary()
if (tscBin !== undefined) {
  if (checkOnly) {
    const res = spawnSync(process.execPath, [tscBin, '-p', join(root, 'tsconfig.json'), '--noEmit'], { stdio: 'inherit' })
    process.exit(res.status ?? 1)
  }
  rmSync(libDir, { recursive: true, force: true })
  const res = spawnSync(process.execPath, [tscBin, '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' })
  if (res.status !== 0) process.exit(res.status ?? 1)
  console.log('pi-devin-acp: built lib/ (tsc)')
  process.exit(0)
}

buildWithNodeStrip()
console.log(checkOnly ? 'pi-devin-acp: syntax check passed (node strip)' : 'pi-devin-acp: built lib/ (node strip)')
