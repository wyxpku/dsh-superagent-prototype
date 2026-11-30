/** Git write-scope guard: clean start, base HEAD, per-step changed paths, and scoped rollback of violating paths. */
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
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2 } else { out += '.*'; i++ }
      } else out += '[^/]*'
    } else if (char === '?') out += '[^/]'
    else out += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`${out}$`)
}

/** Parses `git status --porcelain -z` paths, consuming the second path of a rename/copy. */
export function statusPaths(output: string): string[] {
  const tokens = output.split('\0')
  const paths: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i]
    if (!line || line.length < 4) continue
    const status = line.slice(0, 2)
    const path = line.slice(3)
    if (path) paths.push(path)
    if (status.startsWith('R') || status.startsWith('C') || status[1] === 'R' || status[1] === 'C') i++
  }
  return paths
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
      git(this.root, ['diff', '--no-renames', '--name-only', '-z', base]),
      git(this.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    ])
    const changed = new Set(diff.split('\0').filter(Boolean))
    for (const path of statusPaths(status)) changed.add(path)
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

  /** Restores only the violating paths to the base commit; other step output and human edits stay. */
  async rollback(violations: string[]): Promise<void> {
    if (!this.base) throw new Error('guard was not initialized')
    for (const path of violations) {
      const clean = path.replace(/ changed in a read-only step$/, '')
      try {
        await git(this.root, ['checkout', this.base, '--', clean])
      } catch {
        const { rm } = await import('node:fs/promises')
        await rm(`${this.root}/${clean}`, { force: true, recursive: true })
      }
    }
  }
}
