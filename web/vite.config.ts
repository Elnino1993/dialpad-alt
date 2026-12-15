import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
export default defineConfig({
  plugins: [react()], base: './',
  server: { port: 5178, strictPort: true, proxy: { '/api': 'http://127.0.0.1:8080', '/sip': { target: 'ws://127.0.0.1:5066', ws: true } } },
  // index.html: demo data. app.html: the same interface on the call service. stand.html: bare phone for checks. tv.html: screen on the wall. start.html: sign-up of a new company.
  build: { rollupOptions: { input: ['index.html', 'app.html', 'stand.html', 'tv.html', 'start.html'] } },
})
