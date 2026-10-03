import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import electron from 'vite-plugin-electron'
import renderer from 'vite-plugin-electron-renderer'
import fs from 'node:fs'
import path from 'node:path'

export default defineConfig({
  base: './',
  plugins: [
    react(),
    // Only the main process is bundled. The preload is shipped as a hand-written
    // CommonJS file (electron/preload.cjs) and copied verbatim - see below and
    // the build script in package.json. There used to be a second entry here
    // building electron/preload.ts, whose output was then overwritten by that
    // copy, so the two sources silently drifted (preload.ts was missing
    // gemini:calibrate-quota and nothing ever surfaced it).
    //
    // The copy runs from `config`, which fires for `vite` as well as `vite build`,
    // because dist-electron/preload.cjs is gitignored: without it `npm run dev`
    // on a fresh clone opened a window with no bridge at all. The hook is safe to
    // run before the main-process build because vite-plugin-electron builds with
    // emptyOutDir: false.
    {
      name: 'strata-copy-preload',
      config() {
        fs.mkdirSync('dist-electron', { recursive: true })
        fs.copyFileSync('electron/preload.cjs', path.join('dist-electron', 'preload.cjs'))
      }
    },
    electron([
      {
        entry: 'electron/main.ts',
        vite: {
          build: {
            outDir: 'dist-electron',
            rollupOptions: {
              external: ['electron']
            }
          }
        }
      }
    ]),
    renderer()
  ]
})
