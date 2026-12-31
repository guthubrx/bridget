// Inspection et nettoyage gouverne des worktrees Git des projets declares dans le Bureau.
// Invariants : ne jamais retirer le dossier principal, un worktree sale, non fusionne dans la branche par defaut,
// ni un worktree modifie depuis moins de 24 h. Jamais de --force.
import { execFile } from 'node:child_process'
import { lstatSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { requireThat } from './validation.mjs'

const execFileAsync=promisify(execFile)
const MIN_AGE_MS=24*3600*1000
const INSPECT_CONCURRENCY=16
const INSPECT_DEADLINE_MS=15000

async function git(cwd,args,timeout=3000){
  const {stdout}=await execFileAsync('git',args,{cwd,timeout,maxBuffer:2*1024*1024})
  return stdout
}

async function mapLimit(items,limit,fn){
  const out=Array.from({length:items.length})
  let idx=0
  const workers=Array.from({length:Math.min(limit,items.length)},async()=>{
    while(idx<items.length){
      const cur=idx++
      out[cur]=await fn(items[cur],cur)
    }
  })
  await Promise.all(workers)
  return out
}

function parsePorcelain(text){
  const items=[]
  let cur=null
  for(const raw of text.split('\n')){
    const line=raw.trimEnd()
    if(!line){if(cur){items.push(cur);cur=null}continue}
    if(line.startsWith('worktree ')){
      if(cur)items.push(cur)
      cur={path:line.slice(9).trim(),head:'',branch:'',bare:false,detached:false,locked:false,prunable:false}
    }else if(cur){
      if(line.startsWith('HEAD '))cur.head=line.slice(5).trim()
      else if(line.startsWith('branch '))cur.branch=line.slice(7).trim().replace(/^refs\/heads\//,'')
      else if(line==='bare')cur.bare=true
      else if(line==='detached')cur.detached=true
      else if(line.startsWith('locked'))cur.locked=true
      else if(line.startsWith('prunable'))cur.prunable=true
    }
  }
  if(cur)items.push(cur)
  return items
}

async function defaultBranch(root){
  for(const candidate of ['origin/main','main','origin/master','master']){
    try{
      await git(root,['rev-parse','--verify','--quiet',candidate])
      return candidate
    }catch{/* suivante */}
  }
  return null
}

async function inspectOne(project,entry,baseRef,mainPath,now){
  const path=resolve(entry.path)
  const item={
    projectId:project.id,
    projectName:project.name,
    path,
    branch:entry.branch||'(détachée)',
    head:entry.head.slice(0,8),
    eligible:false,
    reason:''
  }
  if(path===mainPath||entry.bare){item.reason='Dossier principal du dépôt';return item}
  if(entry.locked){item.reason='Worktree verrouillé par Git';return item}
  if(entry.prunable){item.reason='Dossier absent sur disque (prunable)';return item}
  const st=lstatSync(path,{throwIfNoEntry:false})
  if(!st||!st.isDirectory()){item.reason='Dossier inaccessible';return item}
  let mtimeMs=st.mtimeMs
  try{
    const gitHeadStat=statSync(resolve(path,'.git'))
    mtimeMs=Math.max(mtimeMs,gitHeadStat.mtimeMs)
  }catch{/* conserver st.mtimeMs */}
  if(now-mtimeMs<MIN_AGE_MS){item.reason='Actif depuis moins de 24 h';return item}
  if(!baseRef){item.reason='Branche principale introuvable';return item}
  // Tester l'appartenance a la branche principale (< 2 ms) avant status --porcelain.
  try{
    await git(mainPath,['merge-base','--is-ancestor',entry.head,baseRef])
  }catch{
    item.reason='Branche non fusionnée dans '+baseRef
    return item
  }
  try{
    const dirty=(await git(path,['status','--porcelain','--no-renames'])).trim()
    if(dirty){item.reason='Travail non commité';return item}
  }catch{
    item.reason='État Git illisible ou trop lent'
    return item
  }
  item.eligible=true
  item.reason='Propre, fusionné dans '+baseRef+' et inactif depuis plus de 24 h'
  return item
}

export async function inspectWorktrees(store,{now=Date.now(),deadlineMs=INSPECT_DEADLINE_MS}={}){
  const projects=store.all('SELECT id,name,root FROM projects ORDER BY name')
  const deadline=Date.now()+deadlineMs
  const seenMain=new Set()
  const candidates=[]
  const lists=await mapLimit(projects,INSPECT_CONCURRENCY,async p=>{
    if(Date.now()>deadline)return null
    const root=resolve(p.root)
    if(!lstatSync(root,{throwIfNoEntry:false})?.isDirectory())return null
    try{
      const raw=await git(root,['worktree','list','--porcelain'])
      return {p,entries:parsePorcelain(raw)}
    }catch{return null}
  })
  const baseRefs=new Map()
  for(const item of lists){
    if(!item||item.entries.length<2)continue
    const mainPath=resolve(item.entries[0].path)
    if(seenMain.has(mainPath))continue
    seenMain.add(mainPath)
    baseRefs.set(mainPath,null)
    for(const entry of item.entries.slice(1)){
      candidates.push({p:item.p,entry,mainPath})
    }
  }
  await mapLimit([...baseRefs.keys()],INSPECT_CONCURRENCY,async mainPath=>{
    if(Date.now()<=deadline)baseRefs.set(mainPath,await defaultBranch(mainPath))
  })
  let truncated=false
  const inspected=await mapLimit(candidates,INSPECT_CONCURRENCY,async({p,entry,mainPath})=>{
    if(Date.now()>deadline){truncated=true;return null}
    return inspectOne(p,entry,baseRefs.get(mainPath),mainPath,now)
  })
  const rows=inspected.filter(Boolean).sort((a,b)=>Number(b.eligible)-Number(a.eligible)||a.projectName.localeCompare(b.projectName,'fr'))
  return {
    checkedAt:now,
    total:rows.length,
    eligible:rows.filter(r=>r.eligible).length,
    truncated,
    rows
  }
}

export async function cleanWorktree(store,{projectId,path:targetPath,now=Date.now()}={}){
  requireThat(typeof targetPath==='string'&&targetPath.startsWith('/'),'Chemin absolu de worktree requis.')
  const p=store.must('projects',projectId)
  const root=resolve(p.root)
  const target=resolve(targetPath)
  const raw=await git(root,['worktree','list','--porcelain'])
  const entries=parsePorcelain(raw)
  requireThat(entries.length>=2,'Aucun worktree lié dans ce projet.')
  const mainPath=resolve(entries[0].path)
  const entry=entries.slice(1).find(e=>resolve(e.path)===target)
  requireThat(entry,'Worktree introuvable dans ce projet.')
  const baseRef=await defaultBranch(mainPath)
  const check=await inspectOne(p,entry,baseRef,mainPath,now)
  requireThat(check.eligible,'Retrait refusé : '+check.reason+'.')
  // Jamais de --force : Git vérifie à nouveau qu'aucun fichier suivi n'est sale.
  await git(mainPath,['worktree','remove',target],20000)
  let branchDeleted=false
  if(entry.branch&&!['main','master'].includes(entry.branch)){
    try{
      await git(mainPath,['branch','-d',entry.branch])
      branchDeleted=true
    }catch{/* Conserver la branche si Git la refuse. */}
  }
  return {removed:true,path:target,branch:entry.branch||'',branchDeleted}
}
