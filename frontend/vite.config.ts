import { defineConfig, searchForWorkspaceRoot, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { readFileSync, readdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function localPdfAssets(): Plugin {
  const version = '6.5.438'
  const prefix = `/pdfjs/${version}/`
  const root = fileURLToPath(
    new URL('./node_modules/pdfjs-dist/', import.meta.url),
  )

  const assets = new Map<string, string>([
    ['pdf.worker.min.mjs', join(root, 'build/pdf.worker.min.mjs')],
  ])

  const manifest = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  )

  if (manifest.version !== version) {
    throw new Error('PDF.js asset version mismatch')
  }

  for (const directory of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
    for (const entry of readdirSync(join(root, directory), {
      withFileTypes: true,
    })) {
      if (!entry.isFile()) {
        throw new Error('Unexpected PDF.js asset entry')
      }

      // PDF scripting is not a HomeCloud viewer capability.
      // Keep licence notices, but omit QuickJS executable assets.
      if (
        directory === 'wasm' &&
        entry.name.toLowerCase().includes('quickjs') &&
        !entry.name.startsWith('LICENSE')
      ) {
        continue
      }

      assets.set(
        `${directory}/${entry.name}`,
        join(root, directory, entry.name),
      )
    }
  }

  assets.set('LICENSE', join(root, 'LICENSE'))

  function contentType(name: string) {
    if (name.endsWith('.mjs') || name.endsWith('.js')) return 'application/javascript'
    if (name.endsWith('.wasm')) return 'application/wasm'
    if (name === 'LICENSE') return 'text/plain; charset=utf-8'
    return 'application/octet-stream'
  }

  return {
    name: 'homecloud-local-pdf-assets',

    configureServer(server) {
      server.middlewares.use(prefix, (req, res) => {
        const requestPath = (req.url ?? '').split('?')[0]
        const name = requestPath.startsWith('/')
          ? requestPath.slice(1)
          : requestPath
        const filename = assets.get(name)

        if (
          !filename ||
          (req.method !== 'GET' && req.method !== 'HEAD')
        ) {
          res.statusCode = 404
          res.end()
          return
        }

        const bytes = readFileSync(filename)

        res.setHeader('Content-Type', contentType(name))
        res.setHeader('Content-Length', bytes.length)
        res.setHeader('X-Content-Type-Options', 'nosniff')

        res.end(req.method === 'HEAD' ? undefined : bytes)
      })
    },

    generateBundle() {
      for (const [name, filename] of assets) {
        this.emitFile({
          type: 'asset',
          fileName: `pdfjs/${version}/${name}`,
          source: readFileSync(filename),
        })
      }
    },
  }
}

export default defineConfig({
  plugins: [react(), localPdfAssets()],
  server: {
    port: 5173,
    // Linked node_modules in a local worktree can resolve font CSS assets
    // outside the workspace. Permit only these two package asset folders.
    fs: {
      allow: [
        searchForWorkspaceRoot(fileURLToPath(new URL('.', import.meta.url))),
        ...['manrope', 'jetbrains-mono'].map(name => realpathSync(fileURLToPath(new URL(`./node_modules/@fontsource-variable/${name}/files`, import.meta.url)))),
      ],
    },
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://localhost:3000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
})
