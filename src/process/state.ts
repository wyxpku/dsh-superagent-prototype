/** Durable JSON state for one process run. State lives outside the project by default. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { RunState } from './types.ts'

/** Default state directory: `$XDG_STATE_HOME/dsh-superagent/process` or `~/.cache/dsh-superagent/process`. */
export function defaultStateDir(): string {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.cache')
  return join(base, 'dsh-superagent', 'process')
}

/** Stable new run id. */
export function newRunId(): string {
  return `process-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`
}

/** Reads one run, or undefined when absent. */
export async function readRun(dir: string, id: string): Promise<RunState | undefined> {
  try { return JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8')) as RunState } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** Atomically writes one run. */
export async function writeRun(dir: string, state: RunState): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = join(dir, `${state.id}.json`)
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, target)
  return target
}

/** Lists run ids in a directory. */
export async function listRuns(dir: string): Promise<string[]> {
  try {
    const { readdir } = await import('node:fs/promises')
    return (await readdir(dir)).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort()
  } catch { return [] }
}
