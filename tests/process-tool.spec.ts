import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import type { Ticket } from '../src/core/index.ts'

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), 'process-tool-'))
  mkdirSync(join(root, '.agents'), { recursive: true })
  mkdirSync(join(root, 'skills/triage'), { recursive: true })
  mkdirSync(join(root, 'templates'), { recursive: true })
  writeFileSync(join(root, 'AGENTS.md'), '# P\n\nRead [process](.agents/process.yaml).\n')
  writeFileSync(join(root, '.agents/process.yaml'), `contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: command:node -e "process.exit(0)"\n    writes: []\n    next: gate\n  - id: gate\n    wait:\n      for: human\n      ask: templates/gate.md\n      outcomes: [approved]\n      record: gate\n    next: done\n`)
  writeFileSync(join(root, 'templates/gate.md'), '# gate\n')
  return root
}

test('orchestrator_process dry-runs the ticket project', async () => {
  const root = fixture()
  execFileSync('git', ['-C', root, 'init', '-q'])
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@e.com'])
  execFileSync('git', ['-C', root, 'config', 'user.name', 't'])
  execFileSync('git', ['-C', root, 'add', '.'])
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base'])
  const ticket = { id: 't', execution: { name: 't', directory: root, assignment: '' } } as unknown as Ticket
  const host = { github: { deployment: { github: { login: 'bot' } } } } as unknown as ExecutorToolsHost
  const tool = executorTools(host, ticket).find(item => item.name === 'orchestrator_process')
  assert.ok(tool)
  const result = await tool.execute({ op: 'dry-run', project: root }, new AbortController().signal) as { entry: string; steps: unknown[] }
  assert.equal(result.entry, 'only')
  assert.equal(result.steps.length, 2)
  await assert.rejects(() => tool.execute({ op: 'dry-run', project: '/etc' }, new AbortController().signal), /inside the ticket execution directory/)
  const started = await tool.execute({ op: 'start', input: 'do it', run_id: 'tool-run' }, new AbortController().signal) as { status: string; pending?: { step: string } }
  assert.equal(started.status, 'waiting')
  assert.equal(started.pending?.step, 'gate')
  const resumed = await tool.execute({ op: 'resume', run_id: 'tool-run', outcome: 'approved' }, new AbortController().signal) as { status: string }
  assert.equal(resumed.status, 'done')
})
