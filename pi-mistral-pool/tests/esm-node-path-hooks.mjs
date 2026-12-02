import { existsSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'

function resolveExportTarget(target) {
  if (typeof target === 'string') return target
  if (target && typeof target === 'object') {
    return target.import || target.default || target.node
  }
  return undefined
}

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (err) {
    if (
      err?.code !== 'ERR_MODULE_NOT_FOUND'
      || specifier.startsWith('.')
      || specifier.startsWith('/')
      || specifier.startsWith('node:')
      || specifier.startsWith('file:')
    ) {
      throw err
    }
    const rawNodePath = process.env.NODE_PATH || ''
    const parts = specifier.split('/')
    const pkgName = specifier.startsWith('@') && parts.length >= 2
      ? `${parts[0]}/${parts[1]}`
      : parts[0]
    const subpath = specifier.slice(pkgName.length)
    const exportKey = subpath ? `.${subpath}` : '.'

    for (const root of rawNodePath.split(delimiter).filter(Boolean)) {
      const pkgDir = join(root, pkgName)
      const pkgJsonPath = join(pkgDir, 'package.json')
      if (!existsSync(pkgJsonPath)) continue
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      const mapped = resolveExportTarget(pkg.exports?.[exportKey])
      if (mapped) {
        return { url: pathToFileURL(join(pkgDir, mapped)).href, shortCircuit: true }
      }
      if (exportKey === '.' && pkg.main) {
        return { url: pathToFileURL(join(pkgDir, pkg.main)).href, shortCircuit: true }
      }
    }
    throw err
  }
}
