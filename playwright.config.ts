import { defineConfig } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Also cover direct Playwright invocations and the second-instance subprocess.
delete process.env.ELECTRON_RUN_AS_NODE
process.env.REMNA_BACKGROUND ??= '1'
const binary = process.env.REMNA_PACKAGED
if (binary && process.env.REMNA_BACKGROUND !== '0') {
  const archive = join(dirname(binary), '../Resources/app.asar')
  if (!readFileSync(archive).includes('REMNA_BACKGROUND')) {
    throw new Error('该安装包不支持后台测试。请用当前代码重新打包。')
  }
}

export default defineConfig({
  testDir: './tests',
  workers: 1,
  timeout: 45_000,
  use: { screenshot: 'only-on-failure' }
})
