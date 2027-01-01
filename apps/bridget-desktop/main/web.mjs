import { createServer } from 'node:http'
import { randomBytes, randomUUID, createHash, randomInt } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { extname, join } from 'node:path'
import guard from './vendor/http-guard-kit.cjs'
import { line, requireThat, uuid } from './store.mjs'
import { bytes, compressBuffer, json, negotiateEncoding, Problem, readRequest, replyFailure, whileListening } from './network.mjs'
import { attachWebSocketPortal } from './ws-transport.mjs'
import { esc } from '../renderer/escape.mjs'
import { returnPath } from '../renderer/routes.mjs'
import { logoPath, mark } from '../renderer/mark.mjs'

const renderer=fileURLToPath(new URL('../renderer/',import.meta.url))
const types={'.html':'text/html; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.webmanifest':'application/manifest+json', '.png':'image/png', '.css':'text/css; charset=utf-8','.woff2':'font/woff2','.svg':'image/svg+xml','.txt':'text/plain; charset=utf-8'}
const sum=token=>createHash('sha256').update(token).digest('hex')
const cookie='__Secure-BridgetBureau'
const day=86400
const scope='; Path=/bureau/; HttpOnly; Secure; SameSite=Strict'
const denied=()=>new Problem(403,'Accès refusé. Ouvrez l’adresse privée et vérifiez le code sur le poste.')
export class Devices {
  constructor(store){
    this.s=store
    this.current=null
    store.db.exec(`CREATE TABLE IF NOT EXISTS browser_access(
      id INTEGER PRIMARY KEY CHECK(id=1),days INTEGER NOT NULL,idle INTEGER NOT NULL,maximum INTEGER NOT NULL)`)
    store.db.exec(`CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,hash TEXT NOT NULL UNIQUE,
       principal TEXT NOT NULL,name TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,last INTEGER NOT NULL)`)
    store.run('DELETE FROM devices WHERE expires<=?',Date.now())
  }
  policy(){
    return this.s.one('SELECT days,idle,maximum FROM browser_access WHERE id=1')||{days:30,idle:1800,maximum:28800}
  }
  configure({days,idle,maximum}={}){
    requireThat([7,30,90,365,0].includes(days)&&[900,1800,3600,28800,86400,0].includes(idle)&&
      [28800,86400,604800,2592000,0].includes(maximum),'Durée d’accès invalide.')
    return this.s.transaction(()=>{
      const now=Date.now()
      const previous=this.policy()
      this.s.run('INSERT OR REPLACE INTO browser_access(id,days,idle,maximum) VALUES(1,?,?,?)',days,idle,maximum)
      if(previous.days!==days){
        this.s.run('DELETE FROM devices WHERE expires<=?',now)
        this.s.run('UPDATE devices SET expires=CASE WHEN ?=0 THEN ? ELSE last+? END',days,Number.MAX_SAFE_INTEGER,days*day*1000)
      }
      return this.policy()
    })
  }
  expires(now){
    const {days}=this.policy()
    return days?now+days*day*1000:Number.MAX_SAFE_INTEGER
  }
  maxAge(){
    // Les navigateurs plafonnent le stockage. À chaque visite, le délai repart.
    return (this.policy().days||400)*day
  }
  issue(){
    const code=String(randomInt(1000000000)).padStart(9,'0')
    const expires=Date.now()+5*60000
    this.current={hash:sum(code),expires}
    return {code,expires}
  }
  use(value,name,principal,time=Date.now()){
    const code=String(value||'').replaceAll(' ','')
    const current=this.current
    if(!current||time>=current.expires||current.hash!==sum(code)||!principal)throw denied()
    const label=line(name,64)
    this.current=null
    const token=randomBytes(32).toString('base64url')
    this.s.run('INSERT INTO devices(id,hash,principal,name,created,expires,last) VALUES(?,?,?,?,?,?,?)',
      randomUUID(),sum(token),sum(principal),label,time,this.expires(time),time)
    return token
  }
  token(headers){return (headers.cookie||'').split(';').map(x=>x.trim()).find(v=>v.startsWith(cookie+'='))?.slice(cookie.length+1)}
  lookup(headers,principal,renew,touch=true){
    const value=this.token(headers)
    if(!value||value.length!==43)return null
    const now=Date.now()
    const device=this.s.one('SELECT id,last FROM devices WHERE hash=? AND principal=? AND expires>?',sum(value),sum(principal),now)
    if(touch&&device&&now-device.last>60000){
      this.s.run('UPDATE devices SET last=?,expires=? WHERE id=?',now,this.expires(now),device.id)
      renew?.()
    }
    return device?.id
  }
  list(){return this.s.all('SELECT id,name,created,last,expires FROM devices WHERE expires>? ORDER BY last DESC',Date.now())}
  revoke(id){
    requireThat(uuid(id),'Appareil inconnu.')
    this.s.run('DELETE FROM devices WHERE id=?',id)
    this.onRevoke?.(id)
  }
}

