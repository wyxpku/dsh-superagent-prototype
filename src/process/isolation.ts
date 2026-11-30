/** Fresh isolation: run one step in a detached git worktree, then copy only its declared outputs back. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative } from 'node:path'
import { globToRegExp } from './guard.ts'

const run = promisify(execFile)

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  return stdout
}

/** One detached worktree for a fresh step. */
export class FreshWorkspace {
  private created = false
  private base = ''
  private baseline = new Map<string, string | null>()
  constructor(
    private readonly root: string,
    private readonly directory: string,
  ) {}

  /** Creates a worktree at HEAD, then overlays the current main-worktree changes so prior steps are visible. */
  async create(): Promise<string> {
    await rm(this.directory, { recursive: true, force: true })
    await mkdir(dirname(this.directory), { recursive: true, mode: 0o700 })
    await git(this.root, ['worktree', 'prune']).catch(() => '')
    const head = (await git(this.root, ['rev-parse', 'HEAD'])).trim()
    this.base = head
    await git(this.root, ['worktree', 'add', '--detach', this.directory, head])
    this.created = true
    const status = await git(this.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    for (const line of status.split('\0')) {
      if (!line) continue
      const path = line.slice(3)
      if (!path) continue
      const source = join(this.root, path), target = join(this.directory, path)
      const hash = await hashFile(source)
      this.baseline.set(path, hash ?? null)
      if (hash === undefined) {
        // A tracked file deleted in the main worktree must also be absent in the fresh worktree.
        await rm(target, { recursive: true, force: true })
        continue
      }
      await mkdir(dirname(target), { recursive: true })
      await copyFile(source, target)
    }
    return this.directory
  }

  /** Files whose current content differs from the pre-step state; both sides include HEAD and worked changes. */
  private async changed(): Promise<{ path: string; deleted: boolean }[]> {
    const [diff, status] = await Promise.all([
      git(this.directory, ['diff', '--name-only', '-z', this.base]),
      git(this.directory, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    ])
    const candidates = new Set(diff.split('\0').filter(Boolean))
    for (const line of status.split('\0')) {
      if (!line) continue
      const path = line.slice(3)
      if (path) candidates.add(path)
    }
    for (const path of this.baseline.keys()) candidates.add(path)
    const changed: { path: string; deleted: boolean }[] = []
    for (const path of candidates) {
      const now = await hashFile(join(this.directory, path))
      const before = this.baseline.has(path) ? this.baseline.get(path) : await hashAtCommit(this.directory, this.base, path)
      if ((now ?? null) !== (before ?? null)) changed.push({ path, deleted: now === undefined })
    }
    return changed
  }

  /**
   * Copies changed files that match `writes` into the main worktree.
   * Returns violating paths; when non-empty nothing is copied.
   */
  async apply(writes: string[]): Promise<string[]> {
    const changed = await this.changed()
    const patterns = writes.map(globToRegExp)
    const violations = changed.map(item => item.path).filter(path => !patterns.some(pattern => pattern.test(path)))
    if (violations.length) return violations
    for (const { path, deleted } of changed) {
      const source = join(this.directory, path)
      const target = join(this.root, path)
      if (deleted) await rm(target, { force: true, recursive: true })
      else {
        await mkdir(dirname(target), { recursive: true })
        await copyFile(source, target)
      }
    }
    return []
  }

  /** Removes the worktree and its directory. */
  async remove(): Promise<void> {
    if (!this.created) return
    this.created = false
    try { await git(this.root, ['worktree', 'remove', '--force', this.directory]) } catch { /* already gone */ }
    await rm(this.directory, { recursive: true, force: true })
  }

  /** Path relative to the main root, for messages. */
  relative(path: string): string { return relative(this.root, path) }
}

/** SHA-256 of a regular file, or undefined when it is missing or not a regular file. */
async function hashFile(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return undefined
    return createHash('sha256').update(await readFile(path)).digest('hex')
  } catch { return undefined }
}

/** SHA-256 of a path at HEAD, or null when HEAD has no such regular file. */
async function hashAtCommit(root: string, commit: string, path: string): Promise<string | null> {
  try {
    const content = await new Promise<Buffer>((resolve, reject) => {
      execFile('git', ['-C', root, 'show', `${commit}:${path}`], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => error ? reject(error) : resolve(stdout))
    })
    return createHash('sha256').update(content).digest('hex')
  } catch { return null }
}
