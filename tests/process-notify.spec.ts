import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CommandNotifier } from '../src/process/notify.ts'
import type { RunState } from '../src/process/types.ts'

const state = { id: 'run-1', project: '/tmp', process: '.agents/process.yaml', status: 'done', current: 'finalize', input: 'x', evidence: {}, history: [] } as RunState

test('command notifier sends one JSON event on stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-'))
  const output = join(dir, 'event.json')
  const script = join(dir, 'read.sh')
  writeFileSync(script, `#!/bin/sh\ncat > "$1"\n`)
  const notifier = new CommandNotifier(`sh ${script} ${output}`)
  await notifier.send({ kind: 'done', state: { ...state, project: dir } })
  for (let i = 0; i < 50; i++) {
    try { readFileSync(output, 'utf8'); break } catch { await new Promise(resolve => setTimeout(resolve, 20)) }
  }
  const parsed = JSON.parse(await readFileSync(output, 'utf8')) as { kind: string; state: { id: string } }
  assert.equal(parsed.kind, 'done')
  assert.equal(parsed.state.id, 'run-1')
})
