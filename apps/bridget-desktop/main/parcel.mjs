// Le paquet décrit des données. Il ne contient ni base exécutable, ni chemin
// d'extraction fourni par un tiers, ni commande à reprendre sur le nouveau poste.
import { createHash } from 'node:crypto'
import { closeSync,createReadStream,createWriteStream,fsyncSync,linkSync,openSync,renameSync,rmSync } from 'node:fs'
import { link,mkdir,rename,rm,statfs,writeFile } from 'node:fs/promises'
import { join,basename,dirname } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { inflateRawSync } from 'node:zlib'
import { Store,uuid,line,requireThat } from './store.mjs'
import {IncomingDirect,readBlocks} from './direct-piece.mjs'
import {checkContent} from './piece-uploads.mjs'
import { bounded,storedLimit } from './workspace.mjs'
import { digest } from './history.mjs'

const bytesPerLine=48*1024*1024
// Une ligne de pièce contient les octets encodés et ses métadonnées.
const pieceLine=4*Math.ceil(storedLimit/3)+16384
export const parcelLimit=12*1024*1024*1024
const bad='Contenu de transfert incohérent ou incomplet. Le poste de départ conserve ses données.'
const missing='Pièce manquante ou illisible. Rétablissez-la avant de transférer cet agent.'
const terminal=['finished','cancelled','failed','refused']
const json=JSON.stringify
const parse=JSON.parse
const columns={
  threads:'id,project,agent,target,title,manual,favorite,archived,updated,draft,version,options,handoff,history,kairn',
  messages:'id,thread,role,body,time,job,files,summary,meta',
  jobs:'key,thread,project,kind,phase,payload,started,ended,task,remoteId,child,result,details,events',
  origins:'thread,source,remote,address,originRoot,fetched',
  turns:'thread,turn,stamp,meta',
  outputs:'hash,bytes',
  steps:'thread,turn,ref,position,time,kind,status,label,detail',
  files:'id,project,name,mime,size,digest',
  file_sources:'project,source,file',
  step_images:'thread,turn,ref,file'
}
const selected='(SELECT id FROM threads WHERE agent=?)'
const queries={
  threads:'agent=?',messages:'thread IN '+selected,jobs:'thread IN '+selected,
  origins:'thread IN '+selected,turns:'thread IN '+selected,
  outputs:'hash IN (SELECT detail FROM steps WHERE thread IN '+selected+')',
  steps:'thread IN '+selected,
  step_images:'thread IN '+selected
}
function options(value){
  const keep=['model','engine','effort','service','localModel']
  return Object.fromEntries(keep.filter(key=>typeof value?.[key]==='string').map(key=>[key,line(value[key],240)]))
}
function scrub(_key,value){
  return /^(token|authorization|access[_-]?token|password|secret|api[_-]?key|cookie|credentials?|session[_-]?token)$/i.test(_key)?undefined:value
}
function portable(kind,row){
  if(kind==='threads'){
    row.options=json(options(parse(row.options)))
    const kairn=parse(row.kairn)
    row.kairn=json(kairn?{...kairn,share:false}:null,scrub)
    row.history=json(parse(row.history).filter(r=>r.target===row.agent)
      .map(r=>({target:r.target,handoff:r.handoff,options:options(r.options)})))
  }else if(kind==='jobs'){
    // Les références de résultats sont des preuves, jamais des instructions
    // de continuation. Les arguments d'exécution ne sortent pas du poste.
    const {target,name,question,files,address,reference,options:opts}=parse(row.payload)
    row.payload=json({target,name,question,files,address,reference,options:options(opts),transferred:true},scrub)
    row.details=json(parse(row.details),scrub)
  }else if(kind==='outputs')row.bytes=Buffer.from(row.bytes).toString('base64')
  return row
}
function attachments(store,agent){
  const files=new Set()
  for(const [table,column,condition] of [['messages','m.files','m.thread IN '+selected],['threads',"json_extract(m.draft,'$.files')",'m.agent=?']]){
    const query="SELECT DISTINCT json_extract(item.value,'$.id') id FROM "+table+' m JOIN json_each('+column+') item WHERE '+condition
    for(const {id} of store.all(query,agent)){
      requireThat(uuid(id),missing)
      files.add(id)
    }
  }
  for(const {file} of store.all('SELECT DISTINCT file FROM step_images WHERE thread IN '+selected,agent)){
    requireThat(uuid(file),missing)
    files.add(file)
  }
  return files
}
export async function inspectFiles(service,agent){
  const p=service.store.must('projects',agent.project)
  const ids=attachments(service.store,agent.id)
  let size=0,largest=0
  for(const id of ids){
    const file=service.workspace.file(p,id)
    try{await service.workspace.verifySource(id)}catch{throw Error(missing)}
    size+=file.size
    largest=Math.max(largest,file.size)
  }
  const stepImages=!!service.store.one('SELECT 1 FROM step_images WHERE thread IN '+selected+' LIMIT 1',agent.id)
  return {files:ids.size,size,largest,stepImages}
}
function groupNames(store,agent){
  const path=[]
  let next=agent.groupId
  while(next){
    const g=store.must('groups_local',next)
    requireThat(path.length<64&&g.project===agent.project,bad)
    path.unshift(g.name)
    next=g.parent
  }
  // M10 : si l'agent est classé par libellé global v3 sans groupId legacy, transporter son premier libellé.
  if(!path.length){
    const link=store.one('SELECT label FROM agent_labels WHERE agent=? ORDER BY sort_order, rowid LIMIT 1',agent.id)
    let cur=link?.label||null
    const seen=new Set()
    while(cur&&!seen.has(cur)){
      seen.add(cur)
      const lbl=store.one('SELECT id,name,parent FROM labels WHERE id=?',cur)
      if(!lbl)break
      requireThat(path.length<64,bad)
      path.unshift(lbl.name)
      cur=lbl.parent
    }
  }
  return path
}
async function *records(service,meta,local){
  const {store:s,workspace}=service
  const a=s.must('agents',meta.agent),p=s.must('projects',a.project)
  const {id,name,kind,address,pilot,favorite,mandate,lifetime}=a
  yield ['profile',local?{...a,groups:groupNames(s,a),owner:s.one('SELECT * FROM custody WHERE agent=?',id)}:
    {id,name,kind,address,pilot,favorite,mandate,lifetime,options:options(a.options),
    move:meta.id,generation:meta.generation,groups:groupNames(s,a)}]
  for(const id of attachments(s,a.id)){
    const file=workspace.file(p,id)
    const source=s.one('SELECT source FROM file_sources WHERE project=? AND file=?',p.id,id)?.source
    if(file.size>storedLimit){
      const large=workspace.directSource(id)
      let at=0
      for await(const bytes of readBlocks(large.source,large.size,large.digest)){
        yield ['pieceBlock',{id,name:file.name,size:file.size,digest:large.digest,source,at,data:bytes.toString('base64')}]
        at+=bytes.length
      }
      continue
    }
    const buf=await workspace.verifiedBytes(id)
    requireThat(buf.length===file.size,missing)
    yield ['piece',{id,name:file.name,size:file.size,mime:file.mime,source,data:buf.toString('base64')}]
  }
  for(const [table,where] of Object.entries(queries)){
    const order=table==='outputs'?'hash':table==='step_images'?'thread,turn,ref':'rowid'
    const statement=s.db.prepare('SELECT '+columns[table]+' FROM '+table+' WHERE '+where+' ORDER BY '+order)
    for(const row of statement.iterate(a.id))yield [table,local&&table!=='outputs'?row:portable(table,row)]
  }
}
export function buildParcel(service,meta,file){
  return writeRecords(records(service,meta,false),file)
}
// Cette copie privée n'emprunte jamais le canal du transfert. Elle conserve
// aussi les réglages et les reçus locaux que le paquet sortant exclut.
export async function saveRetired(service,meta,dir){
  if(!service.store.one('SELECT 1 FROM agents WHERE id=?',meta.agent))return
  try{
    await writeRecords(records(service,meta,true),join(dir,'avant-retour'))
  }catch{throw Error('Sauvegarde locale de l’ancienne copie impossible. Vérifiez les pièces et l’espace disponible avant de confirmer.')}
}
function keepRetired(dir,agent){
  const folder=dirname(dir),dest=join(folder,agent+'.avant-retour')
  try{
    rmSync(dest+'.tmp',{force:true})
    linkSync(join(dir,'avant-retour'),dest+'.tmp')
    renameSync(dest+'.tmp',dest)
    const fd=openSync(folder,'r')
    try{fsyncSync(fd)}finally{closeSync(fd)}
  }catch{throw Error('La sauvegarde locale de retour n’a pas pu être conservée. L’ancienne copie est intacte.')}
}
async function writeRecords(rows,file){
  const hash=createHash('sha256')
  let size=0
  async function *lines(){
    for await(const row of rows){
      const buffer=Buffer.from(json(row)+'\n')
      size+=buffer.length
      requireThat(buffer.length<=(row[0]==='piece'?pieceLine:bytesPerLine)&&size<=parcelLimit,'Ce transfert dépasse la taille admise. Aucune activation.')
      hash.update(buffer)
      yield buffer
    }
  }
  await rm(file+'.tmp',{force:true})
  await pipeline(Readable.from(lines()),createWriteStream(file+'.tmp',{mode:0o600,flags:'wx',flush:true}))
  await rename(file+'.tmp',file)
  return {hash:hash.digest('hex'),size}
}