const appManifest='<link rel="manifest" href="./bridget.webmanifest" crossorigin="use-credentials">'
const appAssets=new Set(['bridget.webmanifest','bridget-192.png','bridget-512.png'])
const policy="default-src 'none'; manifest-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
const pairingPage=label=>`<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Accès au bureau Bridget</title>
<link rel="icon" type="image/svg+xml" href="${logoPath}">${appManifest}
<style>html{font:16px/1.5 system-ui;color-scheme:light dark}body{display:grid;place-items:center;margin:0;min-height:100dvh;background:light-dark(#f5f6fb,#161722);color:light-dark(#25283b,#fafaff)}
main{margin:18px;padding:clamp(20px,5vw,36px);max-width:350px;border:1px solid #878aa440;background:light-dark(white,#202230);border-radius:20px;box-shadow:0 12px 40px #1312320c}
h1{display:flex;align-items:center;gap:6px;font-size:clamp(20px,5.1vw,23px);margin:0}h1 img{flex:none}p{font-size:15px;overflow-wrap:anywhere}p[role=alert]{color:light-dark(#a32331,#ffb6b6)}label{display:block;font-size:14px;font-weight:550;margin-top:18px}
main input,main button{box-sizing:border-box;width:100%;border:1px solid #8585a456;border-radius:10px;padding:12px 14px;font:inherit;margin-top:6px}main button{background:#5546ce;color:white;cursor:pointer;margin-top:22px;font-weight:600;padding:5px 14px;min-height:36px}
#manageOnly{background:transparent;color:inherit;font-weight:500;margin-top:12px}
main input::placeholder{color:light-dark(#65677a,#c7c7d4);opacity:1}input[name=code]{font-variant-numeric:tabular-nums;letter-spacing:3px}main input:focus{outline:2px solid #8678eb;outline-offset:1px}</style>
</head><body><main><h1>${mark}Ouvrir mon bureau Bridget</h1><p>Dans <strong>Bridget Desktop</strong> ou sur un navigateur déjà associé, ouvrez <strong>Paramètres › Appareils</strong>.</p>
<p>Sur la ligne <strong>${esc(label)}</strong>, cliquez sur <strong>Afficher un code</strong>. Saisissez ici les neuf chiffres dans les cinq minutes.</p>
<form method="post" action="./pair"><label>Nom au choix pour cet appareil<input name="name" required maxlength="64" placeholder="Mon téléphone" autocomplete="off"></label>
<label>Code à neuf chiffres<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="11" required></label><button type="submit">Autoriser cet appareil</button></form></main></body></html>`
const send=(res,type,data,status=200)=>{
  res.writeHead(status,{'Content-Type':type})
  res.end(data)
}
const compressibleTypes=new Set(['.html','.mjs','.js','.css','.svg','.webmanifest','.txt'])
const MAX_COMPRESSED_CACHE_BYTES=32*1024*1024
function etagMatches(header,etag){
  if(typeof header!=='string'||!etag)return false
  const clean=v=>v.trim().replace(/^W\//,'')
  const target=clean(etag)
  return header.split(',').some(part=>{
    const item=clean(part)
    return item==='*'||item===target
  })
}
function parseRange(header,total){
  if(typeof header!=='string'||!header.startsWith('bytes='))return null
  const spec=header.slice(6).trim()
  if(!spec||spec.includes(','))return {invalid:true}
  const [rawStart,rawEnd]=spec.split('-')
  if(rawStart===''&&rawEnd===''){return {invalid:true}}
  let start,end
  if(rawStart===''){
    const suffix=Number(rawEnd)
    if(!Number.isSafeInteger(suffix)||suffix<=0)return {invalid:true}
    start=Math.max(0,total-suffix)
    end=total-1
  }else{
    start=Number(rawStart)
    end=rawEnd===''?total-1:Number(rawEnd)
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||start>=total||end<start)return {invalid:true}
    end=Math.min(end,total-1)
  }
  return {start,end}
}
export function createPortal({origin,label,devices,invoke,subscribe=null,readPiece=null,requireSSO=true,tools=false}){
  const url=new URL(origin)
  requireThat(url.protocol==='https:'&&url.origin===origin,'Adresse sécurisée du bureau invalide.')
  const wsOrigin='wss://'+url.host
  const connectPolicy="connect-src 'self' "+wsOrigin
  const station=label?.trim()||url.host
  const shared=requireSSO&&tools===true
  const redirect=shared?'<script src="./portal-entry.js"></script>':''
  const page=pairingPage(station).replace('</head>',redirect+'</head>')
  const fileCache=new Map()
  const compressedCache=new Map()
  let compressedBytes=0
  async function loadAsset(file){
    const full=join(renderer,file)
    const info=await stat(full).catch(()=>null)
    if(!info?.isFile())return null
    const cached=fileCache.get(file)
    if(cached&&cached.mtimeMs===info.mtimeMs&&cached.size===info.size)return cached
    const data=await readFile(full).catch(()=>null)
    if(!data)return null
    const digest=createHash('sha256').update(data).digest('hex')
    const entry={mtimeMs:info.mtimeMs,size:info.size,data,hash12:digest.slice(0,12),etag:'"'+digest.slice(0,16)+'"'}
    fileCache.set(file,entry)
    return entry
  }
  function getCompressed(cacheKey,raw,encoding){
    if(cacheKey&&compressedCache.has(cacheKey)){
      const hit=compressedCache.get(cacheKey)
      compressedCache.delete(cacheKey)
      compressedCache.set(cacheKey,hit)
      return hit
    }
    const result=compressBuffer(raw,encoding,{staticAsset:true})
    if(!result)return null
    if(cacheKey&&result.data.length<=4*1024*1024){
      while(compressedBytes+result.data.length>MAX_COMPRESSED_CACHE_BYTES&&compressedCache.size){
        const [oldKey,oldVal]=compressedCache.entries().next().value
        compressedCache.delete(oldKey)
        compressedBytes-=oldVal.data.length
      }
      compressedCache.set(cacheKey,result)
      compressedBytes+=result.data.length
    }
    return result
  }
  function sendAsset(req,res,{type,data,etag,immutable=false,noStore=false,compressible=false,cacheKey=null}){
    const cc=noStore?'private, no-store':immutable?'private, max-age=31536000, immutable':'private, no-cache'
    res.setHeader('Cache-Control',cc)
    if(etag&&!noStore)res.setHeader('ETag',etag)
    if(compressible)res.setHeader('Vary','Accept-Encoding')
    if(etag&&!noStore&&etagMatches(req.headers['if-none-match'],etag)){
      res.writeHead(304)
      return res.end()
    }
    const buf=Buffer.isBuffer(data)?data:Buffer.from(data,'utf8')
    const enc=compressible&&buf.length>=512?negotiateEncoding(req.headers['accept-encoding']):null
    const compressed=enc?getCompressed(cacheKey?cacheKey+':'+enc:null,buf,enc):null
    if(compressed){
      res.writeHead(200,{'Content-Type':type,'Content-Encoding':compressed.encoding,'Content-Length':compressed.data.length})
      return res.end(req.method==='HEAD'?undefined:compressed.data)
    }
    res.writeHead(200,{'Content-Type':type,'Content-Length':buf.length})
    return res.end(req.method==='HEAD'?undefined:buf)
  }
  function access(query){
    const p=new URLSearchParams(query)
    const value=returnPath(p).split('?')[1]||''
    const hidden=value?'<input type="hidden" name="favorite" value="'+esc(value)+'">':''
    const form=page.replace('<label>Nom',()=>hidden+'<label>Nom')
    if(!shared)return form
    // Le service conserve son contrôle SSO. Aucune commande du Bureau
    // (conversations ou abonnements) sans association du navigateur.
    return form.replace('</main>',`<button id="manageOnly" type="button">Gérer le service sans ouvrir mes fils</button></main>
      <script type="module" src="./service-access.mjs"></script>`)
  }
  const limiter=new guard.LimiteurDebit(guard.creerCompteurDebitMemoire())
  const limit=(nom,valeur,max)=>limiter.verifier([{nom,valeur,max,fenetreSecondes:60}])
  async function handle(req,res){
    for(const [key,value] of Object.entries(guard.enTetesSecuriteApi()))res.setHeader(key,value)
    // Le navigateur doit pouvoir indiquer son origine sur les POST de formulaire.
    // Ne jamais accepter une origine opaque ou communiquer l'adresse à un autre site.
    res.setHeader('Referrer-Policy','same-origin')
    res.setHeader('Cache-Control','private, no-store')
    res.setHeader('Content-Security-Policy',policy+"; frame-src 'none'")
    res.setHeader('Cross-Origin-Resource-Policy','same-origin')
    res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()')
    const principal=requireSSO?req.headers['x-authenticated-sub']:'private-device'
    if(!principal||typeof principal!=='string'||principal.length>512)throw denied()
    const base='/bureau/'
    if(!req.url.startsWith(base))throw new Problem(404,'Page introuvable.')
    const raw=req.url.slice(base.length)
    const {headers}=req
    const method=req.method==='HEAD'?'GET':req.method
    const qIdx=raw.indexOf('?')
    const rawPath=qIdx>=0?raw.slice(0,qIdx):raw
    const queryStr=qIdx>=0?raw.slice(qIdx+1):''
    const versionQuery=qIdx>=0&&/^v=[a-f0-9]{12}$/.test(queryStr)
    const cleanPath=rawPath===''||rawPath==='events'||rawPath==='piece'||versionQuery?rawPath:raw
    const index=method==='GET'&&rawPath===''
    const path=index?'':raw
    const writing=method==='POST'
    if(method!=='GET'&&!writing)throw new Problem(405,'Méthode refusée.')
    if(writing){
      if(headers.origin!==origin||headers['sec-fetch-site']&&headers['sec-fetch-site']!=='same-origin'||
        !guard.ecritureAutorisee({methode:method,origine:headers.origin,secFetchSite:headers['sec-fetch-site']},[origin],{exigerOrigine:true}))throw denied()
    }
    if(!writing&&cleanPath==='session-policy'){
      const associated=Boolean(devices.lookup(headers,principal,null,false))
      const {idle,maximum}=devices.policy()
      return json(res,200,{associated,idle,maximum},req)
    }
    const renew=()=>res.setHeader('Set-Cookie',cookie+'='+devices.token(headers)+'; Max-Age='+devices.maxAge()+scope)
    const id=devices.lookup(headers,principal,path==='logout'||path==='pair'?null:renew)
    // Vérification locale au portail, indépendante du poste qui héberge le fil.
    if(!writing&&cleanPath==='session')return json(res,200,{associated:Boolean(id)},req)
    if(!writing&&appAssets.has(cleanPath)){
      const asset=await loadAsset(cleanPath)
      if(!asset)throw new Problem(404,'Ressource introuvable.')
      const v=queryStr?new URLSearchParams(queryStr).get('v'):null
      return sendAsset(req,res,{type:types[extname(cleanPath)],data:asset.data,etag:asset.etag,
        immutable:Boolean(v&&v===asset.hash12),compressible:compressibleTypes.has(extname(cleanPath)),cacheKey:cleanPath+':'+asset.etag})
    }
    if(!writing&&cleanPath==='deconnecte'){
      if(id){
        res.writeHead(303,{Location:base})
        return res.end()
      }
      const locked=page.slice(0,page.indexOf('<main>'))+
        '<main class="lockedScreen"><h1>Navigateur non reconnu</h1><p>Ouvrez le Bureau dans le navigateur déjà associé. Si vous avez changé de navigateur ou effacé ses données, utilisez un nouveau code. Vos conversations restent sur leurs postes.</p>'+
        '<a href="./">Associer de nouveau ce navigateur</a></main></body></html>'
      return send(res,types['.html'],locked)
    }
    if(id&&!writing&&!cleanPath)renew()
    if(!writing&&cleanPath==='check-session.js'){
      const asset=await loadAsset(cleanPath)
      if(!asset)throw new Problem(404,'Ressource introuvable.')
      return sendAsset(req,res,{type:types['.js'],data:asset.data,etag:asset.etag,compressible:true,cacheKey:cleanPath+':'+asset.etag})
    }
    if(shared&&!writing&&cleanPath==='portal-entry.js'){
      const asset=await loadAsset(cleanPath)
      if(!asset)throw new Problem(404,'Ressource introuvable.')
      return sendAsset(req,res,{type:types['.js'],data:asset.data,etag:asset.etag,compressible:true,cacheKey:cleanPath+':'+asset.etag})
    }
    if(writing&&path==='pair'){
      let token,target=''
      try{
        await limit('association',principal,8)
        if(headers['content-type']?.split(';')[0]!=='application/x-www-form-urlencoded')throw new Problem(415,'Formulaire requis.')
        const form=new URLSearchParams((await bytes(req,1024)).toString())
        target=form.get('favorite')||''
        token=devices.use(form.get('code'),form.get('name'),principal)
      }catch(error){
        const status=error.status||error.statutHttp
        if(![403,429].includes(status))throw error
        const msg=status===429?'Trop de tentatives. Attendez une minute avant de demander un autre code.':
          'Code refusé. Demandez un nouveau code sur la ligne '+esc(station)+' et utilisez-le une seule fois.'
        return send(res,types['.html'],access(target).replace('<form ',()=>'<p role="alert"><strong>'+msg+'</strong></p><form '),status)
      }
      res.writeHead(303,{'Set-Cookie':cookie+'='+token+'; Max-Age='+devices.maxAge()+scope,Location:returnPath(new URLSearchParams(target))})
      return res.end()
    }
    const component=shared&&!writing&&(cleanPath==='service-access.mjs'||/^vendor\/service-[a-z_-]+\.(?:mjs|css)$/.test(cleanPath))
    if(!id&&!component){
      if(!writing&&!cleanPath){
        // Un lien externe peut arriver sans le cookie Strict. Vérifier depuis notre origine.
        const form=access(raw)
        return send(res,types['.html'],headers['sec-fetch-site']==='cross-site'?
          form.replace('</head>','<script defer src="./check-session.js"></script></head>'):form)
      }
      if(!writing&&cleanPath===logoPath){
        const asset=await loadAsset(logoPath)
        if(!asset)throw new Problem(404,'Ressource introuvable.')
        return sendAsset(req,res,{type:types['.svg'],data:asset.data,etag:asset.etag,compressible:true,cacheKey:logoPath+':'+asset.etag})
      }
      throw new Problem(401,'Cet appareil doit être associé depuis les paramètres du bureau.')
    }
    if(!writing&&cleanPath==='piece'){
      if(typeof readPiece!=='function')throw new Problem(404,'Lecture de pièce indisponible.')
      await limit('appels',id,600)
      const q=new URLSearchParams(queryStr)
      const projectId=q.get('project')||''
      const fileId=q.get('file')||''
      const stationParam=q.get('station')||''
      const thumb=q.get('thumb')==='1'
      const w=Number(q.get('w')||384)
      requireThat(uuid(projectId)&&uuid(fileId),'Pièce non reconnue.')
      requireThat(!stationParam||/^[a-z0-9][a-z0-9-]{0,47}$/.test(stationParam),'Poste inconnu.')
      const bin=await readPiece({project:projectId,file:fileId,station:stationParam,thumb,maxDim:Number.isFinite(w)?w:384,device:id})
      if(id!==devices.lookup(headers,principal,null,false))throw new Problem(401,'Cet appareil n’est plus associé.')
      requireThat(!thumb||bin.bytes.length<35*1024,'Aperçu trop volumineux.')
      const pieceDigest=bin.digest||createHash('sha256').update(bin.bytes).digest('hex')
      const etag='"'+(bin.thumb?'thumb-'+bin.width+'-':'')+pieceDigest.slice(0,24)+'"'
      // Revalider les droits du lecteur et la pièce avant de réutiliser même une miniature.
      res.setHeader('Cache-Control','private, no-cache, must-revalidate')
      res.setHeader('ETag',etag)
      res.setHeader('Accept-Ranges','bytes')
      res.setHeader('X-Content-Type-Options','nosniff')
      if(etagMatches(headers['if-none-match'],etag)){
        res.writeHead(304)
        return res.end()
      }
      const total=bin.bytes.length
      if(headers.range&&total>0){
        const range=parseRange(headers.range,total)
        if(range?.invalid){
          res.writeHead(416,{'Content-Range':'bytes */'+total})
          return res.end()
        }
        if(range){
          const slice=bin.bytes.subarray(range.start,range.end+1)
          res.writeHead(206,{
            'Content-Type':bin.mime||'application/octet-stream',
            'Content-Range':`bytes ${range.start}-${range.end}/${total}`,
            'Content-Length':slice.length
          })
          return res.end(req.method==='HEAD'?undefined:slice)
        }
      }
      res.writeHead(200,{'Content-Type':bin.mime||'application/octet-stream','Content-Length':total})
      return res.end(req.method==='HEAD'?undefined:bin.bytes)
    }
    if(!writing&&cleanPath==='events'){
      if(typeof subscribe!=='function')throw new Problem(404,'Flux temps réel indisponible.')
      if(req.method==='HEAD'){
        res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'private, no-cache, no-store'})
        return res.end()
      }
      await limit('flux',id,40)
      const query=new URLSearchParams(path.split('?')[1]||'')
      const stationParam=query.get('station')||''
      const zones=(query.get('zones')||'').split(',').filter(Boolean)
      let ready=false,closed=false,keepAlive=null,lifetimeTimer=null,unsubscribe=null
      const buffered=[]
      const close=(destroy=false)=>{
        if(closed)return
        closed=true
        clearInterval(keepAlive)
        clearTimeout(lifetimeTimer)
        const unsub=unsubscribe
        unsubscribe=null
        unsub?.()
        if(!res.writableEnded&&!res.destroyed)res.end()
        if(destroy&&!res.destroyed)res.destroy()
      }
      const sendEvent=event=>{
        if(closed||res.writableEnded||res.destroyed)return
        const frame='data: '+JSON.stringify(event)+'\n\n'
        if(!ready){buffered.push(frame);return}
        if(res.writableLength>4*1024*1024){close(true);return}
        res.write(frame)
      }
      unsubscribe=subscribe({deviceId:id,station:stationParam,zones,send:sendEvent,close})
      req.socket?.setNoDelay?.(true)
      req.socket?.setTimeout?.(0)
      res.setHeader('Cache-Control','private, no-cache, no-store')
      res.setHeader('X-Accel-Buffering','no')
      res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8'})
      res.flushHeaders?.()
      ready=true
      for(const frame of buffered)res.write(frame)
      buffered.length=0
      const maxStreamMs=Math.min((devices.policy().maximum||28800)*1000,3600*1000)
      lifetimeTimer=setTimeout(()=>close(false),maxStreamMs)
      lifetimeTimer.unref?.()
      keepAlive=setInterval(()=>{
        if(closed||res.writableEnded||res.destroyed||!devices.lookup(headers,principal,null,false)){close(false);return}
        res.write(': keepalive\n\n')
      },20000)
      keepAlive.unref?.()
      req.on('close',()=>close(false))
      res.on('close',()=>close(false))
      res.on('error',()=>close(true))
      return
    }
    if(writing){
      if(path==='logout'){
        devices.revoke(id)
        res.writeHead(303,{'Set-Cookie':cookie+'=; Max-Age=0'+scope,Location:base})
        return res.end()
      }
      let q
      if(path==='api'){
        q=await readRequest(req)
        if(q?.name==='browser')await limit('navigation',id,4800)
        else await limit('appels',id,600)
      }
      else if(path==='upload'){
        await limit('appels',id,600)
        if(headers['content-type']!=='application/octet-stream')throw new Problem(415,'Pièce attendue.')
        const content=await bytes(req,12*1024*1024)
        q={name:'upload',params:{id:headers['x-project'],...(headers['x-host']?{_expectedStation:headers['x-host']}:{}),name:decodeURIComponent(headers['x-filename']||''),data:content.toString('base64')},
          station:headers['x-station']||''}
      }else throw new Problem(404,'Opération inconnue.')
      if(id!==devices.lookup(headers,principal))throw new Problem(401,'Cet appareil n’est plus associé.')
      const value=await invoke(q,id)
      if(id!==devices.lookup(headers,principal))throw new Problem(401,'Cet appareil n’est plus associé.')
      return json(res,200,{ok:true,value},req)
    }
    const file=cleanPath||'index.html'
    if(!shared&&file.startsWith('vendor/service-'))throw new Problem(404,'Ressource introuvable.')
    if(/^chunk-[A-Za-z0-9][A-Za-z0-9_.-]*\.mjs$/.test(file)){
      const chunkAsset=await loadAsset('vendor/core/'+file)
      if(!chunkAsset)throw new Problem(404,'Ressource introuvable.')
      return sendAsset(req,res,{type:types['.mjs'],data:chunkAsset.data,etag:chunkAsset.etag,
        immutable:true,compressible:true,cacheKey:'core-chunk:'+file+':'+chunkAsset.etag})
    }
    const ext=extname(file)
    const type=types[ext]
    if(!type||! /^(?:vendor\/)?[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file))throw new Problem(404,'Ressource introuvable.')
    if(file==='app-core.mjs'){
      const coreAsset=await loadAsset('vendor/app-core.mjs')
      if(!coreAsset)throw new Problem(404,'Ressource introuvable.')
      const v=versionQuery?queryStr.slice(2):null
      return sendAsset(req,res,{type,data:coreAsset.data,etag:coreAsset.etag,
        immutable:Boolean(v&&v===coreAsset.hash12),compressible:true,cacheKey:'app-core.mjs:'+coreAsset.etag})
    }
    if(ext==='.mjs'&&!file.startsWith('vendor/')){
      const [coreAsset,metaAsset]=await Promise.all([loadAsset('vendor/app-core.mjs'),loadAsset('vendor/app-core.json')])
      if(coreAsset&&metaAsset){
        let meta=null
        try{meta=JSON.parse(metaAsset.data.toString('utf8'))}catch{meta=null}
        const mod=meta?.modules?.[file]
        if(mod&&Array.isArray(mod.exports)&&mod.exports.length){
          const shim=`export { ${mod.exports.map(n=>`${mod.prefix}${n} as ${n}`).join(', ')} } from './app-core.mjs?v=${coreAsset.hash12}';\n`
          const buf=Buffer.from(shim,'utf8')
          const etag='"shim-'+coreAsset.hash12+'-'+createHash('sha256').update(buf).digest('hex').slice(0,8)+'"'
          return sendAsset(req,res,{type,data:buf,etag,immutable:false,compressible:true,cacheKey:'shim:'+file+':'+etag})
        }
      }
    }
    const asset=await loadAsset(file)
    if(!asset)throw new Problem(404,'Ressource introuvable.')
    if(file==='direct.html')throw new Problem(404,'Page introuvable.')
    if(file==='vendor/direct.html'){
      res.removeHeader('X-Frame-Options')
      res.setHeader('Referrer-Policy','no-referrer')
      res.setHeader('Content-Security-Policy',"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; media-src data: blob:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
    }
    if(file==='render.html'||file==='vendor/diagram.html'){
      res.removeHeader('X-Frame-Options')
      res.setHeader('Referrer-Policy','no-referrer')
      res.setHeader('Content-Security-Policy',"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'")
    }
    const frames='frame-src '+origin+base+'render.html '+origin+base+'vendor/diagram.html '+origin+base+'vendor/direct.html'
    if(file==='document-tab.html'){
      res.setHeader('Content-Security-Policy',policy.replace("connect-src 'self'",connectPolicy)+'; '+frames)
    }
    if(file==='index.html'){
      let html=asset.data.toString('utf8')
        .replace("frame-src 'self'",frames)
        .replace("connect-src 'none'",connectPolicy)
        .replace("form-action 'none'","form-action 'self'")
      const [cssBundle,jsBundle,diffStart,coreBundle,serviceStyles]=await Promise.all([
        loadAsset('vendor/app-bundle.css'),
        loadAsset('vendor/vendor-bundle.js'),
        loadAsset('diffusion-start.js'),
        loadAsset('vendor/app-core.mjs'),
        shared?loadAsset('vendor/service-styles.css'):Promise.resolve(null)
      ])
      if(cssBundle){
        html=html.replace(/(?:\s*<link\s+rel="stylesheet"\s+href="[^"]+">)+/,`\n  <link rel="stylesheet" href="vendor/app-bundle.css?v=${cssBundle.hash12}">`)
      }
      if(jsBundle){
        html=html.replace(/(?:\s*<script\s+src="vendor\/[^"]+\.js"><\/script>)+/,`\n  <script src="vendor/vendor-bundle.js?v=${jsBundle.hash12}"></script>`)
      }
      if(diffStart){
        html=html.replace('src="diffusion-start.js"','src="diffusion-start.js?v='+diffStart.hash12+'"')
      }
      if(coreBundle){
        html=html.replace('src="app.mjs"','src="app-core.mjs?v='+coreBundle.hash12+'"')
      }
      const serviceCssTag=shared?`<link rel="stylesheet" href="vendor/service-styles.css${serviceStyles?'?v='+serviceStyles.hash12:''}">`:''
      html=html.replace('</head>',appManifest+redirect+serviceCssTag+'</head>')
      res.setHeader('Content-Security-Policy',policy.replace("connect-src 'self'",connectPolicy)+'; '+frames)
      const htmlBuf=Buffer.from(html,'utf8')
      const htmlKey='index.html:'+createHash('sha256').update(htmlBuf).digest('hex').slice(0,16)
      return sendAsset(req,res,{type,data:htmlBuf,noStore:true,compressible:true,cacheKey:htmlKey})
    }
    const v=versionQuery?queryStr.slice(2):null
    const isImmutable=Boolean(v&&v===asset.hash12)
    return sendAsset(req,res,{type,data:asset.data,etag:asset.etag,immutable:isImmutable,
      compressible:compressibleTypes.has(ext),cacheKey:file+':'+asset.etag})
  }
  const server=createServer({requestTimeout:30000,headersTimeout:12000},whileListening((req,res)=>handle(req,res).catch(e=>replyFailure(res,e))))
  attachWebSocketPortal({server,origin,devices,invoke,subscribe,limit,requireSSO,base:'/bureau/'})
  return server
}
