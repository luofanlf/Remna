import { expect, test } from 'vitest'
import { agentCommand, createSidecar } from './transport'

const command = agentCommand(false, process.cwd())

test('并发首次握手复用同一子进程，未知方法被拒绝', async () => {
  const client = createSidecar(command)
  try {
    const [a, b] = await Promise.all([client.start(), client.start()])
    expect(a.request).toBe(b.request)
    await expect(a.request('unknown', {}, 1000)).rejects.toThrow()
  } finally {
    await client.close()
  }
  await expect(client.start()).rejects.toThrow()
})

test('拒绝握手版本不符的进程', async () => {
  const client = createSidecar({ file: command.file, args: ['-I', '-c', `
import json
m = json.loads(input())
print(json.dumps(dict(jsonrpc="2.0", id=m["id"], result=dict(version=2, methods=[]))), flush=True)
input()
`] })
  await expect(client.start()).rejects.toThrow('版本')
  await client.close()
})
