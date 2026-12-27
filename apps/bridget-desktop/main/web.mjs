import { createServer } from 'node:http'
import { randomBytes, randomUUID, createHash, randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { extname, join } from 'node:path'
import guard from './vendor/http-guard-kit.cjs'
import { line, requireThat, uuid } from './store.mjs'
import { bytes, json, Problem, readRequest, replyFailure, whileListening } from './network.mjs'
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
const policy="default-src 'none'; manifest-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'"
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
export function createPortal({origin,label,devices,invoke,subscribe=null,requireSSO=true,tools=false}){
  const url=new URL(origin)
  requireThat(url.protocol==='https:'&&url.origin===origin,'Adresse sécurisée du bureau invalide.')
  const station=label?.trim()||url.host
  const shared=requireSSO&&tools===true
  const redirect=shared?'<script src="./portal-entry.js"></script>':''
  const page=pairingPage(station).replace('</head>',redirect+'</head>')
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
    const index=method==='GET'&&raw.startsWith('?')
    const path=index?'':raw
    const writing=method==='POST'
    if(method!=='GET'&&!writing)throw new Problem(405,'Méthode refusée.')
    if(writing){
      if(headers.origin!==origin||headers['sec-fetch-site']&&headers['sec-fetch-site']!=='same-origin'||
        !guard.ecritureAutorisee({methode:method,origine:headers.origin,secFetchSite:headers['sec-fetch-site']},[origin],{exigerOrigine:true}))throw denied()
    }
    if(!writing&&path==='session-policy'){
      const associated=Boolean(devices.lookup(headers,principal,null,false))
      const {idle,maximum}=devices.policy()
      return json(res,200,{associated,idle,maximum})
    }
    const renew=()=>res.setHeader('Set-Cookie',cookie+'='+devices.token(headers)+'; Max-Age='+devices.maxAge()+scope)
    const id=devices.lookup(headers,principal,path==='logout'||path==='pair'?null:renew)
    // Vérification locale au portail, indépendante du poste qui héberge le fil.
    if(!writing&&path==='session')return json(res,200,{associated:Boolean(id)})
    if(!writing&&appAssets.has(path))return send(res,types[extname(path)],await readFile(join(renderer,path)))
    if(!writing&&path==='deconnecte'){
      if(id){
        res.writeHead(303,{Location:base})
        return res.end()
      }
      const locked=page.slice(0,page.indexOf('<main>'))+
        '<main class="lockedScreen"><h1>Navigateur non reconnu</h1><p>Ouvrez le Bureau dans le navigateur déjà associé. Si vous avez changé de navigateur ou effacé ses données, utilisez un nouveau code. Vos conversations restent sur leurs postes.</p>'+
        '<a href="./">Associer de nouveau ce navigateur</a></main></body></html>'
      return send(res,types['.html'],locked)
    }
    if(id&&!writing&&!path)renew()
    if(!writing&&path==='check-session.js')return send(res,types['.js'],await readFile(join(renderer,path)))
    if(shared&&!writing&&path==='portal-entry.js')return send(res,types['.js'],await readFile(join(renderer,path)))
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
    const component=shared&&!writing&&(path==='service-access.mjs'||/^vendor\/service-[a-z_-]+\.(?:mjs|css)$/.test(path))
    if(!id&&!component){
      if(!writing&&!path){
        // Un lien externe peut arriver sans le cookie Strict. Vérifier depuis notre origine.
        const form=access(raw)
        return send(res,types['.html'],headers['sec-fetch-site']==='cross-site'?
          form.replace('</head>','<script defer src="./check-session.js"></script></head>'):form)
      }
      if(!writing&&path===logoPath)return send(res,types['.svg'],await readFile(join(renderer,logoPath)))
      throw new Problem(401,'Cet appareil doit être associé depuis les paramètres du bureau.')
    }
    if(!writing&&(path==='events'||path.startsWith('events?'))){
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
      return json(res,200,{ok:true,value})
    }
    const file=path||'index.html'
    if(!shared&&file.startsWith('vendor/service-'))throw new Problem(404,'Ressource introuvable.')
    const type=types[extname(file)]
    if(!type||! /^(?:vendor\/)?[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(file))throw new Problem(404,'Ressource introuvable.')
    let data=await readFile(join(renderer,file)).catch(()=>null)
    if(!data)throw new Problem(404,'Ressource introuvable.')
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
    if(file==='index.html'||file==='document-tab.html')res.setHeader('Content-Security-Policy',policy+'; '+frames)
    if(file==='index.html')data=data.toString().replace("frame-src 'self'",frames).replace("connect-src 'none'","connect-src 'self'").replace("form-action 'none'","form-action 'self'")
      .replace('</head>',appManifest+redirect+(shared?'<link rel="stylesheet" href="vendor/service-styles.css">':'')+'</head>')
    send(res,type,data)
  }
  return createServer({requestTimeout:30000,headersTimeout:12000},whileListening((req,res)=>handle(req,res).catch(e=>replyFailure(res,e))))
}
