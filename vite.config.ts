import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  build: {
    // Source maps so a production stack trace is readable. `hidden` keeps the
    // comment out of the shipped files, so the maps are there for us and not
    // advertised to visitors.
    sourcemap: 'hidden',
    rollupOptions: {
      output: {
        /**
         * The whole app used to ship as one 1.9 MB file, so a farmer opening the
         * login page downloaded Leaflet, Geoman, the HLS video player and the
         * entire admin console first.
         *
         * Splitting the heavy third-party libraries out means the browser can
         * fetch them in parallel, skip the ones a given page never asks for, and
         * keep them cached across deploys instead of re-downloading everything
         * whenever one line of app code changes.
         *
         * The bigger win — farmers not downloading admin pages at all — needs
         * route-level `React.lazy` in src/App.tsx, which is handed over in
         * docs/AUDIT_WEB.md (H1).
         */
        manualChunks(id) {
          if (!id.includes('node_modules')) return
          if (id.includes('leaflet') || id.includes('geoman')) return 'vendor-maps'
          if (id.includes('hls.js')) return 'vendor-video'
          if (id.includes('@supabase')) return 'vendor-supabase'
          if (id.includes('react-dom') || id.includes('/react/') || id.includes('scheduler')) return 'vendor-react'
          if (id.includes('react-router')) return 'vendor-router'
          if (id.includes('@tanstack')) return 'vendor-query'
          if (id.includes('lucide-react')) return 'vendor-icons'
          if (id.includes('zod') || id.includes('react-hook-form') || id.includes('@hookform')) return 'vendor-forms'
          if (id.includes('date-fns')) return 'vendor-dates'
          return 'vendor'
        },
      },
    },
    // Each vendor chunk is comfortably under this; a warning here now means a
    // real regression rather than permanent background noise.
    chunkSizeWarningLimit: 700,
  },
  server: {
    port: 5173,
  },
})
