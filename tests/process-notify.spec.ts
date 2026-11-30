import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CommandNotifier } from '../src/process/notify.ts'
import type { RunState } from '../src/process/types.ts'

const state = { id: 'run-1', project: '/tmp', process: '.agents/process.yaml', status: 'done', current: 'finalize', input: 'x', evidence: {}, history: [] } as RunState

test('command notifier resolves only after a large JSON event is written', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'))
  const output = join(dir, 'event.json')
  const script = join(dir, 'read.sh')
  writeFileSync(script, `#!/bin/sh\ncat > "$1"\n`)
  const notifier = new CommandNotifier(`sh ${script} ${output}`)
  const large = 'x'.repeat(128 * 1024)
  await notifier.send({ kind: 'done', state: { ...state, project: dir, evidence: { output: large } } })
  const parsed = JSON.parse(readFileSync(output, 'utf8')) as { kind: string; state: { id: string; evidence: { output: string } } }
  assert.equal(parsed.kind, 'done')
  assert.equal(parsed.state.id, 'run-1')
  assert.equal(parsed.state.evidence.output.length, large.length)
})
