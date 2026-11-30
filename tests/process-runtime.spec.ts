import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadProjectInstructions } from '../src/process/loader.ts'
import { ProcessRuntime } from '../src/process/runtime.ts'
import { GitWorkspaceGuard } from '../src/process/guard.ts'
import { DefaultStepExecutor } from '../src/process/runner.ts'
import { execFileSync } from 'node:child_process'
import type { StepExecutor, StepResult, WorkspaceGuard } from '../src/process/types.ts'

function fixture(process: string): string {
  const root = mkdtempSync(join(tmpdir(), 'process-run-'))
  mkdirSync(join(root, '.agents'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# Project\n\nRead [process](.agents/process.yaml).\n')
  writeFileSync(join(root, '.agents/process.yaml'), process)
  mkdirSync(join(root, 'skills/triage'), { recursive: true })
  mkdirSync(join(root, 'skills/design'), { recursive: true })
  mkdirSync(join(root, 'templates'), { recursive: true })
  writeFileSync(join(root, 'skills/triage/SKILL.md'), '# triage\n')
  writeFileSync(join(root, 'skills/design/SKILL.md'), '# design\n')
  writeFileSync(join(root, 'templates/gate.md'), '# gate\n')
  writeFileSync(join(root, 'templates/one.md'), '# one\n')
  writeFileSync(join(root, 'templates/two.md'), '# two\n')
  return root
}

const process = `contract: superagent.process/v1
entry: classify
delivery: {push: true, pr: true}
steps:
  - id: classify
    run: skill:skills/triage
    writes: []
    next:
      - {on: simple, goto: implement}
      - {on: complex, goto: design}
  - id: design
    run: skill:skills/design
    writes: []
    next: gate
  - id: gate
    wait:
      for: human
      ask: templates/gate.md
      outcomes: [approved, rejected]
      record: gate
    next:
      - {on: approved, goto: implement}
      - {on: rejected, goto: done}
  - id: implement
    run: command:true
    writes: []
    next: done
`
class FakeExecutor implements StepExecutor {
  constructor(private readonly outcomes: Record<string, StepResult>) {}
  async run(context: Parameters<StepExecutor['run']>[0]): Promise<StepResult> {
    return this.outcomes[context.step.id] ?? { outcome: 'done' }
  }
}
test('simple path runs to done', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'simple' } }), undefined, join(root, 'state'))
  const result = await runtime.start('fix bug', 'run-1')
  assert.equal(result.state.status, 'done')
  assert.deepEqual(result.state.history.map(entry => entry.step), ['classify', 'implement'])
})
test('complex path waits and resumes', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'complex' } }), undefined, join(root, 'state'))
  const first = await runtime.start('fix bug', 'run-2')
  assert.equal(first.state.status, 'waiting')
  assert.equal(first.wait?.step, 'gate')
  const resumed = await runtime.resume('run-2', 'approved')
  assert.equal(resumed.state.status, 'done')
  assert.equal(resumed.state.evidence.gate, 'approved')
})
test('linear step failure does not advance', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:true\n    writes: []\n    next: done\n`)
  const instructions = await loadProjectInstructions(root)
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ only: { outcome: 'failed' } }), undefined, join(root, 'state'))
  const result = await runtime.start('fix bug', 'run-fail')
  assert.equal(result.state.status, 'failed')
})
test('start records a ticket tag for the app watcher', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'simple' } }), undefined, join(root, 'state')).start('fix bug', 'run-ticket', 'ticket-1')
  assert.equal(result.state.ticket, 'ticket-1')
})
test('emits wait/done events and writes evidence files', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  const events: string[] = []
  const stateDir = join(root, 'state')
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'simple' } }), undefined, stateDir, event => { events.push(event.kind) })
  const result = await runtime.start('fix bug', 'run-events')
  assert.equal(result.state.status, 'done')
  assert.deepEqual(events, ['done'])
  assert.ok(existsSync(join(stateDir, 'run-events', 'step:classify:outcome.json')))
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'run-events', 'step:classify:outcome.json'), 'utf8')), 'simple')
})
test('unknown capability blocks', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:true\n    needs: [teleport]\n    writes: []\n    next: done\n`)
  await assert.rejects(() => loadProjectInstructions(root), /unknown capability/)
})
test('missing produces blocks', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:true\n    writes: []\n    produces: ["out/**"]\n    next: done\n`)
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new FakeExecutor({}), undefined, join(root, 'state')).start('fix bug', 'run-produces')
  assert.equal(result.state.status, 'blocked')
  assert.match(result.state.message ?? '', /missing produces/)
})
test('write violation rolls back', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  let rolledBack = false
  const guard: WorkspaceGuard = { before: async () => ({}), verify: async () => ['src/evil.ts'], rollback: async () => { rolledBack = true } }
  const result = await new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'simple' } }), guard, join(root, 'state')).start('fix bug', 'run-rollback')
  assert.equal(result.state.status, 'blocked')
  assert.equal(rolledBack, true)
})
test('fresh isolation copies declared outputs back and discards the worktree', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:node -e "require('fs').writeFileSync('out.txt','fresh');require('fs').writeFileSync('where.txt',process.cwd())"\n    isolation: fresh\n    writes: ["out.txt", "where.txt"]\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const stateDir = mkdtempSync(join(tmpdir(), 'fresh-state-'))
  const result = await new ProcessRuntime(instructions, new DefaultStepExecutor(root), new GitWorkspaceGuard(root), stateDir).start('fix bug', 'run-fresh')
  assert.equal(result.state.status, 'done')
  assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'fresh')
  assert.match(readFileSync(join(root, 'where.txt'), 'utf8'), /\/worktrees\/run-fresh\/only$/)
  assert.equal(existsSync(join(stateDir, 'worktrees', 'run-fresh', 'only')), false)
})
test('fresh isolation sees prior uncommitted outputs and preserves them', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: first\nsteps:\n  - id: first\n    run: command:node -e "require('fs').writeFileSync('out.txt','one')"\n    writes: ["out.txt"]\n    next: fresh\n  - id: fresh\n    run: command:node -e "const fs=require('fs'); if(!fs.existsSync('out.txt')) process.exit(3); fs.writeFileSync('second.txt','two')"\n    isolation: fresh\n    writes: ["second.txt"]\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new DefaultStepExecutor(root), new GitWorkspaceGuard(root), mkdtempSync(join(tmpdir(), 'fresh-state-'))).start('fix bug', 'run-fresh-prior')
  assert.equal(result.state.status, 'done')
  assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'one')
  assert.equal(readFileSync(join(root, 'second.txt'), 'utf8'), 'two')
})
test('fresh isolation can delete a tracked file', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:node -e "require('fs').rmSync('tracked.txt')"\n    isolation: fresh\n    writes: ["tracked.txt"]\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  writeFileSync(join(root, 'tracked.txt'), 'tracked\n')
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new DefaultStepExecutor(root), new GitWorkspaceGuard(root), mkdtempSync(join(tmpdir(), 'fresh-state-'))).start('fix bug', 'run-fresh-delete')
  assert.equal(result.state.status, 'done')
  assert.equal(existsSync(join(root, 'tracked.txt')), false)
})
test('fresh isolation keeps a deletion made before the step', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: first\nsteps:\n  - id: first\n    run: command:node -e "require('fs').rmSync('tracked.txt')"\n    writes: ["tracked.txt"]\n    next: fresh\n  - id: fresh\n    run: command:node -e "const fs=require('fs'); if(fs.existsSync('tracked.txt')) process.exit(3); fs.writeFileSync('out.txt','ok')"\n    isolation: fresh\n    writes: ["out.txt"]\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  writeFileSync(join(root, 'tracked.txt'), 'tracked\n')
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new DefaultStepExecutor(root), new GitWorkspaceGuard(root), mkdtempSync(join(tmpdir(), 'fresh-state-'))).start('fix bug', 'run-fresh-delete-prior')
  assert.equal(result.state.status, 'done')
  assert.equal(existsSync(join(root, 'tracked.txt')), false)
  assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'ok')
})
test('fresh isolation copies outputs even when the step commits', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:node -e "const fs=require('fs');fs.writeFileSync('out.txt','committed');require('child_process').execSync('git add out.txt && git commit -qm step')"\n    isolation: fresh\n    writes: ["out.txt"]\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new DefaultStepExecutor(root), new GitWorkspaceGuard(root), mkdtempSync(join(tmpdir(), 'fresh-state-'))).start('fix bug', 'run-fresh-commit')
  assert.equal(result.state.status, 'done')
  assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'committed')
})
test('fresh isolation rejects an undeclared path', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:node -e "require('fs').writeFileSync('evil.txt','x')"\n    isolation: fresh\n    writes: ["out.txt"]\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const result = await new ProcessRuntime(instructions, new DefaultStepExecutor(root), new GitWorkspaceGuard(root), mkdtempSync(join(tmpdir(), 'fresh-state-'))).start('fix bug', 'run-fresh-bad')
  assert.equal(result.state.status, 'blocked')
  assert.equal(existsSync(join(root, 'evil.txt')), false)
})
test('resume refuses a changed process definition', async () => {
  const root = fixture(process)
  const firstInstructions = await loadProjectInstructions(root)
  const stateDir = join(root, 'state')
  const runtime = new ProcessRuntime(firstInstructions, new FakeExecutor({ classify: { outcome: 'complex' } }), undefined, stateDir)
  await runtime.start('fix bug', 'run-hash')
  writeFileSync(join(root, '.agents/process.yaml'), `${process}\n# changed\n`)
  const nextInstructions = await loadProjectInstructions(root)
  const next = new ProcessRuntime(nextInstructions, new FakeExecutor({}), undefined, stateDir)
  await assert.rejects(() => next.resume('run-hash', 'approved'), /process definition changed/)
})
test('retry re-runs the failed step', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:true\n    writes: []\n    next: done\n`)
  const instructions = await loadProjectInstructions(root)
  let attempt = 0
  const executor = { run: async () => ({ outcome: ++attempt === 1 ? 'failed' : 'ok' }) }
  const runtime = new ProcessRuntime(instructions, executor, undefined, join(root, 'state'))
  const first = await runtime.start('fix bug', 'run-retry')
  assert.equal(first.state.status, 'failed')
  const second = await runtime.retry('run-retry')
  assert.equal(second.state.status, 'done')
})
test('retry force clears a stale run lock', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:true\n    writes: []\n    next: done\n`)
  const instructions = await loadProjectInstructions(root)
  const stateDir = join(root, 'state')
  let attempt = 0
  const executor = { run: async () => ({ outcome: ++attempt === 1 ? 'failed' : 'ok' }) }
  const runtime = new ProcessRuntime(instructions, executor, undefined, stateDir)
  await runtime.start('fix bug', 'run-force')
  mkdirSync(join(stateDir, 'run-force.lock'), { recursive: true })
  const result = await runtime.retry('run-force', true)
  assert.equal(result.state.status, 'done')
})
test('two waits and a branch resume', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: first\nsteps:\n  - id: first\n    run: command:true\n    writes: []\n    next: one\n  - id: one\n    wait:\n      for: human\n      ask: templates/one.md\n      outcomes: [go, stop]\n      record: one\n    next:\n      - {on: go, goto: two}\n      - {on: stop, goto: done}\n  - id: two\n    wait:\n      for: human\n      ask: templates/two.md\n      outcomes: [finish]\n      record: two\n    next: finish\n  - id: finish\n    run: command:true\n    writes: []\n    next: done\n`)
  const instructions = await loadProjectInstructions(root)
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({}), undefined, join(root, 'state'))
  const first = await runtime.start('fix bug', 'run-two-waits')
  assert.equal(first.wait?.step, 'one')
  const second = await runtime.resume('run-two-waits', 'go')
  assert.equal(second.wait?.step, 'two')
  const done = await runtime.resume('run-two-waits', 'finish')
  assert.equal(done.state.status, 'done')
})
test('declared failed transition is followed', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:true\n    writes: []\n    next:\n      - {on: ok, goto: done}\n      - {on: failed, goto: done}\n`)
  const instructions = await loadProjectInstructions(root)
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ only: { outcome: 'failed' } }), undefined, join(root, 'state'))
  const result = await runtime.start('fix bug', 'run-declared-fail')
  assert.equal(result.state.status, 'done')
})
test('resume after an allowed write does not require a clean tree', async () => {
  const root = fixture(`contract: superagent.process/v1\nentry: write\nsteps:\n  - id: write\n    run: command:true\n    writes: ["out.txt"]\n    next: gate\n  - id: gate\n    wait:\n      for: human\n      ask: templates/gate.md\n      outcomes: [approved]\n      record: gate\n    next: done\n`)
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 'test'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const instructions = await loadProjectInstructions(root)
  const stateDir = mkdtempSync(join(tmpdir(), 'process-state-'))
  const executor = { run: async (context: Parameters<StepExecutor['run']>[0]) => {
    if (context.step.id === 'write') writeFileSync(join(root, 'out.txt'), 'written\n')
    return { outcome: 'done' }
  } }
  const first = await new ProcessRuntime(instructions, executor, new GitWorkspaceGuard(root), stateDir).start('fix bug', 'run-write')
  assert.equal(first.state.status, 'waiting')
  const guard = new GitWorkspaceGuard(root, first.state.base)
  const resumed = await new ProcessRuntime(instructions, executor, guard, stateDir).resume('run-write', 'approved')
  assert.equal(resumed.state.status, 'done')
})
test('bad resume outcome fails', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'complex' } }), undefined, join(root, 'state'))
  await runtime.start('fix bug', 'run-3')
  await assert.rejects(() => runtime.resume('run-3', 'maybe'), /not one of/)
})
test('write guard violation blocks', async () => {
  const root = fixture(process)
  const instructions = await loadProjectInstructions(root)
  const guard: WorkspaceGuard = { before: async () => ({}), verify: async () => ['src/evil.ts'] }
  const runtime = new ProcessRuntime(instructions, new FakeExecutor({ classify: { outcome: 'simple' } }), guard, join(root, 'state'))
  const result = await runtime.start('fix bug', 'run-4')
  assert.equal(result.state.status, 'blocked')
  assert.match(result.state.message ?? '', /write scope/)
})
