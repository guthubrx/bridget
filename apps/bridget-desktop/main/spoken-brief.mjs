import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { environment, program } from './system.mjs'

import resume from './vendor/tts-kit.cjs'
const {preparerResume,resumerOralement}=resume
export const {compterMots:spokenWordCount,niveauResume:normalizeBriefLevel}=resume
export const DEFAULT_BRIEF_LEVEL='court'
export const DEFAULT_BRIEF_MODEL='auto'
const BRIEF_TIMEOUT_MS=28000
const LIST_TIMEOUT_MS=8000

const ENGINE_LABELS={
  claude:'Claude',
  codex:'Codex',
  antigravity:'Antigravity',
  gemini:'Gemini',
  glm:'GLM',
  cursor:'Cursor',
  ollama:'Ollama local'
}

export function normalizeBriefModel(value){
  const v=String(value||'').trim().slice(0,200)
  return v||DEFAULT_BRIEF_MODEL
}

// Seul le choix est transmis au moteur vocal. La question reste dans le fil.
export function skillsRequested(question){
  const q=String(question||'').normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
  return q.split(/[.!?\n]/).some(line=>{
    if(/\b(?:ne .{0,55}(?:pas|plus|jamais)|sans|inutile|evite|sauf si|pas besoin)\b/.test(line))return false
    return /\b(?:quelles?|quels?|lesquelles|which)\s+(?:(?:sont|etaient|les|tes|des|noms|de|la|nos|vos|ces|principales)\s+){0,6}(?:skills?|competences?)\b/.test(line)||
      /\b(?:liste|cite|nomme|enumere|indique|rappelle|montre|precise|detaille|donne|dis[- ]moi|list|name)(?:[- ]moi)?\s+(?:(?:les?|tes|des|noms?|de|la|nos|vos|ces|toutes|liste|the)\s+){0,6}(?:skills?|competences?)\b/.test(line)
  })
}

function askedForSkills(store,message){
  if(!message.job)return false
  const question=store.job?.(message.job)?.payload?.question
  return skillsRequested(question)
}

function bodyDigest(raw){
  return createHash('sha256').update(String(raw||'')).digest('hex').slice(0,24)
}

function execBriefCli(bin,args,{env=environment(),timeout=BRIEF_TIMEOUT_MS,input}={}){
  return new Promise(resolve=>{
    const child=execFile(bin,args,{timeout,maxBuffer:4*1024*1024,encoding:'utf8',env,shell:false,windowsHide:true},(error,stdout,stderr)=>{
      const out=String(stdout||'').trim()
      if(out){
        try{
          resolve({ok:!error,data:JSON.parse(out),timedOut:Boolean(error?.killed),stderr:String(stderr||'').trim()})
          return
        }catch{ /* Sortie non JSON : traité ci-dessous. */ }
      }
      resolve({ok:false,data:null,timedOut:Boolean(error?.killed),code:error?.code||'',stderr:String(stderr||out||'').trim()})
    })
    child.stdin.on('error',()=>{})
    if(input!==undefined)child.stdin.end(input)
    else child.stdin.end()
  })
}

function resolveCli(cli){
  if(cli)return cli
  if(process.env.BRIDGET_BRIEF_BIN)return process.env.BRIDGET_BRIEF_BIN
  try{return program('bridget')}catch{return null}
}