// Les tailles sont contrôlées avant le décodage. La destination construit une
// base neuve avec son propre schéma, jamais avec une instruction reçue du pair.
async function *readParcel(file,meta){
  const hash=createHash('sha256')
  let pending=[],length=0,size=0
  for await(const data of createReadStream(file,{highWaterMark:1024*1024})){
    size+=data.length
    requireThat(size<=meta.size,bad)
    hash.update(data)
    let pos=0
    for(let n=data.indexOf(10);n!==-1;n=data.indexOf(10,pos)){
      const total=length+n-pos
      requireThat(total<=pieceLine,bad)
      const last=data.subarray(pos,n)
      const buffer=length?Buffer.concat([...pending,last],total):last
      pending=[]
      length=0
      requireThat(total<=bytesPerLine||buffer.toString('ascii',0,9)==='["piece",',bad)
      const row=parse(buffer.toString('utf8'))
      requireThat(total<=bytesPerLine||row[0]==='piece',bad)
      requireThat(Array.isArray(row)&&row.length===2&&row[1]&&Object.getPrototypeOf(row[1])===Object.prototype,bad)
      yield row
      pos=n+1
    }
    if(pos<data.length){
      length+=data.length-pos
      requireThat(length<=pieceLine,bad)
      pending.push(data.subarray(pos))
    }
  }
  requireThat(!pending.length&&size===meta.size&&hash.digest('hex')===meta.hash,bad)
}
function insert(s,table,data,statements){
  const keys=columns[table].split(',')
  if(!statements.has(table))statements.set(table,s.db.prepare('INSERT INTO '+table+'('+columns[table]+') VALUES('+keys.map(()=>'?').join(',')+')'))
  statements.get(table).run(...keys.map(k=>data[k]))
}
function addProfile(s,p,meta,r){
  requireThat(meta.agent===r.id&&r.move===meta.id&&r.generation===meta.generation&&Array.isArray(r.groups)&&r.groups.length<=64,bad)
  requireThat(r.kind===meta.kind&&r.address===meta.address,bad)
  const kind=meta.mode==='same'?r.kind:meta.mode
  const chosen=kind==='contact'?r.address:null
  // La réservation de l'adresse référence le profil dès son insertion.
  // Dans la base de préparation, valider le profil sous son identité définitive.
  s.run('INSERT INTO agents(id,project,name,kind,address,lifetime) VALUES(?,?,?,?,?,?)',
    r.id,p,r.name,kind,chosen,r.lifetime)
  s.agent(p,{id:r.id,name:r.name,kind,address:chosen,mandate:r.mandate,lifetime:r.lifetime,
    pilot:r.pilot,favorite:r.favorite,options:meta.mode==='same'?options(r.options):{}})
  s.setPref('groups',r.groups.map(name=>line(name)))
}
async function addPiece(s,p,dir,r,statements){
  requireThat(uuid(r.id)&&basename(r.name)===line(r.name,512)&&!r.name.includes('\\')&&typeof r.mime==='string',bad)
  requireThat(Number.isSafeInteger(r.size)&&r.size>=0&&r.size<=storedLimit&&typeof r.data==='string'&&r.data.length===4*Math.ceil(r.size/3),bad)
  const data=Buffer.from(r.data,'base64')
  checkContent(r.name,r.size,data,r.mime)
  requireThat(data.length===r.size&&data.length<=storedLimit&&data.toString('base64')===r.data,bad)
  await writeFile(join(dir,r.id),data,{mode:0o600,flag:'wx',flush:true})
  insert(s,'files',{...r,project:p,digest:digest(data)},statements)
  if(r.source)insert(s,'file_sources',{project:p,file:r.id,source:line(r.source,300)},statements)
}
async function serviceSpace(dir,size){
  const disk=await statfs(dir)
  requireThat(disk.bavail*disk.bsize>=size,'Vérifiez l’espace libre sur le poste destinataire.')
}
export async function stageParcel(meta,file,dir){
  await rm(dir,{recursive:true,force:true})
  await mkdir(dir,{mode:0o700})
  const s=new Store(join(dir,'verified.db')),p=meta.destination
  const statements=new Map(),incoming=new IncomingDirect()
  let block=null
  try{
    s.db.exec('BEGIN IMMEDIATE')
    s.run('INSERT INTO projects(id,name,root,common,identity) VALUES(?,?,?,?,?)',p,'Réception','/','/',meta.id)
    // Les numéros de messages ne sont propres qu'au poste. Les compacter
    // avant tout décalage évite de les multiplier à chaque aller-retour.
    s.db.exec('CREATE TEMP TABLE correspondance(original INTEGER PRIMARY KEY,local INTEGER NOT NULL)')
    const remember=s.db.prepare('INSERT INTO correspondance VALUES (?,?)')
    const lookup=s.db.prepare('SELECT local FROM correspondance JOIN messages ON local=messages.id WHERE original=? AND thread=?')
    let profile=false,messages=0
    for await(const [kind,r] of readParcel(file,meta)){
      if(!profile){
        requireThat(kind==='profile',bad)
        addProfile(s,p,meta,r)
        profile=true
        continue
      }
      if(kind==='pieceBlock'){
        requireThat(uuid(r.id)&&(!block||block.id===r.id&&block.source===r.source),bad)
        const result=await incoming.receive(r.id,{...r,transfer:r.id,total:r.size},
          ()=>join(dir,r.id),90000,n=>serviceSpace(dir,n))
        if(result.path){
          insert(s,'files',{id:r.id,name:r.name,size:r.size,project:p,digest:result.digest,mime:'application/octet-stream'},statements)
          if(r.source)insert(s,'file_sources',{project:p,file:r.id,source:line(r.source,300)},statements)
          block=null
        }else block={id:r.id,source:r.source}
        continue
      }
      requireThat(!block,bad)
      if(kind==='piece'){
        await addPiece(s,p,dir,r,statements)
        continue
      }
      requireThat(Object.hasOwn(queries,kind),bad)
      if(kind==='threads'){
        requireThat(uuid(r.id)&&r.agent===meta.agent&&r.target===r.agent&&Number.isSafeInteger(r.version),bad)
        r.project=p
        line(r.title)
        const draft=parse(r.draft)
        requireThat(typeof draft.text==='string'&&Array.isArray(draft.files),bad)
        portable(kind,r)
      }else if(kind==='jobs'){
        requireThat(uuid(r.key)&&terminal.includes(r.phase),bad)
        if(r.result!==null){
          const ref=lookup.get(r.result,r.thread)
          requireThat(ref,bad)
          r.result=ref.local
        }
        r.project=p
        portable(kind,r)
      }else if(kind==='messages'){
        requireThat(Number.isSafeInteger(r.id)&&r.id>0&&Array.isArray(parse(r.files)),bad)
        parse(r.meta)
        remember.run(r.id,++messages)
        r.id=messages
      }else if(kind==='step_images'){
        requireThat(s.one('SELECT 1 FROM steps WHERE thread=? AND turn=? AND ref=?',r.thread,r.turn,r.ref)&&
          s.must('files',r.file).mime.startsWith('image/'),bad)
      }else if(kind==='outputs'){
        r.bytes=Buffer.from(r.bytes,'base64')
        const raw=inflateRawSync(r.bytes,{maxOutputLength:128*1024*1024})
        requireThat(digest(raw)===r.hash,bad)
        parse(raw)
      }
      insert(s,kind,r,statements)
    }
    requireThat(!block&&profile&&s.one('SELECT count(*) n FROM threads').n===meta.threads,bad)
    const refs=attachments(s,meta.agent)
    requireThat(refs.size===meta.files&&refs.size===s.one('SELECT count(*) n FROM files').n,bad)
    for(const id of refs)s.must('files',id)
    s.db.exec('COMMIT')
  }finally{
    if(s.db.isTransaction)s.db.exec('ROLLBACK')
    s.close()
    await incoming.close()
  }
}

