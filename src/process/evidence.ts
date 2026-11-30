/** Evidence files for one run: `<state-dir>/<run-id>/<key>.json`, written 0600. */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Replaces path separators so an evidence key cannot escape its run directory. */
function safeKey(key: string): string {
  const safe = key.replace(/[^A-Za-z0-9._:-]/g, '_')
  if (!safe || safe === '.' || safe === '..') throw new Error(`invalid evidence key: ${key}`)
  return safe
}

/** Writes each evidence key as its own file; the run state keeps a compact copy for resume. */
export class EvidenceStore {
  constructor(private readonly root: string) {}
  async write(runId: string, key: string, value: unknown): Promise<string> {
    const directory = join(this.root, safeKey(runId))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const target = join(directory, `${safeKey(key)}.json`)
    await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    return target
  }
}
