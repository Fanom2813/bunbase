/** What functions write to the console, for Studio's logs. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { format } from 'node:util'

/** Where a function's console output also goes, while Studio records it. */
export type FunctionLog = (level: string, message: string) => void
const logStore = new AsyncLocalStorage<FunctionLog>()
let tapped = false

/** Run `fn`, a function given in code, also passing what it writes to the console to `log`. */
export function runWithConsole<T>(log: FunctionLog, fn: () => Promise<T>): Promise<T> {
  if (!tapped) {
    tapped = true
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      const write = console[method].bind(console)
      console[method] = (...args: unknown[]) => {
        write(...args)
        logStore.getStore()?.(method === 'warn' ? 'warning' : method, format(...args))
      }
    }
  }
  return logStore.run(log, fn)
}
