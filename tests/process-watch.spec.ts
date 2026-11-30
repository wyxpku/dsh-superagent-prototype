import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ProcessWatcher } from '../src/app/process-watch.ts'
import type { RunState } from '../src/process/types.ts'

function state(id: string, ticket: string | undefined, status: RunState['status']): RunState {
  return { id, project: '/p', process: '.agents/process.yaml', ticket, status, current: 'gate', input: 'x', evidence: {}, history: [] }
}

test('watches ticket-tagged runs and deduplicates transitions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'process-watch-'))
  const notices: string[] = []
  const watcher = new ProcessWatcher({ notify: (name: string) => { notices.push(name) }, relay: (name: string) => { notices.push(name) } }, dir)
  writeFileSync(join(dir, 'run-1.json'), JSON.stringify(state('run-1', 'ticket-1', 'waiting')))
  watcher.poll(); watcher.poll()
  assert.deepEqual(notices, ['process:ticket-1:run-1:waiting:gate::'])
  writeFileSync(join(dir, 'run-1.json'), JSON.stringify(state('run-1', 'ticket-1', 'done')))
  watcher.poll()
  assert.equal(notices.length, 2)
  writeFileSync(join(dir, 'run-2.json'), JSON.stringify(state('run-2', undefined, 'done')))
  watcher.poll()
  assert.equal(notices.length, 2)
})
