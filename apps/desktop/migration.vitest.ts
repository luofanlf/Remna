import { defineConfig } from 'vitest/config'

// The packaged SQLite binding targets Electron's ABI, not the system Node ABI.
export default defineConfig({
  test: {
    include: ['src/main/*.baseline.ts', 'src/preload/index.test.ts'],
    env: { TZ: 'Asia/Shanghai' }
  }
})