export function formatBriefOption(opt){
  const id=String(opt?.id||'').trim()
  if(!id)return null
  if(id==='auto'){
    return {
      id:'auto',
      label:String(opt.label||'Automatique').trim()||'Automatique',
      displayLabel:String(opt.label||'Automatique').trim()||'Automatique',
      engine:'',
      account:'',
      remaining_percent:null,
      available:opt.available!==false,
      source:'bridget'
    }
  }
  const label=String(opt.label||id).trim()
  const engineKey=String(opt.engine||'').trim().toLowerCase()
  const engine=ENGINE_LABELS[engineKey]||String(opt.engine||'').trim()
  const account=String(opt.account||'').trim()
  const remaining=Number.isFinite(opt.remaining_percent)&&opt.remaining_percent>=0&&opt.remaining_percent<=100
    ?Math.round(opt.remaining_percent):null
  const available=opt.available!==false
  const slow=opt.slow===true
  const parts=[label]
  if(engine&&!label.toLowerCase().includes(engine.toLowerCase()))parts.push(engine)
  if(account)parts.push(account)
  if(remaining!=null)parts.push(remaining+' %')
  if(slow&&available)parts.push('lent')
  if(!available)parts.push('indisponible')
  return {
    id,
    label,
    displayLabel:parts.join(' · '),
    engine:engineKey,
    account,
    remaining_percent:remaining,
    available,
    slow,
    source:opt.source||'bridget'
  }
}

async function summarizeWithOllama(local,{texte:text,niveau:level,consigne},modelName){
  let timer
  const started=Date.now()
  const body={
    model:modelName,
    think:false,
    stream:false,
    format:{type:'object',properties:{texte:{type:'string'}},required:['texte'],additionalProperties:false},
    options:{temperature:0,seed:42,num_predict:level==='essentiel'?100:level==='court'?220:420},
    messages:[
      {role:'system',content:consigne},
      {role:'user',content:String(text||'').slice(0,40000)}
    ]
  }
  try{
    const reply=await Promise.race([
      local.generate(body),
      new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Délai dépassé (28 s).')),BRIEF_TIMEOUT_MS)})
    ])
    const out=typeof reply?.texte==='string'?reply.texte.replace(/\s+/g,' ').trim():''
    if(!out)return {ok:false,reason:'Ollama a rendu un résumé vide.'}
    return {ok:true,text:out,engine:'ollama',model:modelName,durationMs:Date.now()-started}
  }catch(error){
    const msg=String(error?.message||'Ollama ne répond pas.')
    return {ok:false,reason:/délai dépassé/i.test(msg)?'Délai dépassé (28 s).':msg.slice(0,200)}
  }finally{clearTimeout(timer)}
}

