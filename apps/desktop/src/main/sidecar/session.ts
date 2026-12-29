import type { Backend } from './backend'
import { TaskError } from '../task-error'
import type { BackendState } from '../../shared/library'

// One launch plus at most one replacement. Requests belong to one instance, never to the session.
export async function backendSession(launch: () => Promise<Backend>, notify: (state: BackendState) => void) {
  let current: Backend | undefined
  let restart: Promise<Backend | undefined> | undefined
  let closing = false

  function watch(client: Backend) {
    current = client
    void client.closed.then(() => recover(client))
  }

  function recover(previous: Backend) {
    if (closing) return
    if (current !== previous) return current ?? restart
    current = undefined
    if (restart) {
      notify('offline')
      return
    }
    notify('restarting')
    restart = previous.closed.then(async () => {
      if (closing) return
      const client = await launch()
      if (closing) {
        await client.close()
        return
      }
      watch(client)
      notify('ready')
      return client
    }).catch(() => {
      if (!closing) notify('offline')
      return undefined
    })
    return restart
  }

  watch(await launch())
  return {
    current() {
      if (!current || current.stopped || closing) throw new TaskError('本地后端未就绪，请稍后重试', 'state')
      return current
    },
    recover,
    async close() {
      closing = true
      await (current ?? await restart)?.close()
    }
  }
}

export type Session = Awaited<ReturnType<typeof backendSession>>
