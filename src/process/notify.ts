/** Generic notification sink: one command receives each wait/done/blocked event as JSON on stdin. */
import { spawn } from 'node:child_process'
import type { ProcessEvent } from './types.ts'

const NOTIFY_TIMEOUT_MS = 10_000

/** Delivers events to a project-supplied command, for example a chat webhook CLI. Failures are logged, not fatal. */
export class CommandNotifier {
  constructor(private readonly command: string) {}

  /** Resolves after the command exits or the timeout expires; it never rejects. */
  send(event: ProcessEvent): Promise<void> {
    return new Promise<void>((resolve) => {
      const child = spawn(this.command, {
        cwd: event.state.project,
        shell: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      })
      let done = false
      const finish = (why?: string): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (why) console.error(`notify failed: ${why}`)
        resolve()
      }
      const timer = setTimeout(() => { child.kill('SIGTERM'); finish('timed out') }, NOTIFY_TIMEOUT_MS)
      child.on('error', error => finish(error.message))
      child.on('close', code => finish(code === 0 ? undefined : `command exited ${code}`))
      child.stderr?.on('data', chunk => process.stderr.write(chunk))
      child.stdin?.on('error', error => finish(error.message))
      child.stdin?.end(`${JSON.stringify(event)}\n`)
    })
  }
}
