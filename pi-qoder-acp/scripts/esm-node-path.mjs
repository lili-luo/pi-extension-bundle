// ESM NODE_PATH fallback hook for test runs against an external Pi node_modules tree.
// Registers a synchronous resolver via `module.registerHooks` (Node >=22.15) or
// an async loader fallback so bare package specifiers like `@earendil-works/pi-ai`
// resolve from `NODE_PATH` without installing host packages inside `dependencies`.
import { existsSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const rawNodePath = process.env.NODE_PATH ?? ''
const searchDirs = rawNodePath
  .split(delimiter)
  .map(entry => entry.trim())
  .filter(entry => entry.length > 0 && existsSync(entry))
  .map(entry => resolve(entry))

function isBareSpecifier(specifier) {
  return !specifier.startsWith('.')
    && !specifier.startsWith('/')
    && !specifier.startsWith('file:')
    && !specifier.startsWith('node:')
    && !specifier.startsWith('data:')
}

if (searchDirs.length > 0) {
  if (typeof nodeModule.registerHooks === 'function') {
    nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        try {
          return nextResolve(specifier, context)
        } catch (primaryError) {
          if (!isBareSpecifier(specifier)) throw primaryError
          for (const dir of searchDirs) {
            try {
              const parentURL = pathToFileURL(join(dir, '__node_path_anchor__.mjs')).href
              return nextResolve(specifier, { ...context, parentURL })
            } catch {
              // Try next NODE_PATH directory.
            }
          }
          throw primaryError
        }
      },
    })
  } else if (typeof nodeModule.register === 'function') {
    const hookSource = `
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
const dirs = (process.env.NODE_PATH ?? '').split(delimiter).map(s => s.trim()).filter(Boolean).map(s => resolve(s))
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context)
  } catch (err) {
    if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file:') || specifier.startsWith('node:')) throw err
    for (const dir of dirs) {
      try {
        return await nextResolve(specifier, { ...context, parentURL: pathToFileURL(join(dir, '__node_path_anchor__.mjs')).href })
      } catch {}
    }
    throw err
  }
}
`
    nodeModule.register(`data:text/javascript;base64,${Buffer.from(hookSource).toString('base64')}`, import.meta.url)
  }
}
