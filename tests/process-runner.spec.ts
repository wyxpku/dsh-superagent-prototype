import { test } from 'vitest'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ClaudeSkillRunner, ClaudeTeamRunner, CommandRunner } from '../src/process/runner.ts'
import type { StepContext } from '../src/process/types.ts'

function context(outcomes: string[], writes: string[] = []): StepContext {
  return {
    project: tmpdir(), commit: undefined, process: '.agents/process.yaml', files: [], runId: 'run-1',
    step: { id: 'classify', run: { kind: 'skill', value: 'skills/triage' }, needs: [], writes, produces: [], next: outcomes.map(on => ({ on, goto: 'done' })) },
    evidence: {}, outcomes, roles: [], input: 'fix the bug', delivery: { push: false, pr: false },
  }
}
function fakeClaude(script: string): { restore: () => void; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'))
  const file = join(dir, 'claude')
  writeFileSync(file, `#!/bin/sh\n${script}\n`)
  chmodSync(file, 0o755)
  const old = process.env.PATH
  process.env.PATH = `${dir}:${old ?? ''}`
  return { dir, restore: () => { process.env.PATH = old } }
}
test('skill outcome is read from the last OUTCOME line', async () => {
  const fake = fakeClaude(`printf '%s' '{"result":"working\\nOUTCOME: simple"}'`)
  try {
    const result = await new ClaudeSkillRunner(tmpdir()).run(context(['simple', 'complex']))
    assert.equal(result.outcome, 'simple')
  } finally { fake.restore() }
})
test('missing OUTCOME fails closed', async () => {
  const fake = fakeClaude(`printf '%s' '{"result":"no outcome"}'`)
  try { await assert.rejects(() => new ClaudeSkillRunner(tmpdir()).run(context(['simple','complex'])), /did not return OUTCOME/) }
  finally { fake.restore() }
})
test('is_error fails closed', async () => {
  const fake = fakeClaude(`printf '%s' '{"is_error":true,"result":"boom"}'`)
  try { await assert.rejects(() => new ClaudeSkillRunner(tmpdir()).run(context(['simple','complex'])), /is_error/) }
  finally { fake.restore() }
})
test('unexpected outcome fails closed', async () => {
  const fake = fakeClaude(`printf '%s' '{"result":"OUTCOME: maybe"}'`)
  try { await assert.rejects(() => new ClaudeSkillRunner(tmpdir()).run(context(['simple','complex'])), /unexpected outcome/) }
  finally { fake.restore() }
})
test('disallowed tools follow delivery and skill', async () => {
  const fake = fakeClaude(`printf '%s' '{"result":"OUTCOME: published"}'\nprintf '%s\\n' "$@" > "$(dirname "$0")/args"`)
  try {
    const ctx: StepContext = { ...context(['published']), step: { ...context(['published']).step, run: { kind: 'skill', value: 'skills/qwatt-publish' } }, delivery: { push: true, pr: true } }
    await new ClaudeSkillRunner(tmpdir()).run(ctx)
    const args = readFileSync(join(fake.dir, 'args'), 'utf8')
    assert.match(args, /Bash\(gh pr merge:\*\)/)
    assert.doesNotMatch(args, /Bash\(git push:\*\)/)
  } finally { fake.restore() }
})
test('team roles run as parallel subagents', async () => {
  const fake = fakeClaude(`printf '%s' '{"result":"OUTCOME: done"}'`)
  try {
    const ctx: StepContext = { ...context(['done']), roles: [{ id: 'reviewer', prompt: 'Review the change.' }, { id: 'tester', prompt: 'Test the change.' }] }
    const result = await new ClaudeTeamRunner(tmpdir()).run(ctx)
    assert.equal(result.outcome, 'done')
  } finally { fake.restore() }
})
test('a failed team role aborts its siblings before they write', async () => {
  const fake = fakeClaude(`if printf '%s' "$*" | grep -q 'Role: bad'; then sleep 0.2; exit 1; fi; sleep 2; echo late > "$(dirname "$0")/slow-marker"; printf '%s' '{"result":"OUTCOME: done"}'`)
  try {
    const ctx: StepContext = { ...context(['done']), roles: [{ id: 'bad' }, { id: 'slow' }] }
    await assert.rejects(() => new ClaudeTeamRunner(tmpdir()).run(ctx))
    await new Promise(resolve => setTimeout(resolve, 3000))
    assert.equal(existsSync(join(fake.dir, 'slow-marker')), false)
  } finally { fake.restore() }
})
test('non-zero claude exit fails closed', async () => {
  const fake = fakeClaude('exit 1')
  try { await assert.rejects(() => new ClaudeSkillRunner(tmpdir()).run(context(['simple','complex']))) }
  finally { fake.restore() }
})
test('OUTCOME: failed is returned for the runtime to handle', async () => {
  const fake = fakeClaude(`printf '%s' '{"result":"OUTCOME: failed"}'`)
  try { assert.equal((await new ClaudeSkillRunner(tmpdir()).run(context(['simple','complex']))).outcome, 'failed') }
  finally { fake.restore() }
})
test('command runner reports ok and failed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'command-'))
  const command: StepContext = { ...context([], []), step: { id: 'run', run: { kind: 'command', value: 'node -e "process.exit(0)"' }, needs: [], writes: [], produces: [], next: 'done' } }
  assert.equal((await new CommandRunner(root).run(command)).outcome, 'ok')
  const bad: StepContext = { ...command, step: { ...command.step, id: 'bad', run: { kind: 'command', value: 'node -e "process.exit(2)"' } } }
  assert.equal((await new CommandRunner(root).run(bad)).outcome, 'failed')
})
