// Jeu local de contrats pour les vues et les pannes. Jamais distribué avec le bureau.
import { mkdirSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { Store } from '../main/store.mjs'

const delegated={task_id:randomUUID(),parent_task_id:randomUUID(),owner:randomUUID(),child:randomUUID(),state:'running',age_secs:70}
const task='Passage des Ormes'
const article='Le seuil autorisé est de 2 cm. La mesure du côté est atteint 8 cm. Refaire le profil avant validation.'
export const draft='Peux-tu garder la même limite pour la seconde vérification ?'
export const answer='Pas encore. La marche du côté est mesure **8 cm** et la limite est de **2 cm**. Je dois reprendre le raccord avant de valider le passage.\n\nLa mesure est confirmée dans le relevé. Le contrôle des pentes demande votre accord pour lire la pièce. Les façades n’ont pas été modifiées.'
export const local='qwen2.5:7b'
export const brief='On ne peut pas valider le passage. Il reste 8 cm au lieu des 2 cm demandés. J’ai besoin de ton accord pour vérifier la pente.'
export function fixtures(dir){
  const root=join(dir,'Twinz'),other=join(dir,'Atelier')
  const bin=join(dir,'.local','bin')
  for(const name of [root,other,bin])mkdirSync(name,{recursive:true})
  const run=args=>execFileSync('/usr/bin/git',args,{cwd:root,env:{HOME:dir,PATH:'/usr/bin:/bin'},stdio:'pipe'})
  run(['init','--initial-branch=main'])
  writeFileSync(join(root,'Relevé de voirie.txt'),article+'\n')
  for(const name of ['Contrôles','Façades','Profils'])mkdirSync(join(root,name))
  writeFileSync(join(root,'mesures.csv'),'profil,hauteur,limite\nE-07,8,2\n')
  run(['add','mesures.csv'])
  const now=Math.floor(Date.now()/1000)
  const options=[]
  const subscriptions=[]
  const catalogues=[]
  for(const engine of ['codex','claude','antigravity','cursor']){
    const models=engine==='codex'?['gpt-6.3-astra','gpt-6.2-sol','gpt-6.1-terra','gpt-6-luna']:engine==='claude'?['claude-sonnet-5-5','claude-opus-5-5']:['gemini-4-carbon-high']
    for(const [machine_id,connection_id,left] of [['monordinateur','Principal',64],['atelier','Travail',32],['portable','Renfort',0]]){
      const ctx={engine,machine_id,connection_id:engine+'-'+connection_id}
      for(const model of models)options.push({...ctx,model,default_effort:'medium',supported_efforts:['low','medium','high','xhigh','max','ultra','persistent']})
      catalogues.push({...ctx,models:models.map(model=>({model,authorized_service_tiers:engine==='codex'?['standard','priority']:[]})),status:'available',auth:'reported_present',age_secs:20,ttl_secs:900})
      // Trois connexions Cursor consomment une seule réserve.
      if(engine==='cursor'){
        const sub=subscriptions.find(s=>s.engine===engine)
        if(sub){
          sub.connection_ids.push(ctx.connection_id)
          sub.machines.push(machine_id)
        }else subscriptions.push({engine,machines:[machine_id],connection_ids:[ctx.connection_id],account_label:'Studio',
          observed_at:now,source_state:'live_probe',logged_in:true,windows:[{label:'30j',remaining_percent:73}]})
        continue
      }
      subscriptions.push({engine,machine_id,connection_ids:[ctx.connection_id],logged_in:true,source_state:'live_probe',account_label:connection_id,
        observed_at:now,windows:[{label:'5h',remaining_percent:left,resets_at:now+3600},{label:'7j',remaining_percent:82,resets_at:now+84000}]})
    }
  }
  const put=bytes=>{
    const ref=createHash('sha256').update(bytes).digest('hex')
    writeFileSync(join(dir,ref),bytes)
    return ref
  }
  const compare=(before,after)=>writeFileSync(join(dir,'proof.json'),JSON.stringify([{
    legende:'Compte rendu avant et après ouverture du journal.',avantMediaId:put(before),apresMediaId:put(after)
  }]))
  const tasks=[{id:'D3D-07',titre:'Passage des Ormes',statut:'en_cours',livrables:['Profil en travers coté'],resultat:'Confirmer la continuité entre les façades et la chaussée.',responsable:'Direction 3D',situation:'Un contrôle de pente est encore attendu.',preuves:[{legende:'Relevé côté est · profil E-07'}]}]
  const knowledge={id:'fiche-12',titre:'Tolérances des traversées',date:'2026-12-19',conclusion:article,limites:'Mesures disponibles sur la façade est seulement.',pieces:[{mediaId:put(article),nom:'Relevé initial'}]}
  const q={request_id:randomUUID(),revision:'a'.repeat(64),state:'pending',can_respond:true,questions:[
    {id:'suite',header:'Reprise du contrôle',question:'Quel relevé faut-il utiliser ?',options:[{label:'Le relevé initial',value:'initial'},{label:'Le nouveau profil',value:'corrige'}]}]}
  const responses={
    bridget:{journal:{agent:delegated.child,entries:[
      {seq:1,ts:1798407000,event:'turn_start',message_id:'mission',payload:{from:delegated.owner,body:'Contrôler la façade est.'}},
      {seq:2,ts:1798407055,event:'update',message_id:'mission',payload:{kind:'command',command:'mesurer la façade',output:'Deux fenêtres'}},
      {seq:3,ts:1798407090,event:'update',message_id:'mission',payload:{kind:'text',text:'Les fenêtres sont alignées.'}}
    ],complete:true,next_seq:4},'desktop-access':{status:'granted'},task:{items:[delegated]},inbox:{status:'accepted'},'delegate':{options,connection_catalogues:catalogues},usage:{subscriptions,cache_ttl_secs:10000,
      arbitrage:[{engine:'codex',mode:'auto',pool:'default',recommended_account_key:'principal',
        ranking:[{account_key:'principal',connection_ids:['codex-Principal'],machines:['monordinateur'],
          eligible:true,enabled:true,logged_in:true,is_recommended:true}]}]},agents:[
      {agent_id:delegated.child,agent_type:'codex',display_name:'Alignement des façades',host:'Atelier',
       communication_project:{root,host:hostname().split('.')[0]}}
    ],questions:{items:[q]}},
    roadmap:{list:{project:'twinz',total:1,items:tasks},brief:{project:'twinz',item:tasks[0]},knowledge:{project:'twinz',items:[knowledge]},source:{project:'twinz',extrait:article}},
    iris:{statut:{ok:true,depot:'Twinz',branche:'voirie/ormes',etat:'Contrôles en cours',mode:'Observation',modifications:true,tache:'D3D-07',message:'Les modifications sont locales.'}}
  }
  for(const [name,data] of Object.entries(responses)){
    const script='#!'+process.execPath+'\n'+
      'const dir='+JSON.stringify(dir)+';const fs=require("node:fs");\n'+
      'const op=process.argv[2];const out='+JSON.stringify(data)+';\n'+
      'require("node:fs").appendFileSync('+JSON.stringify(join(dir,'calls'))+','+JSON.stringify(name+' ')+ '+op+"\\n");\n'+
      'if((op==="delegate"||op==="usage")&&fs.existsSync(dir+"/interruption-"+op)){console.error("bridget_client_transport_failed stage=read io_kind=TimedOut");process.exit(1);}\n'+
      'if(op==="brief"&&fs.existsSync(dir+"/proof.json"))out.brief.item.preuvesVisuelles=JSON.parse(fs.readFileSync(dir+"/proof.json"));\n'+
      'if(op==="source"){const [, , ,mediaId,mode,fichier]=process.argv;if(!/^[a-f0-9]{64}$/.test(mediaId)||mode!=="--output"||!fichier.includes("bridget-piece-"))process.exit(4);const bytes=fs.readFileSync(dir+"/"+mediaId);fs.writeFileSync(fichier,bytes,{flag:"wx"});out.source={mediaId,fichier,octets:bytes.length}}\n'+
      'if(op==="desktop-access"&&(process.argv.length!==4||process.argv[3]!=="full"))process.exit(4);'+
      'if(op==="task"&&process.argv[3]==="history"){'+
        'const [row]=out.task.items;const {child,owner,task_id}=row;const seq=Number(process.argv[5]);'+
        'if(process.argv[4]!==child||![1,3].includes(seq)||process.argv[6]!=="--json")process.exit(4);'+
        'const entries=[{seq:seq,event:"update",message_id:"mission",payload:{kind:"text",content:seq===1?"Les façades sont ":"alignées."}}];'+
        'out.task={agent:child,owner,task_id,round:1,message_id:"mission",closed:false,machine:"Atelier",'+
        'question:"Vérifie les façades du quartier.",answer:null,journal:{agent:child,task_id,entries,next_seq:seq+2,'+
        'complete:seq===3,notices:seq===1?["excerpt_limit: suite"]:[]}};}'+
      'if(op==="questions"&&process.argv[3]==="list")out.questions.items[0].owner=process.argv[4];'+
      'if(op==="questions"&&process.argv[3]==="answer"){const a=JSON.parse(require("node:fs").readFileSync(process.argv.at(-1)));if(a.suite.selected[0]!=="initial")process.exit(3);require("node:fs").appendFileSync('+JSON.stringify(join(dir,'calls'))+',"traitée\\n");}'+
      'if(!Object.hasOwn(out,op))process.exit(1);console.log(JSON.stringify(out[op]));\n'
    writeFileSync(join(bin,name),script,{mode:0o700})
  }
  writeFileSync(join(dir,'calls'),'')
  return {root,other,compare}
}
export function populate(profile){
  const s=new Store(join(profile,'desktop.db'))
  const t=s.tree()
  const p=t.projects.find(row=>row.name==='Twinz')
  const first=t.agents.find(row=>row.name==='Carnet local')
  const group=t.groups.find(g=>g.name==='Direction 3D')
  const a=s.agent(p.id,{name:'Pilote 3D',kind:'auto',mandate:'Coordonner les contrôles du passage, vérifier les pièces et demander un accord avant toute modification.',
    groupId:group.id,pilot:true,options:{engine:'codex',model:'gpt-6.3-astra',effort:'persistent'}})
  for(const [g,names] of [['Voirie',['Sol et raccords','Relief et ouvrages']],['Bâtiments',['Construction','Rendu et façades']],
    ['Simulation',['Pilote Simulation','Scénarios']],['Opérations',['Pilote Opérations']]]){
    const row=t.groups.find(x=>x.name===g)||s.group(p.id,{name:g,parent:['Voirie','Bâtiments'].includes(g)?group.id:null})
    for(const name of names)s.agent(p.id,{kind:'auto',name,groupId:row.id,pilot:name.startsWith('Pilote'),mandate:'Examiner les pièces du projet avant de conclure.'})
  }
  const f=s.newThread(a.id,task)
  const key=randomUUID(),id=randomUUID(),start=Date.now()-245000
  const question='On peut valider le passage des Ormes ? J’avais demandé 2 cm maximum pour la marche. Où en sont les contrôles de la pente et des façades ?'
  s.begin({key,thread:f.id,kind:'mission',payload:{target:a.id,name:a.name,question,options:{engine:'codex'},
    coverage:{messages:3,shortened:1,older:true,tools:2,failed:1,incomplete:true,accepted:0,declined:1}},text:question,version:f.version})
  s.claim(key)
  s.run('UPDATE jobs SET started=? WHERE key=?',start,key)
  s.run('UPDATE messages SET time=? WHERE job=?',start,key)
  const events=[{type:'note',text:'Je compare la hauteur du profil avec la limite demandée. Je vérifie aussi quelles mesures sont déjà disponibles.',time:start},
    {type:'tool',text:'Lecture du relevé de voirie',output:article,time:start+35000},
    {type:'tool',text:'Lecture de mesures.csv',output:'E-07,8,2',time:start+60000},
    {type:'note',text:'Le relevé confirme un écart de 6 cm. Je demande un contrôle des pentes avant de proposer un nouveau raccord.',time:start+125000}]
  const job=s.progress(key,'finished',{task:id,child:randomUUID(),events,body:answer,details:{model:'gpt-6.3-astra',engine:'codex',effort:'persistent',machine:'monordinateur',duration:244}})
  s.run('UPDATE messages SET summary=? WHERE id=?',brief,job.result)
  s.editThread(f.id,{title:task})
  for(const [label,phase] of [['Mesure des pentes','decision'],['Contrôle visuel','working']]){
    const sub=randomUUID()
    s.begin({key:sub,thread:f.id,kind:'delegate',consume:false,payload:{target:a.id,name:a.name,question:label},text:label})
    s.claim(sub)
    const request=randomUUID()
    const facts={command:'"cat mesures.csv"',duration:'once',cwd:'"Twinz"',effects:{command:true,network:false,file_write:false}}
    const details=phase==='decision'?{pending:[{request_id:request,verdict:'human',summary:'Lire le relevé des profils ?'}],
      human:[{request,id:randomUUID(),options:['accept','decline'],facts}]}:{}
    const assignment=phase==='working'?{task:delegated.parent_task_id,child:delegated.owner}:{task:randomUUID(),child:randomUUID()}
    s.progress(sub,phase,{...assignment,details})
  }
  s.setPref('prefs',{brief:true})
  s.setPref('view',{project:p.id,thread:f.id})
  s.close()
  return {f:f.id,profile:a.id,first:first.id}
}
