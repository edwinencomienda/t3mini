import { defineConfig, type Plugin } from 'vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'

// Live dictation (/api/dictation/stream) and live events (/api/events/ws) are WebSockets, which
// go to the handlers registered on globalThis (src/server/dictation-stream.ts and
// src/server/events-stream.ts). Other upgrades, like Vite's own live reload, are left alone.
// app-server.mjs does the same in production.
const websocketStreams: Plugin = {
  name: 't3-mini-websocket-streams',
  configureServer(server) {
    server.httpServer?.on('upgrade', (request, socket, head) => {
      const url = request.url ?? ''
      let handle: Function | undefined
      if (url.startsWith('/api/dictation/stream')) {
        handle = (globalThis as { t3MiniDictationUpgrade?: Function }).t3MiniDictationUpgrade
      } else if (url.startsWith('/api/events/ws')) {
        handle = (globalThis as { t3MiniEventsUpgrade?: Function }).t3MiniEventsUpgrade
      } else {
        return
      }
      if (handle) handle(request, socket, head)
      else socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
    })
  },
}
// Tailscale phone access that was on before a restart comes back by itself (see
// src/server/remote.ts). Server code loads on the first request, so ask once it's listening.
// server.mjs does the same in production.
const resumePhoneAccess: Plugin = {
  name: 't3-mini-resume-phone-access',
  configureServer(server) {
    server.httpServer?.once('listening', () => {
      const address = server.httpServer?.address()
      if (!address || typeof address === 'string') return
      void fetch(`http://127.0.0.1:${address.port}/api/remote/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => {})
    })
  },
}
export default defineConfig({
  plugins: [tanstackStart(), react(), websocketStreams, resumePhoneAccess],
})
