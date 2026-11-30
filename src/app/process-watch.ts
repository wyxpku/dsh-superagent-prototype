/** Watches process runs tagged with a ticket and notifies the orchestrator at wait/done/blocked transitions. */
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { defaultStateDir } from '../process/state.ts'
import type { RunState } from '../process/types.ts'
import type { Sessions } from './sessions.ts'

const POLL_MS = 5000

/** One-line summary for the orchestrator; the panel can open the ticket for detail. */
function summary(state: RunState): string {
  if (state.status === 'waiting' && state.pending) return `Process ${state.id} waiting at ${state.pending.step}: ${state.pending.ask}. Resume with superagent-process resume --run ${state.id} --outcome <outcome>.`
  if (state.status === 'done') return `Process ${state.id} done`
  return `Process ${state.id} ${state.status}: ${state.message ?? ''}`.trim()
}

/** Polls the shared process state directory; only states tagged with a ticket are delivered. */
export class ProcessWatcher {
  private timer?: NodeJS.Timeout
  private readonly seen = new Map<string, string>()
  constructor(
    private readonly sessions: Pick<Sessions, 'notify' | 'relay'>,
    private readonly directory = defaultStateDir(),
    private readonly interval = POLL_MS,
    private readonly projectOf?: (ticket: string) => string | undefined,
  ) {}

  start(): void {
    if (this.timer) return
    this.poll()
    this.timer = setInterval(() => this.poll(), this.interval)
    this.timer.unref()
  }

  stop(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** Scans once; public for tests. */
  poll(): void {
    let names: string[]
    try { names = readdirSync(this.directory).filter(name => name.endsWith('.json')) } catch { return }
    for (const name of names) {
      let state: RunState
      try { state = JSON.parse(readFileSync(join(this.directory, name), 'utf8')) as RunState } catch { continue }
      if (!state.ticket || !['waiting', 'done', 'blocked', 'failed'].includes(state.status)) continue
      const project = this.projectOf?.(state.ticket)
      if (project && !resolve(state.project).startsWith(`${resolve(project)}/`) && resolve(state.project) !== resolve(project)) continue
      const signature = `${state.status}:${state.current}:${state.pending?.step ?? ''}:${state.message ?? ''}`
      if (this.seen.get(state.id) === signature) continue
      try {
        const text = summary(state)
        const request = `process:${state.ticket}:${state.id}:${signature}`
        // A relay wakes the orchestrator so it can surface the wait/blocked state to a person; the notice remains visible
        // in the panel without waking it for plain completions.
        if (state.status === 'waiting' || state.status === 'blocked' || state.status === 'failed') this.sessions.relay(request, text)
        else this.sessions.notify(request, { run: state.id, ticket: state.ticket, status: state.status, current: state.current }, text)
        this.seen.set(state.id, signature)
      } catch { /* the run store is the source of truth; a failed notice is retried on the next poll */ }
    }
  }
}
