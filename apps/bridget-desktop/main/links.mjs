import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { bounded, git } from './workspace.mjs'
import { program, run, environment, readService } from './system.mjs'
import { requireThat } from './store.mjs'
import { enabled } from './bridge.mjs'

const list=v=>Array.isArray(v)?v:[]
const text=(v,max=6000)=>typeof v==='string'?v.slice(0,max):''
function safeId(id){
  requireThat(typeof id==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/.test(id),'Référence Kairn incorrecte.')
  return id
}

export function cleanUrl(value) {
  requireThat(typeof value==='string'&&value.length<=4096,'Lien absent ou trop long.')
  const u=new URL(value)
  requireThat(!u.username&&!u.password&&(u.protocol==='https:'||
    (u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname))),
    'Seules les adresses HTTPS ou du poste local sont autorisées.')
  return u.href
}
const words=v=>String(v||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().split(/[^a-z0-9]+/).filter(w=>w.length>=4)
export function suggest(title,choices){
  const wanted=new Set(words(title))
  return choices.map(choice=>{
    const tokens=new Set(words(choice.title+' '+(choice.goal||'')))
    const score=[...wanted].filter(w=>tokens.has(w)).length
    return {...choice,score}
  }).filter(c=>c.score).sort((a,b)=>b.score-a.score).slice(0,5)
}
const validMedia=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)
function proofImages(item) {
  return list(item.preuvesVisuelles??item.visuels).slice(0,30).flatMap(entry=>{
    const files=[['Avant',entry?.avantMediaId],['Après',entry?.apresMediaId],['Animation',entry?.animeMediaId]]
      .filter(([,id])=>validMedia(id)).map(([label,media])=>({label,media}))
    return files.length?[{caption:text(entry.legende,720),files}]:[]
  })
}
// Le nom fourni par un agent ne détermine jamais le type de contenu affiché.
function preview(bytes){
  const signature=bytes.subarray(0,12)
  const type=signature.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'png':
    signature.subarray(0,3).toString('hex')==='ffd8ff'?'jpeg':
    /^GIF8[79]a/.test(signature.toString('latin1'))?'gif':
    signature.toString('latin1',0,4)==='RIFF'&&signature.toString('latin1',8,12)==='WEBP'?'webp':''
  if(type)return {src:'data:image/'+type+';base64,'+bytes.toString('base64')}
  try {
    if(!bytes.includes(0)){
      const raw=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
      return {text:raw.slice(0,15000),more:raw.length>15000}
    }
  }catch{ /* Une pièce binaire ne fournit pas nécessairement d’extrait. */ }
  throw Error('Aperçu indisponible pour cette pièce. Ouvrez-la dans Kairn.')
}
function knowledge(item){
  const pieces=list(item.pieces).filter(x=>validMedia(x?.mediaId))
    .map(x=>({name:text(x.nom,180)||'Pièce jointe',media:x.mediaId}))
  const proofs=list(item.preuves).map(x=>text(x?.legende||x?.titre||x?.nom||x,720)).filter(Boolean)
  return {id:item.id,title:text(item.titre,300),date:item.date,task:item.lot,content:text(item.conclusion||item.notes,12000),
    limits:text(item.limites,3000),pieces,proofs,visuals:proofImages(item)}
}

async function invoke(name,args,p) {
  const subject=({list:'les tâches',brief:'la tâche',knowledge:'la mémoire du projet',source:'la pièce',statut:'le suivi de la branche'})[args[0]]
  return readService(name==='iris'?'Iris':'Kairn',subject||'le projet',()=>
    run(program(name),args,{cwd:p.root,structured:true,env:{...environment(),ROADMAP_ACTOR:'Bridget Desktop'},timeout:30000}))
}

