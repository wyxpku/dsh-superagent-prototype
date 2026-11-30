/** Git-based write-scope guard. It requires a clean worktree at the first step and detects changes since the base HEAD; it never rolls back. */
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

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

/** A workspace guard backed by git. `before` pins the base HEAD and refuses a dirty start. */
export class GitWorkspaceGuard implements WorkspaceGuard {
  private base?: string
  constructor(private readonly root: string, base?: string) { this.base = base }

  private async changedSince(base: string): Promise<Set<string>> {
    const [diff, status] = await Promise.all([
      git(this.root, ['diff', '--name-only', '-z', base]),
      git(this.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    ])
    const changed = new Set(diff.split('\0').filter(Boolean))
    for (const line of status.split('\0')) {
      if (!line) continue
      const path = line.slice(3)
      if (path) changed.add(path)
    }
    return changed
  }

  async before(): Promise<Record<string, string>> {
    if (!this.base) {
      const status = await git(this.root, ['status', '--porcelain=v1', '--untracked-files=all'])
      if (status.trim()) throw new Error('worktree must be clean before a process run')
      this.base = (await git(this.root, ['rev-parse', 'HEAD'])).trim()
      if (!this.base) throw new Error('cannot resolve base HEAD')
    }
    return { base: this.base, paths: JSON.stringify([...await this.changedSince(this.base)]) }
  }

  async verify(before: Record<string, string>, writes: string[]): Promise<string[]> {
    const base = before.base
    if (!base) throw new Error('guard was not initialized')
    const previous = new Set<string>(JSON.parse(before.paths || '[]') as string[])
    const changed = [...await this.changedSince(base)].filter(path => !previous.has(path))
    if (writes.length === 0) return changed.map(path => `${path} changed in a read-only step`)
    const patterns = writes.map(globToRegExp)
    return changed.filter(path => !patterns.some(pattern => pattern.test(path)))
  }

  /** Restores the base commit and removes untracked files created during the run. Only safe because the run starts clean. */
  async rollback(): Promise<void> {
    if (!this.base) throw new Error('guard was not initialized')
    await git(this.root, ['reset', '--hard', this.base])
    await git(this.root, ['clean', '-fd'])
  }
}
