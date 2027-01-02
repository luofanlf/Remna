import tailwind from '@tailwindcss/vite'
import { randomBytes } from 'node:crypto'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ command }) => {
  // React Refresh injects a bootstrap script. Authorize it only on the local dev server.
  const nonce = command === 'serve' ? randomBytes(18).toString('base64') : undefined
  return {
    main: {},
    preload: {},
    renderer: {
      server: process.env.REMNA_PREVIEW === '1'
        ? { host: '127.0.0.1', port: 5187, strictPort: true, open: false }
        : undefined,
      html: { cspNonce: nonce },
      plugins: [react(), tailwind(), {
        name: 'remna-refresh-csp',
        apply: 'serve',
        transformIndexHtml: html => html.replace("default-src 'self';",
          `default-src 'self'; script-src 'self' 'nonce-${nonce}';`)
      }]
    }
  }
})