export class Links {
  constructor(store,read=invoke){this.store=store;this.read=read;this.selections=new Map();this.views=new Map();this.publications=new Map()}
  // Seule la page lue dans ce projet peut proposer une pièce. Une référence
  // saisie à la main ne doit jamais pouvoir sélectionner un autre projet.
  remember(p,project,records,thread=null,item=null) {
    const media=new Set()
    for(const entry of records){
      for(const file of entry.pieces)media.add(file.media)
      for(const proof of entry.visuals)for(const file of proof.files)media.add(file.media)
    }
    this.views.set(p.id,{project,media,thread,item,setting:this.store.effectiveKairnProject(p)})
  }
  invalidate(p){
    if(!enabled(this.store,p,'kairn')||this.views.get(p.id)?.setting!==this.store.effectiveKairnProject(p))this.views.delete(p.id)
  }
  project(id,kind){
    const p=this.store.must('projects',id)
    requireThat(enabled(this.store,p,kind),kind==='iris'?'Iris est désactivé pour ce projet.':'Kairn est désactivé pour ce projet.')
    return p
  }
  current(p,configured=this.store.effectiveKairnProject(p)){
    const fresh=this.project(p.id,'kairn')
    requireThat(this.store.effectiveKairnProject(fresh)===configured,'Le projet Kairn a changé. Actualisez la vue.')
  }
  async kairn(p,args,expected=this.store.effectiveKairnProject(p)){
    const configured=this.store.effectiveKairnProject(p)
    this.current(p,configured)
    const result=await this.read('roadmap',expected?[...args,'--project',safeId(expected)]:args,p)
    this.current(p,configured)
    requireThat(!result.erreur&&(!expected||!result.project||result.project===expected),'Kairn n’a pas confirmé le projet demandé.')
    return result
  }
  async items(id,offset=0){
    const p=this.project(id,'kairn')
    const res=await this.kairn(p,['list','--fields','id,titre,statut,parentId,resultat','--limit','200','--offset',String(Math.max(0,Number(offset)||0))])
    return {total:res.total,rows:list(res.items).map(row=>({id:row.id,title:text(row.titre,340),state:row.statut,parent:row.parentId,goal:text(row.resultat,800)}))}
  }
  async link(id,item,share=false) {
    // Une dissociation ou un nouveau choix l'emporte sur une lecture plus lente.
    const token=Symbol()
    this.selections.set(id,token)
    try{
      if(!item){
        const thread=this.store.editThread(id,{kairn:null})
        if(this.views.get(thread.project)?.thread===id)this.views.delete(thread.project)
        return thread
      }
      const t=this.store.getThread(id)
      const p=this.project(t.project,'kairn')
      const data=await this.kairn(p,['brief',safeId(item)])
      this.current(p)
      requireThat(this.selections.get(id)===token,'Le lien Kairn a changé. Actualisez la vue.')
      requireThat(data.item?.id===item && data.project,'Vérifiez la tâche dans Kairn.')
      return this.store.editThread(id,{kairn:{item,project:safeId(data.project),title:text(data.item.titre,300),share:share===true}})
    }finally{
      if(this.selections.get(id)===token)this.selections.delete(id)
    }
  }
  async context(id){
    const t=this.store.getThread(id),p=this.project(t.project,'kairn')
    requireThat(t.kairn,'Aucune tâche liée.')
    const {item,project}=t.kairn
    const expected=this.store.effectiveKairnProject(p)
    requireThat(!expected||expected===project,'La tâche est liée à un autre projet Kairn. Vérifiez le lien.')
    const res=await this.kairn(p,['brief',safeId(item)],project)
    requireThat(res.item?.id===item && res.project===project,'Le projet ou la tâche a changé.')
    const b=res.briefing||{},v=res.item
    const notes=await this.kairn(p,['knowledge','--lot',item,'--detail','--limit','30'],project).catch(e=>({error:e.message}))
    this.current(p)
    const link=this.store.getThread(id).kairn
    requireThat(link?.item===item&&link.project===project,'Le lien Kairn a changé. Actualisez la vue.')
    if(link.title===t.kairn.title&&link.title!==v.titre){
      this.store.editThread(id,{kairn:{...link,title:text(v.titre,300)}})
    }
    const task=knowledge(v),rows=list(notes.items).map(knowledge)
    this.remember(p,project,[task,...rows],id,item)
    return {title:text(v.titre),item,project,goal:text(v.resultat||b.cibleEffective),state:v.statut,
      owner:text(v.responsable,200),progress:text(v.situation),context:text(b.acquisEffectifs),limits:text(b.gardeFousEffectifs),
      notes:text(v.notes),proofs:task.proofs,visuals:task.visuals,
      deliverables:list(v.livrables??b.livrables).map(x=>text(x,2000).trim()).filter(Boolean),
      knowledge:rows,more:notes.suite,error:notes.error}
  }
  async search(id,query,offset=0){
    const p=this.project(id,'kairn')
    const args=['knowledge','--detail','--limit','15','--offset',String(Math.max(0,Number(offset)||0))]
    if(query)args.push('--search',text(query.trim(),240))
    const result=await this.kairn(p,args)
    const rows=list(result.items).map(knowledge)
    this.remember(p,result.project,rows)
    return {rows,project:result.project,more:result.suite}
  }
  async source(id,project,media){
    const p=this.project(id,'kairn')
    const view=this.views.get(id)
    const verify=()=>{
      this.current(p)
      requireThat(view&&view===this.views.get(id)&&view.setting===this.store.effectiveKairnProject(p)&&
        view.project===project&&view.media.has(media)&&(!view.setting||view.setting===project),
        'Actualisez la tâche ou la mémoire du projet pour retrouver cette pièce.')
      if(view.thread){
        const link=this.store.getThread(view.thread).kairn
        requireThat(link?.project===project&&link.item===view.item,'La tâche liée a changé. Actualisez le panneau Kairn.')
      }
    }
    verify()
    const dir=await mkdtemp(join(tmpdir(),'bridget-piece-'))
    try{
      verify()
      const path=join(dir,'source')
      const result=await this.kairn(p,['source',media,'--output',path],safeId(project))
      verify()
      requireThat(result.fichier===path&&result.mediaId===media,'Kairn n’a pas confirmé la pièce choisie.')
      const bytes=await bounded(path,6*1024*1024)
      verify()
      requireThat(result.octets===bytes.length&&createHash('sha256').update(bytes).digest('hex')===media,
        'La pièce reçue ne correspond pas à celle annoncée par Kairn.')
      return preview(bytes)
    }finally{await rm(dir,{recursive:true,force:true})}
  }
  async repository(p){
    const read=async args=>(await git(p.root,args)).trim()
    const folder=await read(['rev-parse','--show-toplevel']).catch(()=>'')
    if(!folder||folder!==p.root)return {branch:'',head:'',repo:''}
    const [branch,origin,head]=await Promise.all([
      read(['branch','--show-current']),read(['remote','get-url','origin']).catch(()=>''),read(['rev-parse','--verify','HEAD']).catch(()=>'')])
    if(!head)return {branch:branch.slice(0,255),head:'',repo:''}
    requireThat(/^[a-f0-9]{40,64}$/.test(head),'Ce répertoire ne correspond pas au dépôt.')
    const match=origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?\/?$/)
    return {branch:branch.slice(0,255),head,repo:match?.[1]||''}
  }
  async openPulls(repo){
    return run(program('gh'),['pr','list','--repo',repo,'--state','open','--limit','60','--json','number,headRefName,isCrossRepository,url'],
      {env:{...environment(),GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1'},structured:true,timeout:6500,maxBuffer:160000})
  }
  async publicationInfo(id){
    const p=this.project(id,'iris')
    const {branch,head,repo}=await this.repository(p)
    this.project(id,'iris')
    if(!head||!repo||!branch)return {branch,links:[],at:Date.now(),task:''}
    const verify=async()=>{
      const next=await this.repository(this.project(id,'iris'))
      requireThat(branch===next.branch&&repo===next.repo&&next.head===head,'Dépôt ou branche changé. Rouvrez l’aperçu.')
    }
    const key=JSON.stringify([id,branch,repo,head])
    const cached=this.publications.get(key)
    if(cached&&cached.until>Date.now())return cached.task
    const read=async()=>{
      const links=[]
      const ref=(url,via,expected)=>{
        const number=Number(typeof url==='string'&&url.match(/\/pull\/([1-9]\d*)$/)?.[1])
        if(!number||!Number.isSafeInteger(number)||url!=='https://github.com/'+repo+'/pull/'+number||
          expected!==undefined&&expected!==number||links.some(x=>x.number===number))return
        links.push({number,url,via})
      }
      const iris=await this.iris(id).catch(()=>null)
      const same=iris&&iris.repo===repo&&iris.branch===branch&&iris.source===head
      if(branch&&repo){
        if(same)ref(iris.url,'Iris')
        if(!links.length&&branch!=='main'&&branch!=='master'){
          this.project(id,'iris')
          const rows=await this.openPulls(repo).catch(()=>[])
          for(const row of list(rows).slice(0,60)){
            if(row?.headRefName===branch&&row.isCrossRepository===false&&Number.isSafeInteger(row.number))ref(row.url,'GitHub',row.number)
          }
        }
      }
      await verify()
      return {branch,links,at:Date.now(),task:same?text(iris.task,160):''}
    }
    if(this.publications.size>=100)this.publications.delete(this.publications.keys().next().value)
    const task=read().catch(e=>{if(this.publications.get(key)?.task===task)this.publications.delete(key);throw e})
    this.publications.set(key,{task,until:Date.now()+180000})
    return task
  }
  async iris(id){
    const p=this.project(id,'iris')
    const result=await this.read('iris',['statut','--json'],p)
    this.project(id,'iris')
    requireThat(result.ok,result.erreur||'Aucune livraison déclarée dans Iris.')
    return {state:result.etat,branch:result.branche,repo:result.depot,base:result.cible,source:result.source,changed:result.modifications,
      mode:result.mode,task:result.tache,delivery:text(result.livraison),url:result.pr?cleanUrl(result.pr):null,
      message:text(result.message),next:text(result.suivi?.action||result.suivi?.message||result.suivi)}
  }
}