export class SpokenBriefService {
  constructor({local,cli,env,runner,isSilenioProtected,isSilenioLocalMasked}={}){
    this.local=local
    this.cli=cli
    this.env=env
    this.runner=runner||execBriefCli
    this.isSilenioProtected=isSilenioProtected||null
    this.isSilenioLocalMasked=isSilenioLocalMasked||null
    this.inflight=new Map()
    this.threadPrep=new Map()
  }
  async listOptions({all=false}={}){
    const bin=resolveCli(this.cli)
    let engineReady=false
    let reason=''
    const options=[]
    if(bin){
      const args=all?['brief','--list','--all']:['brief','--list']
      const res=await this.runner(bin,args,{env:this.env||environment(),timeout:LIST_TIMEOUT_MS})
      if(res.data&&Array.isArray(res.data.options)){
        engineReady=true
        for(const raw of res.data.options){
          const item=formatBriefOption(raw)
          if(item)options.push(item)
        }
      }else if(/sous-commande inconnue|unknown subcommand|unrecognized subcommand/i.test(res.stderr||'')){
        reason='La commande bridget brief n’est pas encore installée sur ce poste.'
      }else if(res.timedOut){
        reason='La liste des modèles de résumé n’a pas répondu à temps.'
      }else{
        reason='Impossible de lire la liste des modèles de résumé dans Bridget.'
      }
    }else{
      reason='Programme bridget absent de ce poste.'
    }
    if(!options.some(o=>o.id==='auto')){
      options.unshift(formatBriefOption({id:'auto',label:'Automatique',available:true}))
    }
    // Conserver Ollama comme choix local facultatif s'il répond rapidement.
    if(this.local?.models){
      try{
        const locals=await Promise.race([
          this.local.models(),
          new Promise((_,reject)=>setTimeout(()=>reject(Error('timeout')),1500))
        ])
        for(const name of locals||[]){
          options.push({
            id:'ollama:'+name,
            label:name,
            displayLabel:name+' · Ollama local',
            engine:'ollama',
            account:'',
            remaining_percent:null,
            available:true,
            source:'ollama'
          })
        }
      }catch{ /* Ollama arrêté ou lent : facultatif. */ }
    }
    return {
      version:1,
      engineReady,
      reason,
      defaultLevel:DEFAULT_BRIEF_LEVEL,
      defaultModel:DEFAULT_BRIEF_MODEL,
      options
    }
  }
  effectiveConfig(store,message){
    const prefs=store.pref?.('prefs')||{}
    let projectDisabled=false
    if(message?.thread&&typeof store.getThread==='function'&&typeof store.must==='function'){
      try{
        const thread=store.getThread(message.thread)
        const project=thread?.project?store.must('projects',thread.project):null
        projectDisabled=Boolean(project?.settings?.spokenBriefDisabled)
      }catch{ /* Fil ou projet absent dans un mock minimal. */ }
    }
    const modelPref=normalizeBriefModel(prefs.briefModel)
    const silenioProtected=Boolean(message?.thread&&this.isSilenioProtected?.(message.thread))
    const silenioLocalMasked=Boolean(message?.thread&&this.isSilenioLocalMasked?.(message.thread))
    const silenioBlocked=Boolean(message?.meta?.protectedReply)||(silenioProtected&&!modelPref.startsWith('ollama:'))||silenioLocalMasked
    const level=(projectDisabled||silenioBlocked)?'complet':normalizeBriefLevel(prefs.briefLevel)
    return silenioBlocked?{level,modelPref,projectDisabled,silenioBlocked:true}:{level,modelPref,projectDisabled}
  }
  async generate(demande,modelPref){
    const {texte:text,niveau:level,competencesDemandees}=demande
    if(modelPref.startsWith('ollama:')){
      const name=modelPref.slice('ollama:'.length)
      if(!name||!this.local)return {ok:false,reason:'Modèle Ollama local indisponible.'}
      return summarizeWithOllama(this.local,demande,name)
    }
    const bin=resolveCli(this.cli)
    if(!bin)return {ok:false,reason:'Commande bridget absente sur ce poste.'}
    const res=await this.runner(bin,['brief','--level',level,'--model',modelPref,...(competencesDemandees?['--inclure-competences']:[])],{
      env:this.env||environment(),
      timeout:BRIEF_TIMEOUT_MS,
      input:String(text||'')
    })
    if(res.data?.status==='ok'&&typeof res.data.text==='string'&&res.data.text.trim()){
      const engine=res.data.engine?String(res.data.engine):''
      const durationMs=Number(res.data.duration_ms)||0
      return {
        ok:true,
        text:res.data.text.trim(),
        engine,
        model:res.data.model?String(res.data.model):'',
        label:res.data.label?String(res.data.label):'',
        account:res.data.account?String(res.data.account):'',
        usedId:res.data.id?String(res.data.id):'',
        durationMs,
        short:!engine&&durationMs===0
      }
    }
    if(res.data?.status==='unavailable'){
      return {ok:false,reason:String(res.data.reason||'Résumé indisponible.').trim().slice(0,240)}
    }
    if(res.timedOut)return {ok:false,reason:'Délai dépassé (28 s).'}
    if(/sous-commande inconnue|unknown subcommand|unrecognized subcommand/i.test(res.stderr||'')){
      return {ok:false,reason:'Commande bridget brief pas encore installée.'}
    }
    return {ok:false,reason:'Résumé vocal indisponible sur ce poste.'}
  }
  // Demande au petit modèle comment écrire des mots inconnus pour la voix.
  async pronounce(words,modelPref='auto'){
    const bin=resolveCli(this.cli)
    if(!bin)return {ok:false,reason:'Commande bridget absente sur ce poste.'}
    const res=await this.runner(bin,['brief','--pronounce','--model',modelPref],{
      env:this.env||environment(),timeout:BRIEF_TIMEOUT_MS,input:words.join('\n')+'\n'
    })
    if(res.data?.status==='ok'&&res.data.words&&typeof res.data.words==='object')return {ok:true,words:res.data.words}
    // Un Bridget plus ancien répond par son mode d'emploi : ce n'est pas une raison lisible.
    const reason=String(res.data?.reason||'')
    return {ok:false,reason:reason&&!/^usage\b/i.test(reason)?reason.slice(0,240):
      'Les propositions automatiques attendent la mise à jour de Bridget sur ce poste. Vos mots et ceux fournis sont déjà appliqués.'}
  }
  async resolve(store,id,opts={}){
    const m=store.must('messages',id)
    if(opts.forceFull)return {text:m.body,mode:'full',level:'complet'}
    const {level,modelPref,projectDisabled}=this.effectiveConfig(store,m)
    if(level==='complet')return {text:m.body,mode:'full',level:'complet',projectDisabled}
    const demande=preparerResume(m.body,level,askedForSkills(store,m))
    if(!demande){
      return {text:m.body,mode:'short',level}
    }
    const hash=bodyDigest('oral-v2:'+demande.competencesDemandees+':'+m.body)
    if(typeof store.getSpokenBrief==='function'){
      const cached=store.getSpokenBrief(m.id,level,modelPref,hash)
      if(cached?.text){
        return {text:cached.text,mode:'brief',level,modelPref,engine:cached.engine,model:cached.model,cached:true}
      }
    }
    const key=[m.id,level,modelPref,hash].join(':')
    let job=this.inflight.get(key)
    if(!job){
      job=resumerOralement(demande,async demande=>{
        const res=await this.generate(demande,modelPref)
        if(!res.ok)throw Error(res.reason)
        return {texte:res.text,res}
      }).then(({texte,res})=>{
        res.text=texte
        if(res.ok&&!res.short&&typeof store.saveSpokenBrief==='function'){
          try{
            store.saveSpokenBrief({
              message:m.id,level,modelPref,bodyHash:hash,
              text:res.text,engine:res.engine,model:res.model,durationMs:res.durationMs
            })
          }catch{ /* La base peut s'être fermée pendant la génération. */ }
        }
        return res
      }).catch(error=>({ok:false,reason:error?.message||'Résumé indisponible.'})).finally(()=>{this.inflight.delete(key)})
      this.inflight.set(key,job)
    }
    const res=await job
    if(res.ok){
      if(res.short)return {text:res.text,mode:'short',level,modelPref,cached:false}
      return {text:res.text,mode:'brief',level,modelPref,engine:res.engine,model:res.model,label:res.label||'',account:res.account||'',usedId:res.usedId||'',cached:false}
    }
    return {text:m.body,mode:'fallback',level,modelPref,fallbackReason:res.reason}
  }
  async prepare(store,id){
    const m=store.must('messages',id)
    if(m.role!=='assistant'||m.meta?.partial)return {status:'skipped',mode:'partial'}
    const {level,projectDisabled}=this.effectiveConfig(store,m)
    if(level==='complet')return {status:'skipped',mode:'full',projectDisabled}
    if(!preparerResume(m.body,level))return {status:'skipped',mode:'short',level}
    const threadKey=m.thread||('msg:'+m.id)
    const activeId=this.threadPrep.get(threadKey)
    if(activeId!=null&&activeId!==m.id)return {status:'skipped',mode:'busy',level}
    this.threadPrep.set(threadKey,m.id)
    try{
      const res=await this.resolve(store,id)
      return {
        status:res.mode==='brief'||res.mode==='short'?'ready':'fallback',
        mode:res.mode,
        level:res.level,
        cached:Boolean(res.cached),
        reason:res.fallbackReason||''
      }
    }finally{
      if(this.threadPrep.get(threadKey)===m.id)this.threadPrep.delete(threadKey)
    }
  }
}
