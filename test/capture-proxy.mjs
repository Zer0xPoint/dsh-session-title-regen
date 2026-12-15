// Capture proxy: listens on :1976 (where DSH's appleOnDevice route points), logs
// the exact request body fm receives, and forwards to the real `fm serve` on :1977.
// Used to compare what DSH actually sends vs. what we reconstruct by hand.
import { createServer, request as httpRequest } from 'node:http'
import { appendFileSync } from 'node:fs'

const LOG = '/tmp/fm-capture.log'
const UPSTREAM = { host: '127.0.0.1', port: 1977 }

function log(line) {
  appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`)
}

const server = createServer((req, res) => {
  // Answer /health with an fm-shaped body so the plugin's ensureFm probe sees the
  // proxy as "an fm server is up" and does not spawn a conflicting server on :1976.
  if (req.url === '/health' || req.url.startsWith('/health')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'capture proxy (fm-shaped)', models: [{ name: 'system', available: true }] }))
    return
  }
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    log(`=== ${req.method} ${req.url} ===`)
    log(`HEADERS: ${JSON.stringify(req.headers)}`)
    // Log the body (pretty-printed if JSON) so we can see system + messages exactly.
    let pretty = body.toString('utf8')
    try {
      const obj = JSON.parse(pretty)
      pretty = JSON.stringify(obj, null, 2)
    } catch { /* keep raw */ }
    log(`BODY (${body.length} bytes):\n${pretty}\n`)

    const up = httpRequest(
      { ...UPSTREAM, method: req.method, path: req.url, headers: { ...req.headers, host: `${UPSTREAM.host}:${UPSTREAM.port}` } },
      (upRes) => {
        res.writeHead(upRes.statusCode, upRes.headers)
        upRes.pipe(res)
      },
    )
    up.on('error', (err) => {
      log(`UPSTREAM ERROR: ${err.message}`)
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end(`proxy upstream error: ${err.message}`)
    })
    up.end(body)
  })
})

server.listen(1976, '127.0.0.1', () => {
  log(`=== capture proxy listening on :1976 -> :${UPSTREAM.port} ===`)
  console.log('capture proxy listening on :1976 -> :1977')
})