function addGroup(s,p,path){
  let group=null
  for(const name of path){
    const found=s.one('SELECT id FROM groups_local WHERE project=? AND parent IS ? AND name=?',p,group,name)
    group=(found||s.group(p,{name,parent:group})).id
  }
  return group
}
function verifyIds(s,meta){
  const a=meta.agent,p=meta.destination
  requireThat(!s.one('SELECT 1 FROM received.threads t JOIN main.threads old USING(id) WHERE old.agent<>?',a),'Un fil existe déjà sous une autre identité.')
  requireThat(!s.one('SELECT 1 FROM received.jobs j JOIN main.jobs old USING(key) JOIN main.threads t ON t.id=old.thread WHERE t.agent<>?',a),'Un reçu est déjà attribué à un autre agent.')
  requireThat(!s.one('SELECT 1 FROM received.files f JOIN main.files old USING(id) WHERE old.project<>? OR old.size<>f.size',p),'Une pièce est déjà attribuée ailleurs.')
  requireThat(!s.one('SELECT 1 FROM received.origins o JOIN main.origins old USING(source,remote) JOIN main.threads t ON t.id=old.thread WHERE t.project=? AND t.agent<>?',p,a),
    'Une conversation de cette source existe déjà sur ce poste.')
}
function attached(s,dir,operation){
  s.run('ATTACH DATABASE ? AS received',join(dir,'verified.db'))
  try{return operation()}
  finally{s.db.exec('DETACH DATABASE received')}
}

