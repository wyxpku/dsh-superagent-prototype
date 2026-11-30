import { test } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { GitWorkspaceGuard, globToRegExp } from '../src/process/guard.ts'

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), 'process-guard-'))
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 'test'])
  writeFileSync(join(root, 'README.md'), 'base\n')
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  return root
}

test('glob matching', () => {
  assert.equal(globToRegExp('docs/**').test('docs/a/b.md'), true)
  assert.equal(globToRegExp('docs/**').test('src/a.md'), false)
  assert.equal(globToRegExp('*.md').test('README.md'), true)
  assert.equal(globToRegExp('*.md').test('docs/a.md'), false)
  assert.equal(globToRegExp('**/*.md').test('README.md'), true)
})
test('every step starts from the previous path set', async () => {
  const root = repo()
  const guard = new GitWorkspaceGuard(root)
  const first = await guard.before()
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs/a.md'), 'a\n')
  assert.deepEqual(await guard.verify(first, ['docs/**']), [])
  const second = await guard.before()
  assert.deepEqual(await guard.verify(second, []), [])
})
test('read-only step change is caught', async () => {
  const root = repo()
  const guard = new GitWorkspaceGuard(root)
  const before = await guard.before()
  writeFileSync(join(root, 'evil.txt'), 'evil\n')
  assert.deepEqual(await guard.verify(before, []), ['evil.txt changed in a read-only step'])
})
test('a commit does not hide a changed path', async () => {
  const root = repo()
  const guard = new GitWorkspaceGuard(root)
  const before = await guard.before()
  writeFileSync(join(root, 'evil.txt'), 'evil\n')
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'evil'])
  assert.deepEqual(await guard.verify(before, []), ['evil.txt changed in a read-only step'])
})
test('rollback restores the base and removes untracked files', async () => {
  const root = repo()
  const guard = new GitWorkspaceGuard(root)
  const before = await guard.before()
  writeFileSync(join(root, 'evil.txt'), 'evil\n')
  assert.equal((await guard.verify(before, [])).length, 1)
  await guard.rollback!(['evil.txt changed in a read-only step'])
  assert.equal(execFileSync('git', ['-C', root, 'status', '--porcelain=v1', '--untracked-files=all'], { encoding: 'utf8' }).trim(), '')
})
test('rollback preserves earlier step output and human edits', async () => {
  const root = repo()
  const guard = new GitWorkspaceGuard(root)
  const first = await guard.before()
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs/allowed.md'), 'allowed\n')
  assert.deepEqual(await guard.verify(first, ['docs/**']), [])
  const second = await guard.before()
  writeFileSync(join(root, 'evil.txt'), 'evil\n')
  writeFileSync(join(root, 'docs/human.md'), 'human edit\n')
  const violations = await guard.verify(second, ['docs/**'])
  await guard.rollback!(violations)
  assert.equal(readFileSync(join(root, 'docs/allowed.md'), 'utf8'), 'allowed\n')
  assert.equal(readFileSync(join(root, 'docs/human.md'), 'utf8'), 'human edit\n')
  assert.equal(existsSync(join(root, 'evil.txt')), false)
})
test('dirty start is refused', async () => {
  const root = repo()
  writeFileSync(join(root, 'dirty.txt'), 'dirty\n')
  await assert.rejects(() => new GitWorkspaceGuard(root).before(), /worktree must be clean/)
})
