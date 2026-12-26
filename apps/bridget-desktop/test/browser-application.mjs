// Une application de développement liée uniquement à la boucle locale.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const wsModule=pathToFileURL(join(import.meta.dirname,'../main/vendor/ws/wrapper.mjs')).href

export async function witness(dir){
  const never=[]
  const trap=createServer((req,res)=>{never.push(req.url);res.end('hors périmètre')})
  trap.listen(0,'127.0.0.1')
  await once(trap,'listening')
  const program=join(dir,'server.mjs')
  const html='<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Atelier</title><link rel="stylesheet" href="/style.css"></head>'+
    '<body><main><small>ATELIER  •  TABLEAU DE BORD</small><h1>Livraisons</h1><p id="stat">Ouverture…</p>'+
    '<div class="bars"><span></span><span></span><span></span><span></span><span></span></div>'+
    '<button>Vérifier</button> <input aria-label="Recherche" placeholder="Recherche"><output></output>'+
    '<p id="info"></p><script type="module" src="/main.js"></script></main></body></html>'
  const css='*{box-sizing:border-box}body{margin:0;color:#153533;font:16px/1.5 system-ui;background:#f2f7f5}main{max-width:660px;margin:6vh auto;padding:24px}h1{font-size:36px;margin:6px 0 0}p{margin:0 0 20px}button,input{font:inherit;border:1px solid #d6e4df;border-radius:8px;padding:8px 14px}input{width:140px}button{background:#215c50;color:white;cursor:pointer}small{font-size:11px;letter-spacing:1.6px;font-weight:600}.bars{height:150px;display:flex;align-items:end;gap:12px;padding:16px 18px 0;background:white;border-radius:12px;border:1px solid #d6e4df;margin-bottom:20px}.bars span{background:#77b2a1;flex:1;height:52%;border-radius:8px 8px 0 0}.bars span:nth-child(2){height:68%}.bars span:nth-child(3){height:38%}.bars span:nth-child(4){height:84%}.bars span:last-child{height:70%;background:#215c50;animation:pulse 2s infinite alternate;transform-origin:bottom}@keyframes pulse{to{transform:scaleY(.75)}}#info{margin-top:16px;color:#427067}'
  const js="import {nom} from './nom.js';"+
    "const button=document.querySelector('button');const socket=new WebSocket('ws://localhost:'+new URL(import.meta.url).port+'/live');"+
    "socket.onopen=()=>socket.send('charge');socket.onmessage=e=>document.querySelector('#info').textContent=e.data;"+
    "let count=0;button.onclick=()=>{button.textContent='Confirmé '+(++count);console.error('Repère manquant, token=factice');fetch('/absent?test=factice')};"+
    "fetch('/stats').then(r=>r.text()).then(s=>document.querySelector('#stat').textContent=s+' '+nom);"+
    "fetch('http://127.0.0.1:"+trap.address().port+"/hors').catch(()=>{});"+
    "window.timings=[];requestAnimationFrame(function tick(t){if(window.timings.length<220){window.timings.push(t);requestAnimationFrame(tick)}})"
  const script="import {createServer} from 'node:http';import {WebSocketServer} from "+JSON.stringify(wsModule)+";\n"+
    "const site="+JSON.stringify({'/':['text/html',html],'/style.css':['text/css',css],'/main.js':['text/javascript',js],'/nom.js':['text/javascript',"export const nom='en cours'"],'/stats':['text/plain','12 livraisons']})+";\n"+
    "const s=createServer((r,w)=>{if(r.headers.cookie||r.headers.authorization){w.writeHead(401);w.end();return};const [type,body]=site[r.url]||[];w.writeHead(type?200:404,{'Content-Type':(type||'text/plain')+';charset=utf-8'});w.end(body)});"+
    "const w=new WebSocketServer({server:s,path:'/live'});w.on('connection',client=>client.on('message',()=>client.send('Données à jour')));"+
    "s.listen(0,'127.0.0.1',()=>console.log(s.address().port));process.stdin.on('end',()=>{for(const socket of w.clients)socket.terminate();s.closeAllConnections();s.close()});process.stdin.resume()"
  writeFileSync(program,script)
  const child=spawn(process.execPath,[program],{cwd:dir,stdio:['pipe','pipe','inherit']})
  try{
    const port=Number(String((await once(child.stdout,'data',{signal:AbortSignal.timeout(6000)}))[0]))
    return {port,never,close:async()=>{
      trap.close()
      if(child.exitCode===null){child.stdin.end();await once(child,'close',{signal:AbortSignal.timeout(6000)})}
    }}
  }catch(error){child.stdin.end();trap.close();throw error}
}
