/** Git-based write-scope guard. It detects changes after a step; it does not roll them back. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { WorkspaceGuard } from './types.ts'

const run = promisify(execFile)

/** Converts a contract glob (`*`, `**`, `?`) to a path regexp. */
export function globToRegExp(glob: string): RegExp {
  let out = '^'
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!
    if (char === '*') {
      if (glob[i + 1] === '*') { out += '.*'; i++ } else out += '[^/]*'
    } else if (char === '?') out += '[^/]'
    else out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${out}$`)
}

/** A workspace guard backed by `git status --porcelain` in the project root. */
export class GitWorkspaceGuard implements WorkspaceGuard {
  constructor(private readonly root: string) {}

  private async snapshot(): Promise<Record<string, string>> {
    const { stdout } = await run('git', ['-C', this.root, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' })
    const files: Record<string, string> = {}
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue
      const status = line.slice(0, 2)
      const rest = line.slice(3)
      const path = rest.includes(' -> ') ? rest.split(' -> ').pop()! : rest
      files[path] = status
    }
    return files
  }

  async before(): Promise<Record<string, string>> { return this.snapshot() }

  async verify(before: Record<string, string>, writes: string[]): Promise<string[]> {
    const after = await this.snapshot()
    const changed = Object.keys(after).filter(path => before[path] !== after[path])
    if (writes.length === 0) return changed.map(path => `${path} changed in a read-only step`)
    const patterns = writes.map(globToRegExp)
    return changed.filter(path => !patterns.some(pattern => pattern.test(path)))
  }
}
