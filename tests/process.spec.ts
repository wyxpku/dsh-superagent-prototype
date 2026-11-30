import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadProjectInstructions, InstructionsError } from '../src/process/loader.ts'
import { validateProcess, ProcessError } from '../src/process/contract.ts'
import { buildPlan } from '../src/process/plan.ts'

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'process-'))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}

const process = `contract: superagent.process/v1
entry: classify
delivery: {push: true, pr: true}
steps:
  - id: classify
    run: skill:skills/triage
    writes: [".agents/notes/**"]
    next:
      - {on: simple, goto: implement}
      - {on: complex, goto: design}
  - id: design
    run: skill:skills/design
    writes: [".agents/notes/**"]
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
    run: command:pnpm test
    writes: ["src/**"]
    next: done
`
function files(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'AGENTS.md': '# Project\n\nRead [process](docs/process.md) and [contract](.agents/process.yaml).\n',
    'docs/process.md': '# Process\n\nContract: [.agents/process.yaml](../.agents/process.yaml)\n',
    'skills/triage/SKILL.md': '# triage\n',
    'skills/design/SKILL.md': '# design\n',
    'templates/gate.md': '# gate\n',
    '.agents/process.yaml': process,
    ...extra,
  }
}

test('loads AGENTS.md references and builds a plan', async () => {
  const root = project(files())
  const loaded = await loadProjectInstructions(root)
  assert.equal(loaded.processPath, '.agents/process.yaml')
  assert.equal(loaded.process.steps.length, 4)
  const plan = buildPlan(loaded)
  assert.equal(plan.entry, 'classify')
  assert.deepEqual(plan.waits, ['gate'])
  assert.equal(plan.delivery.push, true)
  assert.ok(plan.files.includes('docs/process.md'))
})
test('missing AGENTS.md blocks', async () => {
  const root = project({ '.agents/process.yaml': process })
  await assert.rejects(() => loadProjectInstructions(root), InstructionsError)
})
test('multiple process definitions block', async () => {
  const root = project(files({
    'docs/other.yaml': process,
    'AGENTS.md': '# Project\n\nRead [process](docs/process.md), [contract](.agents/process.yaml) and [other](docs/other.yaml).\n',
  }))
  await assert.rejects(() => loadProjectInstructions(root), /multiple process definitions/)
})
test('unknown next target blocks', () => {
  assert.throws(() => validateProcess({
    contract: 'superagent.process/v1',
    entry: 'a',
    steps: [{ id: 'a', run: 'command:true', writes: [], next: 'missing' }],
  }), ProcessError)
})
test('role writes must be inside step writes', () => {
  assert.throws(() => validateProcess({
    contract: 'superagent.process/v1', entry: 'a',
    steps: [{ id: 'a', run: 'skill:x', writes: ['out/**'], roles: [{ id: 'r', writes: ['evil/**'] }], next: 'done' }],
  }), /not in step writes/)
})
test('role writes may be nested under a step glob', () => {
  assert.doesNotThrow(() => validateProcess({
    contract: 'superagent.process/v1', entry: 'a',
    steps: [{ id: 'a', run: 'skill:x', writes: ['src/**'], roles: [{ id: 'r', writes: ['src/a/**'] }], next: 'done' }],
  }))
})
test('role isolation may be shared by default', () => {
  assert.doesNotThrow(() => validateProcess({
    contract: 'superagent.process/v1', entry: 'a',
    steps: [{ id: 'a', run: 'skill:x', writes: [], roles: [{ id: 'r', isolation: 'shared' }], next: 'done' }],
  }))
})
test('role isolation must match step isolation', () => {
  assert.throws(() => validateProcess({
    contract: 'superagent.process/v1', entry: 'a',
    steps: [{ id: 'a', run: 'skill:x', writes: [], isolation: 'shared', roles: [{ id: 'r', isolation: 'fresh' }], next: 'done' }],
  }), /isolation must match/)
})
test('wait requires human and outcomes', () => {
  assert.throws(() => validateProcess({
    contract: 'superagent.process/v1',
    entry: 'a',
    steps: [{ id: 'a', wait: { for: 'agent', ask: 'x', outcomes: [], record: 'r' }, writes: [], next: 'done' }],
  }), ProcessError)
})
test('unreachable steps block', () => {
  assert.throws(() => validateProcess({
    contract: 'superagent.process/v1',
    entry: 'a',
    steps: [
      { id: 'a', run: 'command:true', writes: [], next: 'done' },
      { id: 'b', run: 'command:true', writes: [], next: 'done' },
    ],
  }), /unreachable/)
})