export async function verifyParcel(service,meta,dir,install=false){
  const {store:s,workspace}=service
  const files=attached(s,dir,()=>{
    verifyIds(s,meta)
    return s.all('SELECT id,size,digest FROM received.files')
  })
  requireThat(files.length===meta.files,bad)
  if(install)await mkdir(workspace.dir,{recursive:true,mode:0o700})
  for(const file of files){
    const path=join(dir,file.id),dest=join(workspace.dir,file.id)
    if(file.size>storedLimit){
      requireThat(typeof file.digest==='string'&&/^[a-f0-9]{64}$/.test(file.digest),bad)
      const verify=async target=>{
        for await(const _ of readBlocks(target,file.size,file.digest)){ /* vérifier tous les blocs */ }
      }
      await verify(path)
      if(install)await link(path,dest).catch(e=>{if(e.code!=='EEXIST')throw e})
      try{await verify(dest)}catch(error){
        if(install||error.code!=='ENOENT')throw error
      }
      continue
    }
    const data=await bounded(path,storedLimit)
    requireThat(data.length===file.size&&digest(data)===file.digest,bad)
    if(install)await link(path,dest).catch(e=>{if(e.code!=='EEXIST')throw e})
    const previous=await bounded(dest,storedLimit).catch(e=>{if(e.code!=='ENOENT')throw e})
    if(previous)requireThat(data.equals(previous),'Une autre pièce porte déjà cet identifiant. Aucune copie écrasée.')
  }
}

