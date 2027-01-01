import {initializeGit,repository,selectFolder} from './project-source.mjs'
import {PieceReceipts} from './piece-receipts.mjs'
import {directSize,copyDirect,readBlocks} from './direct-piece.mjs'
import { FileWrites,readCode } from './code-file.mjs'
import { constants } from 'node:fs'
import { realpath, readdir, stat, lstat, open, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep, isAbsolute, extname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
const execFileAsync=promisify(execFile)
import { homedir, tmpdir } from 'node:os'
import { requireThat, uuid, line } from './store.mjs'
import { run, environment, program } from './system.mjs'
import { PieceUploads,checkFilename,checkContent,isImage } from './piece-uploads.mjs'
import { documentLimit,linkType } from '../renderer/link-choice.mjs'
import { isVisual,isOffice,safeRelative,isReportText,isMarkdown,reportTarget,markdownLinks } from '../renderer/code-text.mjs'
import {officePreview} from './office-preview.mjs'
import { storedLimit,imageLimit,downloadSize,checkFileCount,pieceLimit,fileCount } from '../renderer/piece-limits.mjs'
import { digest,unpack } from './history.mjs'
import { PieceDelivery } from './piece-delivery.mjs'
export {storedLimit}

const pty=()=>createRequire(import.meta.url)('node-pty')
const imageTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'}
const assetImageTypes={...imageTypes,'.avif':'image/avif','.svg':'image/svg+xml'}
const outside=path=>path==='..'||path.startsWith('..'+sep)||isAbsolute(path)
const fileLimit=12*1024*1024
function validAssetImage(ext,bytes){
  if(imageTypes[ext])return isImage(bytes)
  if(ext==='.avif')return bytes.length>12&&bytes.toString('latin1',4,8)==='ftyp'&&/^(?:avif|avis|mif1|msf1)/.test(bytes.toString('latin1',8,12))
  if(ext==='.svg'){
    const text=asText(bytes)
    return text!==null&&/<svg[\s>]/i.test(text)&&!/<script\b|<foreignObject\b|javascript:/i.test(text)
  }
  return false
}
// Le choix du propriétaire du poste ne donne ni accès aux dossiers
// cachés et fichiers de connexion, ni droit d'écriture ou de parcours.
function readableLink(path){
  return isAbsolute(path)&&safeRelative(path.slice(1))&&
    !/^\/(?:dev|proc|sys|run|etc|private\/etc|private\/var\/db|var\/run)(?:\/|$)/i.test(path)&&
    !/(?:^|\/)(?:Library\/(?:Keychains|Application Support)|credentials?|passwords?|secrets?|tokens?|id_rsa|id_ed25519)(?:[./_-]|$)/i.test(path)
}
async function previewBytes(name,bytes){
  if(isOffice(name))return officePreview(name,bytes,bounded)
  return describe(name,bytes)
}
const decoder=new TextDecoder('utf-8',{fatal:true})
function asText(data){
  if(data.includes(0))return null
  try{return decoder.decode(data)}catch{return null}
}
export async function bounded(path,limit=fileLimit,slice) {
  const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=await fd.stat()
    requireThat(info.isFile()&&info.size<=limit,'Choisissez un fichier ordinaire de '+Math.ceil(limit/1024/1024)+' Mio au maximum.')
    if(slice)requireThat(slice.total===info.size&&Number.isSafeInteger(slice.at)&&slice.at>=0&&slice.at<=info.size,
      'Cette pièce est incomplète ou la position demandée est invalide.')
    const data=Buffer.alloc(slice?Math.min(downloadSize,info.size-slice.at):info.size)
    let pos=0
    while(pos<data.length){
      const {bytesRead}=await fd.read(data,pos,data.length-pos,pos+(slice?.at||0))
      if(!bytesRead)break
      pos+=bytesRead
    }
    requireThat(pos===data.length,'Fichier modifié pendant la lecture.')
    return data
  }finally{await fd.close()}
}
function describe(name,data){
  if(/\.pdf$/i.test(name)&&data.subarray(0,5).toString()==='%PDF-')return {name,mime:'application/pdf',pdf:data.toString('base64')}
  const image=imageTypes[extname(name).toLowerCase()]
  if(image)return {name,mime:image,src:'data:'+image+';base64,'+data.toString('base64')}
  const text=asText(data)
  if(text!==null)return {name,mime:'text/plain',text}
  return {name,mime:'application/octet-stream',size:data.length}
}
export async function exportPiece(dir,id,size,destination,expected){
  requireThat(uuid(id),'Pièce non reconnue.')
  try{
    if(size>storedLimit){
      requireThat(typeof expected==='string'&&/^[a-f0-9]{64}$/.test(expected),'Original non vérifié.')
      await copyDirect(join(dir,id),destination,size,expected,{external:true})
      return
    }
    const data=await bounded(join(dir,id),storedLimit)
    if(data.length!==size||expected&&digest(data)!==expected)
      throw Object.assign(Error('La pièce est incomplète ou modifiée. Vérifiez l’original avant de l’enregistrer.'),{code:'piece_changed'})
    await writeFile(destination,data,{flag:'wx',mode:0o600,flush:true})
  }catch(error){
    if(error.code==='piece_changed')throw error
    if(error.code==='EEXIST')throw Error('Ce fichier existe déjà. Choisissez un autre nom pour la copie.')
    throw Error('Copie impossible. Vérifiez le dossier de destination et l’espace disponible.')
  }
}
export function git(cwd,args) {
  return run('/usr/bin/git',['--no-pager','-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null','-c','color.ui=false',
    '-c','core.quotePath=false',...args],{cwd,env:{...environment(),GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1'}})
}
export class Workspace {
  constructor(store,dir,cacheRoot=null){
    this.store=store;this.dir=dir;this.terminals=new Map()
    this.thumbDir=cacheRoot?join(cacheRoot,'thumbs'):join(dirname(dir),'thumbs')
    this.delivery=new PieceDelivery(join(dirname(dir),'remises'),this.uploads)
  }
  async project(folder,{importName,fromBureau=false}={}){
    let root,present=true
    try{
      root=await realpath(folder)
      requireThat((await stat(root)).isDirectory(),'Choisissez un dossier.')
    }catch(error){
      if(!importName||!['ENOENT','EACCES','EPERM'].includes(error.code))throw error
      root=folder
      present=false
    }
    if(importName){
      const installed=this.store.one('SELECT * FROM projects WHERE root=?',root)
      if(installed)return installed
    }
    let common=root
    if(present)try {
      const path=(await git(root,['rev-parse','--path-format=absolute','--git-common-dir'])).trim()
      common=await realpath(path)
    }catch{ /* Un projet local peut ne pas être un dépôt. */ }
    if(!importName&&!fromBureau)return this.store.project(root,common)
    return this.store.transaction(()=>{
      const previous=this.store.one('SELECT * FROM projects WHERE root=?',root)
      if(previous)return fromBureau?this.store.project(root,common):previous
      const p=this.store.project(root,common,importName)
      // Un dossier découvert reçoit les droits donnés à ce poste. Sans cet accord, il reste en lecture seule.
      const settings={bridget:true,kairn:false,iris:false}
      return this.store.editProject(p.id,{collapsed:!fromBureau,settings:this.store.pref('launch',null)?settings:{...settings,readOnly:true}})
    })
  }
  async head(p){
    try{
      const head=(await git(p.root,['rev-parse','--verify','HEAD'])).trim()
      requireThat(/^[a-f0-9]{40}$/.test(head),'Le commit de départ n’est pas reconnu.')
      return head
    }catch(error) {
      if(p.common===p.root||/revision|revisio|valide|needed|introuvable|unique|HEAD/i.test(error.message))return null
      throw error
    }
  }
  async diff(p){
    const status=await git(p.root,['status','--short','--branch','--untracked-files=normal'])
    const opts=['diff','--no-ext-diff','--no-textconv','--no-color']
    const visible=['--','.',':(exclude,glob)**/.*',':(exclude,glob)**/.*/**']
    const working=await git(p.root,[...opts,...visible])
    const staged=await git(p.root,[...opts,'--cached',...visible])
    return {project:p.name,status,text:[staged&&'Index\n'+staged,working&&'Dossier de travail\n'+working].filter(Boolean).join('\n\n')}
  }
  async inside(p,path=''){
    requireThat(typeof path==='string'&&!isAbsolute(path)&&!path.split(sep).includes('.git'),'Chemin non autorisé.')
    const full=resolve(p.root,path)
    requireThat(!outside(relative(p.root,full))&&await realpath(full)===full,'Ce chemin sort du projet ou traverse un lien.')
    return full
  }
  async list(p,sub=''){
    const dir=await this.inside(p,sub)
    const rows=await readdir(dir,{withFileTypes:true})
    return rows.filter(x=>!x.name.startsWith('.')&&(x.isDirectory()||x.isFile()))
      .map(x=>({path:join(sub,x.name),name:x.name,directory:x.isDirectory()}))
      .sort((a,b)=>Number(b.directory)-Number(a.directory)||a.name.localeCompare(b.name,'fr',{numeric:true}))
  }
  fileWrites=new FileWrites()
  async readCode(p,path,variant){return readCode(this.store,p,path,variant)}
  async writeCode(p,q,permitted){return this.fileWrites.write(this.store,p,q,permitted)}
  citedReport(thread,path){
    const forms=[path,encodeURI(path)].flatMap(value=>[value,'file://'+value])
    const cited=text=>typeof text==='string'&&forms.some(value=>
      text.includes('`'+value+'`')||text.includes(']('+value+')')||text.includes('](<'+value+'>)'))
    const db=this.store.db
    for(const {body} of db.prepare("SELECT body FROM messages WHERE thread=? AND role='assistant' ORDER BY time DESC").iterate(thread)){
      if(cited(body))return true
    }
    for(const {text} of db.prepare(`SELECT json_extract(e.value,'$.text') AS text FROM jobs j,json_each(j.events) e
        WHERE j.thread=? AND json_extract(e.value,'$.type')='note'`).iterate(thread)){
      if(cited(text))return true
    }
    // Les premières notes d'un long échange ont quitté la fenêtre des événements.
    for(const {bytes} of db.prepare(`SELECT o.bytes FROM steps s JOIN outputs o ON o.hash=s.detail
        WHERE s.thread=? AND s.kind='note'`).iterate(thread)){
      try{if(cited(unpack(bytes,1024*1024).text))return true}catch{ /* note illisible */ }
    }
    return false
  }
  async publishedReports(){
    const rules=await bounded(join(dirname(this.dir),'published-reports.json'),65536)
      .then(data=>JSON.parse(data.toString('utf8'))).catch(()=>null)
    const directory=value=>typeof value==='string'&&isAbsolute(value)&&value!==sep&&resolve(value)===value
    const reports=new Map(Object.entries(rules||{}).filter(([,rule])=>directory(rule?.root)&&directory(rule?.alias)))
    return {reports,linkedFiles:rules?.linkedFiles===true}
  }
  async report(p,path,thread,notPublished,parent){
    // Publication locale en lecture seule. La racine réelle est fixée sur
    // le poste et indépendante de l'alias cité et des réglages du fil.
    const unavailable=notPublished||'Ce document est hors du projet. Rouvrez le lien depuis le fil qui le cite.'
    requireThat(uuid(thread)&&this.store.one('SELECT 1 FROM threads WHERE id=? AND project=?',thread,p.id),unavailable)
    const {reports,linkedFiles}=await this.publishedReports()
    const rule=reports.get(p.id)
    const base=rule&&[rule.alias,rule.root].find(root=>path.startsWith(root+sep))
    requireThat(linkedFiles?readableLink(path):base&&safeRelative(path.slice(base.length+1)),unavailable)
    // Un nom deviné, un extrait de commande ou le texte de la demande ne
    // suffisent pas. Retrouver la citation exacte dans une réponse du fil.
    if(parent!==undefined){
      requireThat(typeof parent==='string'&&parent.length<=4096&&isMarkdown(parent),unavailable)
      const {text}=await this.report(p,parent,thread)
      const links=text.matchAll(markdownLinks())
      requireThat(links.some(([,,angled,plain])=>reportTarget(parent,angled||plain)===path),
        'Ce lien ne figure plus dans le bilan. Rouvrez le bilan depuis le message.')
    }else requireThat(this.citedReport(thread,path),unavailable)
    const missing='Le poste du fil ne trouve plus ce fichier. Vérifiez que le volume est connecté et que le fichier existe encore.'
    const full=linkedFiles?await realpath(path).catch(()=>null):join(rule.root,path.slice(base.length+1))
    requireThat(full&&(!linkedFiles||readableLink(full)&&(isVisual(full)||isReportText(full))),missing)
    requireThat(await realpath(linkedFiles?path:full).catch(()=>null)===full,missing)
    const bytes=await bounded(full,documentLimit(linkType(path)))
    requireThat(await realpath(linkedFiles?path:full).catch(()=>null)===full,missing)
    const data=await previewBytes(basename(path),bytes)
    requireThat(data.src?isImage(bytes):data.pdf||data.text!==undefined&&(linkType(path)==='html'||isReportText(path)),'Le format du document ne correspond pas au lien.')
    return {path,...data}
  }
  async preview(p,path,thread,parent){
    // Priorité à la copie publiée, même si le document a changé depuis.
    if(typeof path==='string'&&isAbsolute(path)){
      requireThat(path.length<=4096&&(isVisual(path)||isReportText(path)),'Visuel non reconnu.')
      if(parent!==undefined||isReportText(path))return this.report(p,path,thread,undefined,parent)
      const source='citation:'+createHash('sha256').update(path).digest('hex')
      const row=this.store.one('SELECT file FROM file_sources WHERE project=? AND source=?',p.id,source)
      if(!row)return this.report(p,path,thread)
      requireThat(this.file(p,row.file).size<=documentLimit(linkType(path)),'Cette copie est trop volumineuse pour le navigateur.')
      return {path,...await this.piece(p,row.file)}
    }
    let full
    try{full=await this.inside(p,path)}
    catch(error){
      // La racine d’un autre projet peut recouvrir l’alias publié. Seul
      // le fil d’origine permet alors de lire le rapport cité, sans suivre
      // le lien du projet parent ni ouvrir son dossier en écriture.
      const missing='Fichier introuvable dans le projet. Vérifiez le lien auprès de l’expéditeur.'
      if(uuid(thread)&&safeRelative(path)&&isVisual(path)){
        const origin=this.store.one('SELECT project AS id FROM threads WHERE id=?',thread)
        if(origin){
          const report=await this.report(origin,join(p.root,path),thread,
            error.code==='ENOENT'?missing:'Ce rapport n’est pas publié pour ce fil. Demandez à l’expéditeur de le joindre.')
          return {...report,path}
        }
      }
      if(error.code==='ENOENT')throw Error(missing)
      throw error
    }
    const name=basename(full)
    return {path,...await previewBytes(name,await bounded(full,documentLimit(linkType(path))))}
  }
  async resolveHtmlScope(p,path,thread,parent){
    const unavailable='Ce document n’est pas accessible depuis ce fil.'
    requireThat(typeof path==='string'&&path.length>0&&path.length<=4096&&/\.html?$/i.test(path),unavailable)
    const {reports,linkedFiles}=await this.publishedReports()
    if(isAbsolute(path)){
      requireThat(uuid(thread)&&this.store.one('SELECT 1 FROM threads WHERE id=? AND project=?',thread,p.id),unavailable)
      const rule=reports.get(p.id)
      const base=rule&&[rule.alias,rule.root].find(root=>path.startsWith(root+sep))
      requireThat(linkedFiles?readableLink(path):base&&safeRelative(path.slice(base.length+1)),unavailable)
      if(parent!==undefined){
        requireThat(typeof parent==='string'&&parent.length<=4096&&isMarkdown(parent),unavailable)
        const {text}=await this.report(p,parent,thread)
        const links=text.matchAll(markdownLinks())
        requireThat(links.some(([,,angled,plain])=>reportTarget(parent,angled||plain)===path),unavailable)
      }else requireThat(this.citedReport(thread,path),unavailable)
      const full=linkedFiles?await realpath(path).catch(()=>null):join(rule.root,path.slice(base.length+1))
      requireThat(full&&(!linkedFiles||readableLink(full)&&isVisual(full)),unavailable)
      requireThat(await realpath(linkedFiles?path:full).catch(()=>null)===full,unavailable)
      const root=rule?await realpath(rule.root).catch(()=>null):null
      return {full,root:linkedFiles?null:root,linkedFiles}
    }
    try{
      const full=await this.inside(p,path)
      const root=await realpath(p.root).catch(()=>p.root)
      return {full,root,linkedFiles}
    }catch(error){
      if(uuid(thread)&&safeRelative(path)&&isVisual(path)){
        const origin=this.store.one('SELECT project AS id FROM threads WHERE id=?',thread)
        if(origin)return this.resolveHtmlScope(origin,join(p.root,path),thread,parent)
      }
      throw error
    }
  }
  async previewAsset(p,path,thread,parent,asset,{maxDim=0}={}){
    const {full,root,linkedFiles}=await this.resolveHtmlScope(p,path,thread,parent)
    requireThat(typeof asset==='string'&&asset.length>0&&asset.length<=4096,'Ressource non reconnue.')
    let ref=asset.trim().replace(/[#?].*$/,'')
    requireThat(ref.length>0,'Ressource non reconnue.')
    if(/^file:\/\//i.test(ref)){
      ref=ref.replace(/^file:\/\/localhost(?=\/)/i,'').replace(/^file:\/\//i,'')
      requireThat(ref.startsWith('/'),'Ressource non reconnue.')
    }else{
      requireThat(!/^[a-z][a-z0-9+.-]*:/i.test(ref)&&!ref.startsWith('//'),'Les ressources externes restent bloquées.')
    }
    try{ref=decodeURIComponent(ref)}catch{throw Error('Ressource non reconnue.')}
    requireThat(ref.length>0&&!/[\p{Cc}\p{Cf}\\]/u.test(ref),'Ressource non reconnue.')
    const ext=extname(ref).toLowerCase()
    const mime=assetImageTypes[ext]
    requireThat(!!mime,'Format d’image non pris en charge.')
    const candidate=isAbsolute(ref)?resolve(ref):resolve(dirname(full),ref)
    const target=await realpath(candidate).catch(()=>null)
    requireThat(target,'Image introuvable sur le poste du document.')
    const inScope=root&&(()=>{
      const rel=relative(root,target)
      return Boolean(rel&&!outside(rel)&&safeRelative(rel))
    })()
    requireThat(inScope||linkedFiles&&readableLink(target),'Cette image n’est pas accessible depuis le Bureau.')
    const bytes=await bounded(target,imageLimit)
    requireThat(await realpath(candidate).catch(()=>null)===target,'Fichier modifié pendant la lecture.')
    requireThat(validAssetImage(ext,bytes),'Le format de l’image ne correspond pas au lien.')
    const requestedDim=Number.isFinite(Number(maxDim))&&Number(maxDim)>0?Math.min(2400,Math.max(256,Math.round(Number(maxDim)))):0
    const canResize=['image/png','image/jpeg','image/webp'].includes(mime)
    if(canResize&&(bytes.length>fileLimit||requestedDim&&bytes.length>300*1024)){
      const dim=bytes.length>fileLimit?Math.min(requestedDim||2400,2400):requestedDim
      const resized=await this.buildThumbnail(target,digest(bytes),dim,82)
      if(resized&&resized.length<bytes.length&&resized.length<=fileLimit){
        return {mime:'image/jpeg',data:resized.toString('base64'),resized:true}
      }
    }
    requireThat(bytes.length<=fileLimit,'Cette image dépasse 12 Mio.')
    return {mime,data:bytes.toString('base64')}
  }
  async checkSelection(paths){
    let total=0
    for(const path of paths){
      const info=await lstat(path)
      requireThat(info.isFile(),'Choisissez un fichier ordinaire.')
      directSize(basename(path),info.size)
      total+=info.size
    }
    if(total)await this.delivery.checkRoom(total,this.dir)
  }
  async attach(p,path,fromProject=false){
    const file=fromProject?await this.inside(p,path):path
    const info=await lstat(file)
    requireThat(info.isFile(),'Choisissez un fichier ordinaire.')
    const name=basename(file),size=info.size
    directSize(name,size)
    if(size>storedLimit){
      await this.delivery.checkRoom(size,this.dir)
      const id=randomUUID(),mime='application/octet-stream'
      const copy=await copyDirect(file,join(this.dir,id),size)
      try{
        this.store.run('INSERT INTO files(id,project,name,mime,size,digest) VALUES(?,?,?,?,?,?)',id,p.id,name,mime,size,copy.digest)
        return {id,name,mime,size}
      }catch(error){
        await rm(copy.path,{force:true})
        throw error
      }
    }
    const bytes=await bounded(file,pieceLimit(name))
    return this.saveBytes(p,basename(file),bytes)
  }
  uploads=new PieceUploads()
  uploadReceipts=new PieceReceipts(this.uploads.ttl)
  uploadPart(p,q,device){
    if(q.selectionBytes!==undefined){
      const size=q.selectionBytes
      requireThat(device&&p.id&&Number.isSafeInteger(size)&&size>0&&size<=fileCount*storedLimit&&
        !('data' in q||'transfer' in q||'pieceStatus' in q),'Volume de pièces invalide.')
      return this.delivery.checkRoom(size,this.dir).then(()=>({selectionBytes:size}))
    }
    return this.uploadReceipts.handle(device,p.id,q,()=>
      this.uploads.receive(device,p.id,q,(name,bytes)=>this.saveBytes(p,name,bytes)))
  }
  #savingImages=new Map()
  async saveBytes(p,name,bytes,source){
    checkFilename(name)
    requireThat(Buffer.isBuffer(bytes),'Contenu de la pièce invalide.')
    checkContent(name,bytes.length,bytes)
    const size=bytes.length
    const mime=imageTypes[extname(name).toLowerCase()]||(asText(bytes)===null?'application/octet-stream':'text/plain')
    const fingerprint=digest(bytes)
    if(!mime.startsWith('image/'))return this.#saveFile(p,name,bytes,source,mime,fingerprint)
    // Deux imports concurrents ne doivent ni effacer un nom de pièce jointe,
    // ni conserver deux originaux pour la même image vue dans le projet.
    const key=p.id+':'+fingerprint
    const previous=this.#savingImages.get(key)
    const save=async()=>{
      const bySource=source&&this.store.one(`SELECT f.id,f.name,f.mime,f.size FROM files f JOIN file_sources x ON x.file=f.id
        WHERE x.project=? AND x.source=? AND f.project=x.project AND f.digest=? AND f.mime=? AND f.size=?`,p.id,source,fingerprint,mime,size)
      const found=bySource||this.store.one(`SELECT id,name,mime,size FROM files
        WHERE project=? AND digest=? AND size=? AND mime=? AND (name=? OR ?) ORDER BY rowid DESC LIMIT 1`,
        p.id,fingerprint,size,mime,name,Number(source==='image:'+fingerprint))
      if(!found)return this.#saveFile(p,name,bytes,source,mime,fingerprint)
      try{await this.verifiedBytes(found.id)}
      catch(error){
        // Une nouvelle sélection explicite reste possible, sans remplacer la pièce altérée.
        if(source)throw error
        return this.#saveFile(p,name,bytes,source,mime,fingerprint)
      }
      if(source){
        this.store.run('INSERT OR IGNORE INTO file_sources(project,source,file) VALUES(?,?,?)',p.id,source,found.id)
        requireThat(this.store.one('SELECT file FROM file_sources WHERE project=? AND source=?',p.id,source)?.file===found.id,
          'Cette référence désigne déjà une autre pièce.')
      }
      return {...found}
    }
    const pending=previous?previous.then(save,save):save()
    this.#savingImages.set(key,pending)
    try{return await pending}
    finally{if(this.#savingImages.get(key)===pending)this.#savingImages.delete(key)}
  }
  async #saveFile(p,name,bytes,source,mime,fingerprint){
    const id=randomUUID(),size=bytes.length
    await mkdir(this.dir,{recursive:true,mode:0o700})
    await writeFile(join(this.dir,id),bytes,{flag:'wx',mode:0o600,flush:true})
    try{
      this.store.transaction(()=>{
        this.store.run('INSERT INTO files(id,project,name,mime,size,digest) VALUES(?,?,?,?,?,?)',id,p.id,name,mime,size,fingerprint)
        if(source)this.store.run('INSERT INTO file_sources(project,source,file) VALUES(?,?,?)',p.id,source,id)
      })
      return {id,name,mime,size}
    }catch(error){
      await rm(join(this.dir,id),{force:true})
      throw error
    }
  }
  file(p,id){
    requireThat(uuid(id),'Pièce non reconnue.')
    const f=this.store.must('files',id)
    requireThat(f.project===p.id,'Cette pièce appartient à un autre projet.')
    return {id:f.id,project:f.project,name:f.name,mime:f.mime,size:f.size}
  }
  directSource(id){
    requireThat(uuid(id),'Pièce non reconnue.')
    const {size,name,digest}=this.store.must('files',id)
    directSize(name,size)
    requireThat(size>storedLimit&&typeof digest==='string'&&/^[a-f0-9]{64}$/.test(digest),'Original non vérifié.')
    return {source:join(this.dir,id),size,digest}
  }
  async verifySource(id){
    if(this.store.must('files',id).size<=storedLimit){await this.verifiedBytes(id);return}
    const {source,size,digest}=this.directSource(id)
    for await(const _ of readBlocks(source,size,digest)){ /* vérifier tous les blocs */ }
  }
  async verifiedBytes(id,limit=storedLimit){
    const file=this.store.must('files',id)
    const bytes=await bounded(join(this.dir,id),Math.min(limit,pieceLimit(file.name,file.mime)))
    requireThat(bytes.length===file.size,'Cette pièce est incomplète. Joignez de nouveau la pièce.')
    const current=this.store.must('files',id)
    requireThat(current.project===file.project&&current.digest===file.digest,'L’accès à cette pièce a changé.')
    // Une ancienne installation ne conservait que la taille. La taille
    // seule ne permet pas de présenter une image comme l'original vérifié.
    requireThat(!file.mime.startsWith('image/')||file.digest!=null,'Image sans empreinte. Joignez de nouveau l’original.')
    requireThat(file.digest==null||digest(bytes)===file.digest,
      'La pièce a été modifiée depuis son ajout. Vérifiez le fichier et joignez-le de nouveau.')
    return bytes
  }
  async piece(p,id,infoOnly=false) {
    const file=this.file(p,id)
    if(infoOnly){
      const hash=file.size>storedLimit?this.directSource(id).digest:this.store.must('files',id).digest
      requireThat(!file.mime.startsWith('image/')||hash,'Image sans empreinte. Joignez de nouveau l’original.')
      return {name:file.name,size:file.size,mime:file.mime,...(hash?{digest:hash}:{})}
    }
    if(file.size>fileLimit){
      if(file.mime!=='text/plain')return {name:file.name,size:file.size,mime:file.mime,large:true}
      const bytes=await this.verifiedBytes(id)
      requireThat(bytes.length===file.size,'Cette pièce est incomplète.')
      const text=asText(bytes)?.slice(0,128*1024)
      return {name:file.name,size:file.size,mime:file.mime,text,large:true}
    }
    return describe(file.name,await this.verifiedBytes(id,fileLimit))
  }
  // Contenu d'origine, pour l'enregistrer depuis un navigateur.
  async pieceData(p,id,offset){
    const file=this.file(p,id)
    requireThat(file.size<=storedLimit,'Pour enregistrer cette pièce de plus de 50 Mio, ouvrez le Bureau sur le poste du fil. La copie y est conservée.')
    if(offset!==undefined){
      const bytes=await bounded(join(this.dir,id),storedLimit,{at:offset,total:file.size})
      this.file(p,id)
      const {digest:fileDigest}=this.store.must('files',id)
      requireThat(!file.mime.startsWith('image/')||fileDigest,'Image sans empreinte. Joignez de nouveau l’original.')
      return {offset,size:file.size,name:file.name,mime:file.mime,digest:fileDigest,data:bytes.toString('base64')}
    }
    const bytes=await this.verifiedBytes(id)
    requireThat(bytes.length===file.size,'Cette pièce est incomplète.')
    return {name:file.name,mime:file.mime,data:bytes.toString('base64')}
  }
  async buildThumbnail(sourcePath,fileDigest,dim,quality=75){
    const q=Math.min(95,Math.max(40,Math.round(Number(quality)||75)))
    const suffix=q===75?'':`-q${q}`
    const target=join(this.thumbDir,`${fileDigest}-${dim}${suffix}.jpg`)
    const cached=await readFile(target).catch(()=>null)
    if(cached&&cached.length)return cached
    await mkdir(this.thumbDir,{recursive:true,mode:0o700})
    const tmp=join(this.thumbDir,`.${fileDigest}-${dim}${suffix}-${randomUUID()}.jpg`)
    try{
      if(process.platform==='darwin'){
        await execFileAsync('/usr/bin/sips',['-Z',String(dim),'-s','format','jpeg','-s','formatOptions',String(q),sourcePath,'--out',tmp],{timeout:10000})
      }else{
        const py=`import sys
from PIL import Image, ImageOps
im = ImageOps.exif_transpose(Image.open(sys.argv[1]))
if im.mode not in ('RGB', 'L'):
    im = im.convert('RGB')
elif im.mode == 'L':
    im = im.convert('RGB')
im.thumbnail((int(sys.argv[3]), int(sys.argv[3])))
im.save(sys.argv[2], format='JPEG', quality=int(sys.argv[4]), optimize=True)`
        try{
          await execFileAsync('python3',['-c',py,sourcePath,tmp,String(dim),String(q)],{timeout:10000})
        }catch{
          await execFileAsync('ffmpeg',['-y','-loglevel','error','-i',sourcePath,'-vf',`scale='min(${dim},iw)':'min(${dim},ih)':force_original_aspect_ratio=decrease`,'-frames:v','1','-q:v','5',tmp],{timeout:10000})
        }
      }
      const data=await readFile(tmp)
      if(!data.length)return null
      await rename(tmp,target).catch(()=>rm(tmp,{force:true}))
      this.pruneThumbCache().catch(()=>{})
      return data
    }catch{
      await rm(tmp,{force:true}).catch(()=>{})
      return null
    }
  }
  async pruneThumbCache(){
    const entries=await readdir(this.thumbDir,{withFileTypes:true}).catch(()=>[])
    const files=entries.filter(e=>e.isFile()&&!e.name.startsWith('.')).map(e=>e.name)
    if(files.length<=250)return
    const withTime=await Promise.all(files.map(async name=>{
      const st=await stat(join(this.thumbDir,name)).catch(()=>null)
      return {name,mtime:st?.mtimeMs||0}
    }))
    withTime.sort((a,b)=>a.mtime-b.mtime)
    for(const old of withTime.slice(0,withTime.length-200)){
      await rm(join(this.thumbDir,old.name),{force:true}).catch(()=>{})
    }
  }
  async pieceBinary(p,id,{thumb=false,maxDim=384}={}){
    const file=this.file(p,id)
    requireThat(file.size<=storedLimit,'Pour enregistrer cette pièce de plus de 50 Mio, ouvrez le Bureau sur le poste du fil. La copie y est conservée.')
    const raw=await this.verifiedBytes(id)
    requireThat(raw.length===file.size,'Cette pièce est incomplète.')
    const saved=this.store.must('files',id)
    const fileDigest=saved.digest||digest(raw)
    const dim=Math.min(768,Math.max(64,Math.round(Number(maxDim)||384)))
    if(thumb&&['image/png','image/jpeg','image/webp'].includes(file.mime)&&raw.length>32*1024){
      const resized=await this.buildThumbnail(join(this.dir,id),fileDigest,dim)
      this.file(p,id)
      if(resized&&resized.length<35*1024&&resized.length<raw.length){
        return {name:file.name,mime:'image/jpeg',size:resized.length,digest:fileDigest,thumb:true,width:dim,bytes:resized}
      }
    }
    requireThat(!thumb||raw.length<=32*1024&&file.mime.startsWith('image/'),'Aperçu indisponible. Ouvrez la pièce pour la voir.')
    return {name:file.name,mime:file.mime,size:raw.length,digest:fileDigest,thumb:false,width:0,bytes:raw}
  }
  async pieceThumb(p,id,maxDim=384){
    const bin=await this.pieceBinary(p,id,{thumb:true,maxDim})
    return {name:bin.name,mime:bin.mime,size:bin.size,digest:bin.digest,thumb:bin.thumb,width:bin.width,data:bin.bytes.toString('base64')}
  }
  async createProject({parent,name,openExisting=false,initGit=false,clone,directory}){
    requireThat(typeof initGit==='boolean'&&!(initGit&&clone!==undefined),'Choisissez une seule source Git.')
    if(directory!==undefined){
      requireThat(!initGit&&clone===undefined&&!openExisting&&await this.browse(directory)===directory,
        'Ce dossier a changé. Sélectionnez-le à nouveau.')
      return {project:await this.project(directory)}
    }
    const origin=clone===undefined?'':repository(clone)
    requireThat(!(openExisting&&(initGit||origin)),'Ouvrez le dossier existant sans le modifier.')
    requireThat(typeof openExisting==='boolean','Confirmez l’ouverture du dossier existant.')
    const leaf=line(name)
    requireThat(!/[\\/]/u.test(leaf)&&!['.','..'].includes(leaf)&&Buffer.byteLength(leaf)<=255,
      'Indiquez un seul nom de dossier, sans chemin.')
    const base=await this.browse(parent)
    requireThat(base===parent,'Le dossier parent a changé. Choisissez-le à nouveau.')
    const path=join(base,leaf)
    if(!openExisting){
      try{
        await mkdir(path,{mode:0o700})
      }catch(error){
        if(error.code!=='EEXIST')throw Error('Création impossible dans ce dossier. Vérifiez les droits ou choisissez un autre emplacement.')
        const existing=await lstat(path)
        requireThat(existing.isDirectory(),'Un fichier ou un lien porte déjà ce nom. Choisissez un autre nom.')
        return {exists:true,path}
      }
    }
    const here=await lstat(path).catch(()=>null)
    requireThat(here?.isDirectory()&&await this.browse(path)===path,
      'Le dossier a changé ou a disparu. Vérifiez son emplacement.')
    if(origin||initGit)await initializeGit(path,origin)
    return {project:await this.project(path,{fromBureau:true})}
  }
  // Un navigateur ne peut pas ouvrir la fenêtre de choix du système : lui
  // présenter les dossiers du poste, sans en lire le contenu.
  async folders(path='',finder=false){
    const roots=[homedir(),...(process.platform==='darwin'?['/Volumes']:[])]
    let here=path?await this.browse(path):homedir()
    if(finder===true){
      const selection=await selectFolder(here)
      if(!selection)return {cancelled:true}
      here=await this.browse(selection)
    }
    const rows=await readdir(here,{withFileTypes:true}).catch(()=>{throw Error('Ce dossier ne peut pas être lu sur ce poste.')})
    const entries=rows.filter(x=>x.isDirectory()&&!x.name.startsWith('.')).map(x=>({name:x.name,path:join(here,x.name)}))
      .sort((a,b)=>a.name.localeCompare(b.name,'fr',{numeric:true})).slice(0,1000)
    const parent=dirname(here)
    return {projectSources:true,finder:process.platform==='darwin',path:here,parent:roots.some(r=>parent===r||!outside(relative(r,parent)))?parent:null,roots,entries}
  }
  async browse(path){
    requireThat(typeof path==='string'&&isAbsolute(path),'Choisissez un dossier de ce poste.')
    const full=await realpath(path).catch(()=>{throw Error('Ce dossier n’existe plus sur ce poste.')})
    requireThat((await lstat(full)).isDirectory()&&[homedir(),'/Volumes'].some(r=>full===r||!outside(relative(r,full))),'Ce dossier n’est pas accessible depuis Bridget Desktop.')
    return full
  }
  async content(p,files,local,{masked=false,room=64000}={}) {
    checkFileCount(files)
    const out=[]
    let textSize=0,images=0
    for(const entry of files) {
      const f=this.file(p,entry.id)
      const text=f.mime==='text/plain'
      if(!local&&(!text||f.size+Buffer.byteLength(f.name)+128>room)){
        requireThat(!masked,'« '+f.name+' » ne peut pas être masquée par Silenio. Joignez un extrait de texte à protéger. Rien n’a été envoyé.')
        out.push({name:f.name,source:f})
        continue
      }
      if(!text){
        requireThat(local&&f.mime.startsWith('image/'),'Le modèle local reçoit du texte ou des images. Vérifiez « '+f.name+' ».')
        requireThat(!masked,'Silenio ne masque pas les images. Retirez « '+f.name+' » pour conserver la protection locale.')
        images+=f.size
        requireThat(images<=2*imageLimit,'Les images dépassent 64 Mio pour le modèle local. Répartissez-les entre plusieurs messages.')
        continue
      }
      textSize+=f.size
      requireThat(textSize<=fileLimit,'Les pièces de texte dépassent 12 Mio pour le modèle local.')
      const bytes=await this.verifiedBytes(f.id,fileLimit)
      const value=asText(bytes)
      requireThat(bytes.length===f.size&&value!==null,'La copie de « '+f.name+' » est incomplète. Joignez de nouveau la pièce.')
      out.push({name:f.name,text:value})
      room-=f.size+Buffer.byteLength(f.name)+128
    }
    return out
  }
  async deliverParts(parts,host,permitted) {
    // Le premier contrôle du poste doit aussi couvrir la dernière pièce du lot.
    const largest=parts.reduce((max,item)=>Math.max(max,item.source?.size??0),0)
    // Une seule copie privée par image et par remise. Aucun chemin réutilisé
    // pour une autre conversation, destination ou autorisation.
    const images=new Map(),keys=new Map()
    let remaining=0
    for(const {source:f} of parts){
      if(!f)continue
      if(f.mime.startsWith('image/')){
        const key=this.#imageKey(f)
        keys.set(f.id,key)
        if(images.has(key))continue
        images.set(key,null)
      }
      remaining+=f.size
    }
    for(const piece of parts){
      if(!piece.source)continue
      const f=piece.source
      try{
        const bytes=f.size<=storedLimit?await this.verifiedBytes(f.id):null
        const key=keys.get(f.id)
        requireThat(!key||this.#imageKey(f)===key&&permitted(),'La destination ou la protection de la conversation a changé.')
        let copy=images.get(key)
        if(!copy){
          copy=bytes?await this.delivery.deliver(host,f.name,bytes,permitted,largest,remaining):
            await this.delivery.deliverFile(host,f.name,this.directSource(f.id),permitted,largest,remaining)
          remaining-=f.size
          if(key)images.set(key,copy)
        }
        piece.reference={nom:f.name,chemin:copy.path,octets:f.size,...(key?{sha256:copy.digest}:{})}
      }catch(error){
        const reason=error.syscall?'Vérifiez la copie et l’espace libre sur le poste.':error.message
        if(error.code==='piece_peer_unpaired'){
          const where=/^[a-zA-Z0-9._-]{1,80}$/.test(host)?'« '+host+' »':'le poste de cet agent'
          throw Object.assign(Error('Aucun message envoyé. Le transfert de fichiers vers '+where+' n’est pas autorisé. Pour envoyer le texte seul, retirez les pièces du brouillon.'),{code:error.code})
        }
        throw Object.assign(Error('« '+f.name+' » reste dans le fil. '+reason+' Aucun message envoyé.'),{code:'piece_delivery_failed'})
      }
    }
  }
  #imageKey(f){
    const {project,digest:hash,mime,size,name}=this.store.must('files',f.id)
    requireThat(hash&&name===f.name&&mime===f.mime&&size===f.size&&(!f.project||project===f.project),
      'Original de l’image non vérifié. Joignez de nouveau la pièce.')
    return JSON.stringify([project,mime,hash])
  }
  async imageData(files) {
    return Promise.all(files.filter(f=>f.mime.startsWith('image/')).map(async f=>{
      requireThat(uuid(f.id),'Pièce invalide.')
      return (await this.verifiedBytes(f.id)).toString('base64')
    }))
  }
  terminal(p,cols,rows,emit) {
    const previous=this.terminals.get(p.id)
    if(previous)return previous.id
    const id=randomUUID()
    const shell=pty().spawn('/bin/zsh',['-il'],{cwd:p.root,cols,rows,name:'xterm-256color',
      env:{...environment(),TERM:'xterm-256color',COLORTERM:'truecolor',SHELL:'/bin/zsh'}})
    const end=Promise.withResolvers()
    this.terminals.set(p.id,{id,shell,exited:end.promise})
    shell.onData(data=>emit({type:'terminal',project:p.id,id,data}))
    shell.onExit(({exitCode})=>{
      if(this.terminals.get(p.id)?.id===id)this.terminals.delete(p.id)
      end.resolve()
      emit({type:'terminal-exit',id,project:p.id,exitCode})
    })
    return id
  }
  input(p,id,{data,cols,rows,close}){
    const current=this.terminals.get(p.id)
    requireThat(current&&current.id===id,'Ce terminal est fermé.')
    if(close)this.finish(current)
    else if(typeof data==='string' && data.length<=64000)current.shell.write(data)
    else if(Number.isInteger(cols)&&Number.isInteger(rows)&&cols>=2&&cols<=800&&rows>=1&&rows<=500)current.shell.resize(cols,rows)
  }
  finish(terminal){
    if(!terminal.closing){
      terminal.shell.kill('SIGHUP')
      terminal.closing=true
    }
    return terminal.exited
  }
  async close(){
    // Le signal envoyé au shell précède la notification native de sortie.
    // Ne jamais retirer l'environnement d'exécution entre les deux.
    await Promise.all(Array.from(this.terminals.values(),term=>this.finish(term)))
  }
}

// Un refus de Bridget dit pourquoi et quoi faire : le rendre tel quel.
export function refusalText(output){
  const start=output.indexOf('{'),end=output.lastIndexOf('}')
  try{
    const result=JSON.parse(output.slice(start,end+1).replace(/\r?\n/g,''))
    return result.status==='refused'&&typeof result.message==='string'?result.message.slice(0,1000):''
  }catch{
    // Certaines commandes répondent par une phrase. Garder la dernière, hors invite.
    const lines=output.split(/\r?\n/).map(l=>l.replace(/\p{Cc}/gu,'').trim()).filter(Boolean)
    const last=lines.at(-1)||''
    return /^\p{Lu}.*\.$/u.test(last)&&!last.startsWith('Entrée pour confirmer')?last.slice(0,1000):''
  }
}
// Sur un serveur Linux, « script » fournit le pseudo-terminal sans module compilé.
function confirmationShell(args,options){
  let native
  try{native=pty()}catch(error){if(process.platform!=='linux')throw error}
  if(native)return native.spawn('/bin/zsh',args,options)
  const line=['/bin/zsh',...args].map(a=>"'"+String(a).replaceAll("'","'\\''")+"'").join(' ')
  const child=spawn('/usr/bin/script',['-qfec',line,'/dev/null'],{cwd:options.cwd,env:options.env,stdio:['pipe','pipe','pipe']})
  child.stdin.on('error',()=>{})
  return {write:data=>child.stdin.write(data),onData:fn=>{child.stdout.on('data',d=>fn(String(d)));child.stderr.on('data',d=>fn(String(d)))},
    onExit:fn=>{let over=false;const end=(exitCode,signal)=>{if(!over){over=true;fn({exitCode:exitCode??1,signal})}};child.on('close',end);child.on('error',()=>end(127,null))}}
}
// Un terminal séparé affiche la commande proposée. L'utilisateur la valide lui-même.
// Les paramètres ne sont jamais interpolés dans la ligne de commande du shell.
export async function humanTerminal(p,decision,emit) {
  const id=randomUUID()
  const file=join(tmpdir(),'bridget-decision-'+id+'.json')
  let args
  if(decision.kind==='access'){
    requireThat(['full','off'].includes(decision.choice),'Accès inconnu.')
    args=['desktop-access',decision.choice]
  }else if(decision.kind==='rights'){
    requireThat(uuid(decision.address)&&decision.root===p.root,'Identité ou dossier du bureau inconnu.')
    requireThat(['read','edit','revoke'].includes(decision.choice)&&!(decision.choice==='edit'&&p.settings.readOnly),'Ce niveau de délégation est interdit dans ce projet.')
    args=['delegate-grant',decision.address,'--cwd',p.root,'--posture',decision.choice==='edit'?'development':'discovery']
    args.push(decision.choice==='revoke'?'--revoke':'--operator')
  }else if(decision.kind==='maintainer'){
    requireThat(uuid(decision.from)&&uuid(decision.to)&&uuid(decision.command)&&Number.isSafeInteger(decision.revision)&&Number.isSafeInteger(decision.targetRevision),
      'Les références du transfert ne sont plus valides.')
    const command={version:1,action:'transfer_maintainer',request_id:decision.command,from_agent_id:decision.from,
      specialist_agent_id:decision.to,expected_revision:decision.revision,expected_target_revision:decision.targetRevision}
    await writeFile(file,JSON.stringify(command),{mode:0o600,flag:'wx'})
    args=['specialists','request','--file',file,'--json']
  }else if(decision.kind==='advisor'){
    requireThat(uuid(decision.address)&&['project','all','revoke'].includes(decision.choice),'Agent ou portée du rôle inconnu.')
    args=decision.choice==='revoke'?['advisor','revoke',decision.address]:['advisor','grant',decision.address,'--scope',decision.choice]
  }else if(decision.kind==='permission'){
    requireThat(decision.options.includes(decision.choice)&&['accept','decline'].includes(decision.choice),'Choix non proposé.')
    args=['inbox','resolve',decision.id,decision.choice]
  }else{
    requireThat(uuid(decision.id)&&/^[a-f0-9]{64}$/i.test(decision.revision),'Révision de la question indisponible.')
    const data=JSON.stringify(decision.answers)
    requireThat(Buffer.byteLength(data)<=32768,'Réponse trop longue.')
    await writeFile(file,data,{mode:0o600,flag:'wx'})
    args=['questions','answer',decision.id,'--revision',decision.revision,'--command-id',decision.command,'--answers-file',file]
  }
  const prompt='printf "%s\\n" "Entrée pour confirmer, Échap pour annuler."\nread -rsk1 touche\n[[ "$touche" == $\'\\n\' || "$touche" == $\'\\r\' ]] || exit 125\nexec "$@"'
  try {
    const shell=confirmationShell(['-f','-c',decision.kind==='maintainer'?'exec "$@"':prompt,'bridget-decision',program('bridget'),...args],
      {cwd:p?.root||homedir(),cols:100,rows:18,env:environment()})
    let output='',cancelled=false
    shell.onData(data=>{output=(output+data).slice(-16000);emit({type:'confirmation',id,data})})
    const end=Promise.withResolvers()
    shell.onExit(async({exitCode,signal})=>{
      try{
        await rm(file,{force:true}).catch(()=>emit({type:'issue',message:'Le fichier temporaire de réponse est encore présent.'}))
        emit({type:'confirmed',id,exitCode:cancelled&&exitCode===1?125:signal?null:exitCode,...(exitCode?{message:refusalText(output)}:{})})
      }finally{end.resolve()}
    })
    return {id,exited:end.promise,answer:key=>{cancelled=decision.kind==='maintainer'&&key!=='Enter';shell.write(decision.kind==='maintainer'?(key==='Enter'?'oui\r':'non\r'):(key==='Enter'?'\r':'\x1b'))}}
  }catch(error){await rm(file,{force:true});throw error}
}
