import { createServer as createHttpsServer } from 'node:https'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
export function makeTlsCert(dir) {
  const key = join(dir, 'tls.key'), cert = join(dir, 'tls.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', cert, '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'
  ], { stdio: 'ignore' })
  return { key: readFileSync(key), cert: readFileSync(cert) }
}

export async function startHttpsFront(tlsOpts, getBackendPort) {
  const srv = createHttpsServer(tlsOpts, (req, res) => {
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: getBackendPort(),
      method: req.method,
      path: req.url,
      headers: req.headers
    }, upRes => {
      res.writeHead(upRes.statusCode, upRes.headers)
      upRes.on('error',()=>res.destroy())
      upRes.pipe(res)
    })
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    res.on('close',()=>upstream.destroy())
    req.pipe(upstream)
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  return srv
}

export async function pairBrowser(browser, env) {
  const { code } = await env.station.invoke({ name: 'deviceCode', params: {} }, 'setup')
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    ignoreHTTPSErrors: true,
    ...(env.principal?{extraHTTPHeaders:{'x-authenticated-sub':env.principal}}:{})
  })
  const page = await context.newPage()
  await page.goto(env.base, { waitUntil: 'domcontentloaded' })
  await page.fill('input[name="name"]', 'Contrôle du bureau')
  await page.fill('input[name="code"]', code)
  await Promise.all([
    page.waitForURL(u => u.pathname.endsWith('/bureau/') && !u.pathname.endsWith('/pair')),
    page.click('button[type="submit"]')
  ])
  return { context, page }
}

// Les compteurs ne conservent ni URL, ni argument, ni contenu des trames.
export function trafficMeter(){
  const stats={calls:0,bytes:0,frames:0,frameBytes:0,ms:0}
  const frame=({payload})=>{stats.frames++;stats.frameBytes+=Buffer.byteLength(payload)}
  return {
    attach(page){
      page.on('websocket',ws=>{ws.on('framesent',frame);ws.on('framereceived',frame)})
    },
    async read(fn){
      const start=performance.now()
      stats.calls++
      try{
        const data=await fn()
        stats.bytes+=Buffer.byteLength(JSON.stringify(data)??'')
        return data
      }finally{stats.ms+=Math.round(performance.now()-start)}
    },
    report:()=>({...stats})
  }
}