export function importParcel(s,meta,dir,commit){
  const id=meta.agent,p=meta.destination
  return attached(s,dir,()=>s.transaction(()=>{
    verifyIds(s,meta)
    const a=s.one('SELECT * FROM received.agents WHERE id=?',id)
    requireThat(a&&a.project===p,bad)
    const groupPath=s.one("SELECT settings FROM received.prefs WHERE key='groups'").settings
    const group=addGroup(s,p,groupPath)
    const prior=s.one('SELECT * FROM agents WHERE id=?',id)
    const offset=s.one('SELECT coalesce(max(id),0) n FROM messages').n
    if(prior){
      // Retour d'un profil. Les identifiants de fil ne changent pas. Les anciens
      // reçus restent liés à leur boîte et les messages sont remis une seule fois.
      requireThat(prior.project===p&&!s.one('SELECT 1 FROM threads WHERE agent=? AND id NOT IN (SELECT id FROM received.threads)',id),bad)
      keepRetired(dir,id)
      requireThat(s.run("UPDATE custody SET state='active' WHERE agent=? AND state='retired'",id).changes===1,bad)
      for(const table of ['jobs','messages','origins','turns','step_images','steps'])
        s.run('DELETE FROM '+table+' WHERE thread IN '+selected,id)
    }
    s.run(`INSERT INTO agents(id,project,name,kind,address,groupId,pilot,favorite,mandate,options,lifetime)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,
      address=excluded.address,groupId=excluded.groupId,pilot=excluded.pilot,favorite=excluded.favorite,
      mandate=excluded.mandate,options=excluded.options,lifetime=excluded.lifetime`,
      id,p,a.name,a.kind,a.address,group,Number(a.pilot),Number(a.favorite),a.mandate,json(a.options),a.lifetime)
    // M10 : rattacher aussi le chemin de dossier en libellé global sur le poste d'arrivée s'il utilise les libellés.
    if(Array.isArray(groupPath)&&groupPath.length&&s.one('SELECT 1 FROM labels LIMIT 1')){
      const lbl=s.ensureLabelPath(groupPath)
      const maxOrd=s.one('SELECT COALESCE(MAX(sort_order),0) AS m FROM agent_labels WHERE label=?',lbl.id).m
      s.run('INSERT OR IGNORE INTO agent_labels(agent,label,source,sort_order) VALUES(?,?,?,?)',id,lbl.id,'manual',maxOrd+10)
    }
    const fields=columns.threads.split(',').filter(x=>x!=='id')
    s.run('INSERT INTO threads('+columns.threads+') SELECT '+columns.threads+' FROM received.threads WHERE true ON CONFLICT(id) DO UPDATE SET '+
      fields.map(f=>f+'=excluded.'+f).join(','))
    for(const [table,source] of Object.entries(columns)){
      if(table==='threads')continue
      const expr=source.split(',').map(col=>{
        if(table==='messages'&&col==='id'||table==='jobs'&&col==='result')return col+'+'+offset
        return col
      })
      const skip=['files','file_sources','outputs'].includes(table)?' OR IGNORE':''
      s.run('INSERT'+skip+' INTO '+table+'('+source+') SELECT '+expr.join(',')+' FROM received.'+table)
    }
    return commit()
  }))
}
