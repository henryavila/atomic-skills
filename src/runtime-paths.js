import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** True only when a module is the process entrypoint, including paths with spaces. */
export function isDirectExecution(moduleUrl, argvEntry = process.argv[1]) {
  if (!argvEntry) return false
  return moduleUrl === pathToFileURL(resolve(argvEntry)).href
}
