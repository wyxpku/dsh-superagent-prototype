/** Generic notification sink: one command receives each wait/done/blocked event as JSON on stdin. */
import { spawn } from 'node:child_process'
import type { ProcessEvent } from './types.ts'

/** Delivers events to a project-supplied command, for example a chat webhook CLI. Failures are logged, not fatal. */
export class CommandNotifier {
  constructor(private readonly command: string, private readonly cwd: string) {}

  send(event: ProcessEvent): void {
    const child = spawn(this.command, { cwd: this.cwd, shell: true, stdio: ['pipe', 'inherit', 'inherit'] })
    child.on('error', error => console.error(`notify failed: ${error.message}`))
    child.stdin?.end(`${JSON.stringify(event)}\n`)
  }
}
