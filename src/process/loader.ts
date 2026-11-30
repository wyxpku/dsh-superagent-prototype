/** Loads a project's root AGENTS.md and its local reference graph; never leaves the project root. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { parse as parseYaml } from 'yaml'
import { validateProcess } from './contract.ts'
import type { InstructionFile, ProcessDefinition, ProjectInstructions } from './types.ts'

const MAX_FILES = 512
const MAX_BYTES = 2 * 1024 * 1024
const REFERENCE = /\[[^\]]*\]\(([^)]+)\)/g

/** Error raised when the project instruction graph cannot be loaded safely. */
export class InstructionsError extends Error {
  constructor(message: string, readonly path?: string) {
    super(message)
    this.name = 'InstructionsError'
  }
}

/** Strips fenced and inline code so example links are not followed. */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '')
}

/** Returns the local target of a Markdown link, or undefined for external/anchor links. */
function localTarget(target: string): string | undefined {
  const value = target.trim().replace(/^<|>$/g, '').split('#')[0]!.split('?')[0]!
  if (!value || /^(https?:|mailto:|tel:|data:|#)/i.test(value)) return undefined
  return value
}

/** Resolves a link target under root, rejecting paths that escape the project. */
function inside(root: string, from: string, target: string): string {
  const absolute = resolve(dirname(from), target)
  const rel = relative(root, absolute)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new InstructionsError(`reference escapes project root: ${target}`, from)
  if (existsSync(absolute)) {
    const real = realpathSync(absolute)
    const realRel = relative(root, real)
    if (realRel.startsWith('..') || isAbsolute(realRel)) throw new InstructionsError(`reference escapes project root through a symlink: ${target}`, from)
  }
  return absolute
}

/** Reads HEAD when git metadata exists; the dry-run still works without git. */
function headCommit(root: string): string | undefined {
  try {
    return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined
  } catch { return undefined }
}

/** Parses one YAML file and returns a valid process, or undefined when it declares no contract. */
function processFrom(file: InstructionFile, source: string): ProcessDefinition | undefined {
  let raw: unknown
  try { raw = parseYaml(file.text) } catch (error) {
    throw new InstructionsError(`invalid YAML in ${relative(source, file.path)}: ${String(error)}`, file.path)
  }
  if (!raw || typeof raw !== 'object' || (raw as { contract?: unknown }).contract !== 'superagent.process/v1') return undefined
  return validateProcess(raw, file.path)
}

/**
 * Loads `<root>/AGENTS.md`, recursively follows repository-local Markdown links, and discovers exactly one
 * `superagent.process/v1` definition in the referenced YAML files.
 */
export async function loadProjectInstructions(rootInput: string): Promise<ProjectInstructions> {
  const root = realpathSync(resolve(rootInput))
  if (!statSync(root).isDirectory()) throw new InstructionsError(`not a directory: ${root}`)
  const agents = resolve(root, 'AGENTS.md')
  if (!existsSync(agents)) throw new InstructionsError('AGENTS.md not found', agents)

  const queue = [agents]
  const seen = new Set<string>()
  const files: InstructionFile[] = []
  const processes: { path: string; definition: ProcessDefinition }[] = []
  let bytes = 0

  while (queue.length) {
    const path = queue.shift()!
    if (seen.has(path)) continue
    seen.add(path)
    if (!existsSync(path)) throw new InstructionsError('referenced file not found', path)
    const stat = statSync(path)
    if (!stat.isFile()) throw new InstructionsError('referenced path is not a file', path)
    if (stat.size > MAX_BYTES) throw new InstructionsError(`referenced file exceeds ${MAX_BYTES} bytes`, path)
    bytes += stat.size
    if (bytes > MAX_BYTES * 8) throw new InstructionsError('instruction set is too large')
    if (files.length >= MAX_FILES) throw new InstructionsError(`more than ${MAX_FILES} instruction files`)
    const text = readFileSync(path, 'utf8')
    const file: InstructionFile = { path, text }
    files.push(file)
    if (/\.(ya?ml)$/i.test(path)) {
      const definition = processFrom(file, root)
      if (definition) {
        processes.push({ path, definition })
        continue
      }
    }
    if (!/\.(md|markdown)$/i.test(path)) continue
    for (const match of prose(text).matchAll(REFERENCE)) {
      const target = localTarget(match[1]!)
      if (!target) continue
      if (!/\.(md|markdown|ya?ml)$/i.test(target)) continue
      const resolved = inside(root, path, target)
      if (relative(root, resolved).startsWith('.agents/notes/')) continue
      queue.push(resolved)
    }
  }

  if (processes.length === 0) throw new InstructionsError('no superagent.process/v1 definition found in AGENTS.md references')
  if (processes.length > 1) throw new InstructionsError(`multiple process definitions: ${processes.map(p => relative(root, p.path)).join(', ')}`)
  const found = processes[0]!
  const check = (value: string, field: string): void => {
    if (!value.includes('/')) return
    const absolute = resolve(root, value)
    if (relative(root, absolute).startsWith('..')) throw new InstructionsError(`${field} escapes project root: ${value}`, found.path)
    if (!existsSync(absolute)) throw new InstructionsError(`${field} not found: ${value}`, found.path)
  }
  for (const step of found.definition.steps) {
    if (step.run?.kind === 'skill') check(step.run.value, `step ${step.id} skill`)
    if (step.wait) check(step.wait.ask, `step ${step.id} wait.ask`)
  }
  return {
    root,
    ...(headCommit(root) ? { commit: headCommit(root) } : {}),
    files,
    process: found.definition,
    processPath: relative(root, found.path),
    processHash: createHash('sha256').update(found.definition ? readFileSync(found.path) : '').digest('hex'),
  }
}
