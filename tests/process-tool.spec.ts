import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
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
  writeFileSync(join(root, '.agents/process.yaml'), `contract: superagent.process/v1\nentry: only\nsteps:\n  - id: only\n    run: skill:skills/triage\n    writes: []\n    next: done\n`)
  writeFileSync(join(root, 'skills/triage/SKILL.md'), '# triage\n')
  writeFileSync(join(root, 'templates/gate.md'), '# gate\n')
  return root
}

test('orchestrator_process dry-runs the ticket project', async () => {
  const root = fixture()
  const ticket = { id: 't', execution: { name: 't', directory: root, assignment: '' } } as unknown as Ticket
  const host = { github: { deployment: { github: { login: 'bot' } } } } as unknown as ExecutorToolsHost
  const tool = executorTools(host, ticket).find(item => item.name === 'orchestrator_process')
  assert.ok(tool)
  const result = await tool.execute({ op: 'dry-run', project: root }, new AbortController().signal) as { entry: string; steps: unknown[] }
  assert.equal(result.entry, 'only')
  assert.equal(result.steps.length, 1)
  await assert.rejects(() => tool.execute({ op: 'dry-run', project: '/etc' }, new AbortController().signal), /inside the ticket execution directory/)
})
