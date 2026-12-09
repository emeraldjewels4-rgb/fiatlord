import './proxy-bootstrap.mjs'
import './credentials-store.mjs'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { createServer as createViteServer } from 'vite'
import { credentialGuard } from './credential-guard.mjs'
import { openapi } from './openapi.mjs'
import tatumRouter from './routes/tatum.mjs'

const PORT = Number(process.env.PORT) || 3000
const root = process.cwd()

const app = express()
app.use(express.json())
app.use(credentialGuard)
app.get('/openapi.json', (_req, res) => res.json(openapi))
app.use('/api/tatum', tatumRouter)

async function start() {
  const vite = await createViteServer({
    root,
    server: { middlewareMode: true },
    appType: 'spa',
  })
  app.use(vite.middlewares)
  app.listen(PORT, '127.0.0.1', () => {
    console.log(`Dev server running on http://127.0.0.1:${PORT}`)
  })
}

start()
