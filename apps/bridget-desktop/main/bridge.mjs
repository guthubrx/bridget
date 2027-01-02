import {scanSecrets} from '../renderer/secret-text.mjs'
import {legacyTerminal,localProjectAcp,conversationId} from './terminal-presence.mjs'
import {publicActivity} from './public-activity.mjs'
import {contactHistory,journalTime} from './contact-history.mjs'
import {LIMIT_RULE_IDS} from './limit-change.mjs'
import {bodyBytes,checkTransport,directBodyBytes} from './text-transport.mjs'
import {manualModel,serviceAvailable} from '../renderer/model-confirmation.mjs'
import { receivePersonal, collectPersonal, collectPending } from './personal-inbox.mjs'
import { randomUUID } from 'node:crypto'
import { personalThread, syncProfiles } from './profile-addresses.mjs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeFile, rm, readdir, readFile, realpath, lstat } from 'node:fs/promises'
import { environment, program, readService, run } from './system.mjs'
import { isTerminalSpace, requireThat, uuid } from './store.mjs'
import { custody } from './custody.mjs'

const sourceLabels={agents:'le répertoire',advisor:'les conseillers',delegate:'les modèles',usage:'les quotas',task:'les missions',
  questions:'les questions',journal:'le journal de l’agent'}
const seconds=()=>Math.floor(Date.now()/1000)
const list=v=>Array.isArray(v)?v:[]
const cut=(v,n=6000)=>typeof v==='string'?v.slice(0,n):''
// Les diagnostics techniques restent consultables dans les références du reçu.
// Le message affiché ne doit contenir ni trame brute ni identifiant de session.
const busyStation='Ce poste n’a pas répondu à temps à Bridget. Il est sans doute très chargé, ou Bridget y redémarre. Votre texte est conservé : réessayez dans un instant.'
const passing=new Set(['daemon_unreachable','daemon_protocol','permission_attestation_unavailable','origin_worker_unavailable','origin_proof_unavailable','catalogue_changed'])
// Le service joint au code un diagnostic privé. Ne reprendre que des motifs connus.
function routingProblem(detail){
  if(detail?.stage==='catalogue_selection'){
    const axes={machine_id:'la machine',engine:'le fournisseur',connection_id:'le compte',model:'le modèle',effort:'l’effort',tier:'la classe'}
    if(Object.hasOwn(axes,detail.blocking_axis))return 'Vérifiez '+axes[detail.blocking_axis]+' dans le sélecteur. Ce choix exclut toutes les possibilités pour cette demande.'
  }
  const reasons=list(detail?.reasons)
  if(reasons.length&&reasons.every(r=>r?.kind==='candidate'&&r.code===reasons[0].code)){
    const advice={
      workspace_busy:'Le dossier est occupé. Attendez la fin du travail en cours ou choisissez un dossier isolé.',
      workspace_dirty:'Le dossier contient des modifications. Vérifiez-les avant de poursuivre.',
      workspace_base_unavailable:'La version du projet demandée est absente du poste. Vérifiez la synchronisation du projet.',
      permissions_changed:'Les autorisations ont changé. Vérifiez les droits du projet avant de poursuivre.'
    }
    if(Object.hasOwn(advice,reasons[0].code))return advice[reasons[0].code]
  }
  return 'Bridget n’a pas pu démarrer cette mission. Le reçu ne donne pas la cause précise. Vérifiez le compte et la machine dans le sélecteur.'
}
// Le motif décrit cet appel. Le reçu décrit le sort de la demande, y compris
// si une première réponse a été perdue. Ne pas exposer le diagnostic brut.
function admissionState(message,code,request){
  if(!request||!code)return
  const rest=message.slice(code.length).trim()
  if(!rest.startsWith('{'))return
  if(rest.length>65536)return 'unknown'
  let detail
  try{detail=JSON.parse(rest)}catch{return 'unknown'}
  if(detail.task_id!=null||detail.tracked_task_id!=null)return 'unknown'
  if(!Object.hasOwn(detail,'admission'))return
  const a=detail.admission
  if(a?.request_id!==request||a.task_id!==null)return 'unknown'
  return ['refused','not_recorded'].includes(a.state)?a.state:'unknown'
}

export function bridgeProblem(message,code='') {
  const text=cut(message,2100).trim()
  const status=text.split(/[ :{]/,1)[0]
  if(status==='desktop_duration_origin_unconfirmed')return 'La durée du premier échange reste à vérifier. Aucune nouvelle consigne lancée. Conservez le texte et vérifiez le reçu du premier échange.'
  if(status==='desktop_duration_upgrade_required')return 'Mettez à jour le service pour reprendre ce fil sans limite automatique. Aucune nouvelle consigne lancée.'
  if(code==='invalid_arguments'&&text.startsWith('bridget_auto_delegate : le modèle ')&&text.includes(' est de classe S, la plus coûteuse en quota.')){
    return 'Aucun agent n’a démarré. Ce modèle consomme davantage de quota. Pour confirmer votre choix, cliquez sur son nom dans le sélecteur, puis sur « Récupérer le texte ».'
  }
  if(status==='routing_candidate_unavailable'||code==='routing_candidate_unavailable'){
    let detail
    if(typeof message==='string'&&message.length<=65536){
      try{detail=JSON.parse(message.slice(status.length).trim())}catch{}
    }
    return routingProblem(detail)
  }
  const known={
    task_unavailable:'Bridget ne retrouve pas cette mission pour ce bureau. Vérifiez le projet et la mission dans le journal avant toute intervention.',
    quota_exhausted:'Le quota est épuisé. Vérifiez les abonnements disponibles avant de poursuivre.',
    provider_quota_exhausted:'Quota épuisé. Consultez les comptes disponibles dans le sélecteur. Aucun autre compte n’a été demandé par le bureau.',
    delegation_grant_required:'Autorisation de déléguer absente. Ouvrez Répertoire Bridget puis Autorisations du bureau pour vérifier le dossier.',
    development_grant_required:'Autorisation de modifier absente. Choisissez Lecture ou ouvrez Répertoire Bridget puis Autorisations du bureau.',
    permission_not_inherited:'Cette mission dépasse les droits transmis. Vérifiez le dossier et les autorisations du bureau dans Répertoire Bridget.',
    permission_attestation_unavailable:'La vérification des droits a été interrompue. Vérifiez le reçu sans renvoyer la demande.',
    cwd_outside_parent_grant:'Ce dossier est hors du périmètre autorisé. Vérifiez la racine dans Répertoire Bridget puis Autorisations du bureau.',
    cwd_outside_parent_project:'Le dossier ne correspond pas au projet reconnu par Bridget. Vérifiez le projet avant tout envoi.',
    project_preparation_git_remote_missing:'Ce projet utilise Git sans adresse distante (origin). Bridget en a besoin pour reconnaître le projet. Aucun agent n’a démarré.',
    child_requests_reviewer_unsupported:'Bridget a refusé cette demande. Aucun agent n’a démarré.',
    stale_request:'La demande a changé. Actualisez le reçu avant de décider.',
    binding_transport_unavailable:'La liaison avec Bridget est interrompue. Vérifiez le reçu sans renvoyer le message.',
    native_child_primary_absent:'L’agent cible se reconnecte après une coupure du service et n’est pas revenu à temps. Vérifiez son état avant de renvoyer votre message.',
    native_child_not_live:'La liaison avec l’agent cible n’est pas encore rétablie. Vérifiez son état avant de renvoyer votre message.',
    native_sender_primary_absent:'La liaison du bureau avec Bridget s’est interrompue pendant l’envoi. Vérifiez le reçu avant de renvoyer votre message.',
    native_sender_not_live:'La liaison du bureau avec Bridget n’était pas encore prête. Vérifiez le reçu avant de renvoyer votre message.',
    native_sender_instance_changed:'La session du bureau a changé pendant l’envoi. Actualisez la conversation et vérifiez le reçu avant de renvoyer.',
    native_mission_invalid:'La remise du message à l’agent a été refusée par sécurité (agent en cours de reconnexion ou session modifiée). Votre texte est conservé ; vérifiez la conversation avant de renvoyer.',
    remote_execution_ended:'Le processus de l’agent s’est arrêté avant la fin de sa réponse (par exemple après un redémarrage du poste ou du service). Le travail déjà écrit dans le dossier est conservé.'
  }
  for(const key of [status,code])if(Object.hasOwn(known,key))return known[key]
  if(!text||/[{[]["{[]|\b[a-z]+_[a-z_]+\b|\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/i.test(text))
    return 'Bridget n’a pas confirmé cette opération. Consultez le reçu et le journal avant de poursuivre.'
  return text
}
export const localHost=hostname().split('.')[0]
const axes={engine:'engine',machine:'machine_id',account:'connection_id',model:'model',effort:'effort',service:'service_tier'}

// Le relevé inclut des sous-plafonds indépendants. N'afficher pour un modèle
// que les fenêtres qui le concernent. La décision de placement reste au daemon.
function relevantWindow(engine,model,window){
  const key=String(window.window||'').toLowerCase()
  const pool=String(window.pool||'').toLowerCase()
  if(engine==='antigravity'){
    if(key.startsWith('gemini')||pool.includes('gemini'))return /gemini/i.test(model)
    if(key.startsWith('3p')||/claude|gpt|3p/.test(pool))return !/gemini/i.test(model)
  }
  if(engine==='claude'){
    if(key.includes('fable')||key==='seven_day_overage_included'||pool==='fable')return /fable/i.test(model)
    if(key==='seven_day_opus'||pool==='opus')return /opus/i.test(model)
    if(key==='seven_day_sonnet'||pool==='sonnet')return /sonnet/i.test(model)
  }
  return true
}

const quotaTime=value=>Number.isSafeInteger(value)&&value>0&&value<=253402300799?value:null

// Les deux vues lisent le même relevé. Seuls les faits numériques du quota
// et la date renseignée du forfait doivent sortir de la lecture privée.
export function quotaRenewal(data,sub){
  if(!sub)return null
  const key=sub.account_email||sub.account_id||sub.id
  if(!key)return null
  const matches=list(data?.arbitrage).filter(pool=>pool.engine===sub.engine)
    .flatMap(pool=>list(pool.ranking)).filter(r=>r.account_key===key)
  const first=matches[0]
  const at=quotaTime(first?.renewal_at)
  if(!at||!matches.every(row=>row.renewal_at===at&&row.subscription_cancelled===first.subscription_cancelled))return null
  return {at,cancelled:first.subscription_cancelled===true}
}

function quotaDuration(window){
  const key=String(window||'').toLowerCase()
  if(/^(gemini|3p)-5h$|^five_hour$|^(primary|secondary)\/300m$/.test(key))return 18000
  if(/^(gemini|3p)-weekly$|^seven_day(?:_\w+)?$|^(primary|secondary)\/10080m$/.test(key))return 604800
  return 0
}

export function quotaWindows(sub,engine,model,usage){
  const windows=list(sub?.windows).flatMap((w,i)=>{
    const blocked=['rejected','rate_limit_reached'].includes(w.status)
    const percent=Number.isFinite(w.remaining_percent)&&w.remaining_percent>=0&&w.remaining_percent<=100?w.remaining_percent:null
    // Même cas de relevé invalide que dans usage_quotas::is_corrupted_unknown_allowed.
    const passed=w.status==='reset_elapsed'
    if(!blocked&&!passed&&(percent===null||w.window==='unknown'&&percent<=0))return []
    const name=cut(w.label,60).trim()
    const label=!name||/^unknown$/i.test(name)?'Période non précisée':name
    const resets=quotaTime(w.resets_at)
    const matches=sub.id&&w.window?list(usage?.trajectories).filter(t=>t.engine===engine&&
      t.subscription_id===sub.id&&t.window===w.window&&quotaTime(t.resets_at)===resets&&t.remaining_percent===percent):[]
    const track=matches.length===1?matches[0]:null
    const rate=track?.rate_recent_pct_per_h
    return [{i,label,percent:passed?null:percent,resets,blocked:blocked&&!passed,
      passed,observed:quotaTime(w.observed_at??sub.observed_at),duration:quotaDuration(w.window),
      recentRate:Number.isFinite(rate)&&rate>=0&&rate<=400?rate:null,
      projectionAt:track?quotaTime(usage.generated_at):null}]
  })
  // Une fenêtre principale et une secondaire peuvent toutes deux durer sept jours.
  for(const win of windows){
    const peers=windows.filter(v=>v.label===win.label)
    if(peers.length<2)continue
    for(const [index,v] of peers.entries()){
      const type=String(sub.windows[v.i].window||'').split('/')[0]
      const name=type==='primary'?'principale':type==='secondary'?'secondaire':'n° '+(index+1)
      v.label+=' · '+name
    }
  }
  return model?windows.filter(w=>relevantWindow(engine,model,sub.windows[w.i])):windows
}
// Le classement vient du service. Le bureau n'en reproduit pas le calcul.
// Les clés d'arbitrage peuvent être des courriels et restent ici.
function recommended(usage,engine,model,machine,account){
  const pool=engine==='antigravity'?(/claude|sonnet|opus|haiku|gpt|o3|o4/i.test(model)?'3p':'gemini'):
    engine==='claude'&&/fable/i.test(model)?'fable':'default'
  const matches=list(usage?.arbitrage).filter(r=>r.engine===engine&&r.pool===pool)
  const d=matches[0]
  if(matches.length!==1||d.mode!=='auto'||!d.recommended_account_key)return false
  const winner=list(d.ranking).filter(r=>r.is_recommended)
  const r=winner[0]
  return winner.length===1&&r.account_key===d.recommended_account_key&&r.eligible===true&&r.enabled===true&&r.logged_in===true&&
    list(r.connection_ids).includes(account)&&list(r.machines).includes(machine)
}
export function catalogue(raw,usage={}) {
  const subscriptions=list(usage?.subscriptions)
  const entries=list(raw.connection_catalogues)
  const rows=list(raw.options).map(option=>{
    const {machine_id:machine,connection_id:account,engine,model}=option
    if(!machine||!account||!model||!engine)return null
    const source=entries.find(x=>x.engine===engine && x.machine_id===machine && x.connection_id===account)
    const cap=list(source?.models).find(x=>x.model===model)
    const matching=subscriptions.filter(s=>s.engine===engine && list(s.connection_ids).includes(account) &&
      (s.machine_id===machine || list(s.machines).includes(machine)))
    const sub=matching.length===1?matching[0]:null
    const observed=sub?.observed_at
    const at=seconds()
    const expires=observed?observed+(usage.cache_ttl_secs||300):0
    const old=!observed||at>=expires||sub?.source_state!=='live_probe'
    const windows=quotaWindows(sub,engine,model,usage)
    // Valable uniquement dans cette réponse. Ne pas exposer l'identité privée
    // ou l'adresse du titulaire pour regrouper ses connexions.
    const quotaGroup=sub?subscriptions.indexOf(sub)+1:null
    const activeWindows=windows.filter(w=>!w.passed)
    const validUntil=activeWindows.reduce((expiry,w)=>w.resets?Math.min(expiry,w.resets):expiry,expires)
    const stale=old||validUntil<=at
    const hasCredits=!old&&engine==='codex'&&(sub?.credits_unlimited===true||
      (Number.isFinite(Number(sub?.credits_balance))&&Number(sub.credits_balance)>0))
    const empty=!old&&windows.some(w=>(w.blocked||w.percent===0) && (!w.resets||w.resets>at))
    const renewal=quotaRenewal(usage,sub)
    // Une date de fin déclarée peut précéder un nouveau relevé valide pour ce modèle.
    // Les refus explicites de la connexion restent prioritaires.
    const elapsed=renewal?.cancelled===true&&renewal.at<=at
    const confirmed=elapsed&&!stale&&sub?.logged_in===true&&observed>renewal.at&&observed<=at&&
      (hasCredits||(!empty&&activeWindows.some(w=>w.percent>0&&w.observed>renewal.at&&w.observed<=at)))
    const ended=elapsed&&!confirmed
    const disabled=ended||option.enabled===false||['disabled','unavailable','sign_in_required','definition_changed','machine_disabled','connection_disabled'].includes(source?.status)||source?.auth==='reported_absent'||
      Boolean(sub?.logged_in===false)
    const label=cut(sub?.account_label,100)
    return {account,model,engine,machine,tier:option.tier,here:machine===localHost,quotaGroup,usageUnavailable:usage===null,efforts:list(option.supported_efforts),defaultEffort:option.default_effort,
      services:list(cap?.authorized_service_tiers),
      serviceUntil:source?.auth==='reported_present'&&Number.isFinite(source.age_secs)&&Number.isFinite(source.ttl_secs)?
        at+source.ttl_secs-source.age_secs:0,disabled,observed,stale,windows,
      label:label && !label.includes('@')?label:account.replace(/^account-/,''),
      renewal,ended,observationsStale:old,ttl:usage?.cache_ttl_secs||300,
      exhausted:empty&&!hasCredits,hasCredits,empty,
      recommended:!!sub&&!disabled&&!stale&&recommended(usage,engine,model,machine,account),
      fresh:source?.auth==='reported_present' && source.age_secs<=source.ttl_secs,validUntil}
  })
  return rows.filter(Boolean)
}

export const projectRoots=p=>[p.root,p.common,p.common?.replace(/\/\.git$/,'')].filter(Boolean)

export function projectAgents(entries,roots,host,all=false) {
  const unique=new Map()
  for(const a of list(entries)){
    if(!uuid(a.agent_id)||['desktop','operator'].includes(a.agent_type))continue
    // Ne jamais choisir arbitrairement entre deux annonces contradictoires.
    const {root,host:projectHost}=a.communication_project||{}
    if(!root||!projectHost)continue
    const external=!roots.includes(root)||projectHost!==host
    unique.set(a.agent_id,unique.has(a.agent_id)?null:{
      address:a.agent_id,name:cut(a.display_name,160)||'Agent sans nom',host:a.host,
      type:a.agent_type,model:a.model,effort:a.effort,state:a.state,persistent:a.persistent,transport:a.transport,
      root,projectHost,external})
  }
  return [...unique.values()].filter(a=>a&&(all||!a.external))
}

// Le relevé du service est global. On ne garde que les filiations prouvées
// par une mission de ce projet ou par une adresse encore dans son répertoire.
const dayLong=24*60*60
export function childLinks(rows,contacts,jobs,directory) {
  const members=new Map(directory.map(a=>[a.address,a]))
  const known=new Set(jobs.map(j=>j.task))
  const result=[]
  for(const row of rows){
    if(!uuid(row.owner)||!uuid(row.child)||!uuid(row.task_id)||row.child===row.owner)continue
    const ended={result_available:'finished',failed:'failed',cancelled:'cancelled'}[row.state]
    if(known.has(row.task_id)||ended&&!(row.age_secs<dayLong))continue
    const parents=row.parent_task_id?jobs.filter(j=>j.task===row.parent_task_id&&j.child===row.owner):[]
    const parent=parents.map(j=>j.owner)
    const linked=members.has(row.owner)?contacts.filter(a=>a.address===row.owner).map(c=>c.id):[]
    const candidates=[...new Set(parent.length?parent:linked)]
    if(candidates.length!==1)continue
    const member=members.get(row.child)
    const saved=member?null:contacts.find(a=>a.address===row.child)
    const phase=ended||({queued:'accepted',admitted:'accepted',starting:'accepted',mission_pending:'accepted',running:'working',working:'working',
      waiting_for_children:'working',suspended:'paused',quota_wait:'paused'})[row.state]||'unknown'
    result.push({agent:candidates[0],by:parents.length===1?parents[0].by:undefined,id:row.task_id,address:member?.address,linked:saved?.id,phase,waitingForChildren:row.state==='waiting_for_children',ended:!!ended,name:member?.name||saved?.name||'Mission de l’agent',
      ...(Number.isSafeInteger(row.age_secs)&&row.age_secs>=0?{created:Date.now()-row.age_secs*1000}:{}),
      machine:member?.host,model:member?.model,...(row.started_at?{started:journalTime(row.started_at)}:{}),age:row.age_secs,deadline:row.deadline_in_secs})
    known.add(row.task_id)
  }
  return result
}

function matchingModels(options,models){
  const filters=Object.keys(axes).filter(k=>options[k])
  const matching=models.filter(m=>filters.every(k=>k==='effort'?m.efforts?.includes(options.effort):
    k==='service'?m.services?.includes(options.service)&&serviceAvailable(m):m[k]===options[k]))
  const ready=matching.filter(m=>!m.disabled&&!m.exhausted&&!m.ended)
  return {filters,matching,ready}
}

// Les numéros de groupe ne valent que pour un catalogue. Le reçu conserve
// uniquement les axes du choix, revérifiés dans le catalogue suivant.
export function quotaRoute(options,models,source,head,selected=null){
  const {engine,model,machine,base,workspace,pieceHost}=source
  if(!engine||!model||!machine||options.account||base!==head||workspace==='worktree'&&!base)return null
  const origin=models.filter(m=>m.engine===engine&&m.model===model&&m.machine===machine)
  const tier=origin[0]?.tier
  const samePremium=source.confirmedModel===model&&options.model===model
  if(!['A','B','C','S'].includes(tier)||tier==='S'&&!samePremium||origin.some(m=>m.tier!==tier))return null
  const at=seconds()
  const empty=origin.filter(m=>m.empty&&!m.stale&&m.quotaGroup&&m.validUntil>at)
  // Le quota peut se renouveler entre la mise en attente et la lecture du
  // catalogue. Ne pas arrêter cette session sur la seule foi de l'ancien reçu.
  if(!selected&&!empty.length)return null
  const {ready}=matchingModels(options,models)
  const choices=ready.filter(m=>{
    if(m.tier!==tier||!m.account||!m.machine||!m.model||!m.engine||
      (tier==='S'||/opus|fable|astra/i.test(m.model))&&(!samePremium||m.engine!==engine||m.model!==model)||
      !m.fresh||m.stale||!(m.validUntil>at&&m.serviceUntil>at&&m.observed<=at)||!m.recommended||!m.quotaGroup||m.empty||
      !m.windows?.some(w=>!w.passed&&!w.blocked&&w.percent>0&&w.observed&&w.observed<=at&&(!w.resets||w.resets>at)))return false
    if(selected&&['machine','account','engine','model','tier'].some(k=>selected[k]!==m[k]))return false
    if(m.machine!==machine&&(!head||options.workspace==='shared'||workspace==='shared'&&options.access==='edit'))return false
    if(pieceHost&&pieceHost!==m.machine)return false
    if(m.engine!==engine)return !options.engine&&!options.model
    // Le service ne publie pas l’identité du titulaire dans le reçu.
    // Exiger une autre enveloppe de quota, même sur un poste différent.
    return empty.length&&empty.every(o=>o.quotaGroup!==m.quotaGroup&&o.account!==m.account)
  })
  const order=m=>4*Number(m.engine!==engine)+2*Number(m.model!==model)+Number(m.machine!==machine)
  const next=choices.sort((a,b)=>order(a)-order(b))[0]
  return next?{engine:next.engine,model:next.model,account:next.account,machine:next.machine,tier}:null
}

// La préparation des pièces et celle du départ utilisent la même combinaison.
// Le maître conserve le dernier mot sur la disponibilité réelle.
export function deliveryPlan(options,models,head,{original,paired,attachment,resume,pieceHost}){
  const {matching,ready,filters}=matchingModels(options,models)
  const here=ready.some(m=>m.machine===localHost)
  const modelUnavailable=Boolean(resume&&original&&
    (filters.length||attachment||matching.some(m=>m.machine===original))&&
    !ready.some(m=>m.machine===original))
  const receives=machine=>machine===localHost||!attachment||paired?.(machine)===true
  const unpaired=Boolean(original&&!receives(original))
  const blocked=modelUnavailable||unpaired
  const hosts=new Set(ready.filter(m=>m.machine&&m.machine!==localHost&&receives(m.machine)).map(m=>m.machine))
  const remote=head&&options.workspace!=='shared'&&hosts.size===1?[...hosts][0]:null
  // Une copie déjà remise fixe le poste, même si d’autres sont devenus disponibles.
  // La reprise vérifie encore le catalogue, le projet et l’association du poste.
  let destination=options.machine?(ready.length&&receives(options.machine)?options.machine:null):(here?localHost:remote)
  if(attachment&&pieceHost&&!options.machine){
    const eligible=pieceHost===localHost?here:head&&options.workspace!=='shared'&&hosts.has(pieceHost)
    destination=eligible?pieceHost:null
  }
  return {blocked,modelUnavailable,unpaired,destination}
}

export function missionArgs({root,text,head,key,lifetime,resumeHost,interactive=true},options,models,policy={}) {
  const access=options.access||'read'
  requireThat(access==='read'||(access==='edit'&&!policy.readOnly),'Ce niveau d’accès n’est pas autorisé pour le projet.')
  const localRequired=access==='edit'&&!options.machine&&!resumeHost&&(options.workspace==='shared'||!head)
  const requiredHost=resumeHost||(localRequired?localHost:null)
  const {filters,matching,ready}=matchingModels(options,models)
  const inScope=m=>!requiredHost||m.machine===requiredHost
  const required=matching.filter(inScope)
  const candidates=ready.filter(inScope)
  requireThat(!required.length||!required.every(m=>m.ended),
    'L’abonnement pour ce choix est arrivé à échéance. Choisissez un compte actif ou vérifiez la date de fin dans Consommation. Votre texte reste dans le brouillon.')
  const constrained=filters.length||localRequired||resumeHost
  if(constrained&&!candidates.length){
    requireThat(!required.some(m=>m.exhausted&&!m.ended),'Quota épuisé pour ce choix. Choisissez un autre compte ou attendez le renouvellement. Votre brouillon est conservé.')
    requireThat(!['priority','fast'].includes(options.service),'Fast est indisponible pour ce choix. Sélectionnez Standard ou un autre compte compatible. Votre brouillon est conservé.')
    requireThat(!filters.length&&(!models.length||resumeHost&&!required.length),'Aucune combinaison disponible pour cette machine, ce compte et ce modèle.')
  }
  // Un choix de profil, de fil ou ponctuel vaut aussi après réveil.
  // Une machine imposée sans modèle ne choisit jamais la classe coûteuse.
  const costly=options.model&&(/opus|fable|astra/i.test(options.model)||candidates.some(m=>m.tier==='S'))
  const confirmed=Boolean(options.model&&(interactive||options.reason===manualModel))
  if(costly&&!confirmed)throw Error('Ce modèle consomme davantage de quota. Confirmez son nom dans le sélecteur. Votre brouillon est conservé.')
  // Comme un agent ouvert dans le projet : même dossier, donc même poste. Ailleurs,
  // ou pour une copie demandée, le travail se fait dans un dossier Git isolé.
  const here=access==='edit'&&!resumeHost&&!options.machine&&options.workspace!=='worktree'&&candidates.some(m=>m.machine===localHost)
  if(here){
    const why=String(options.reason||'').trim()
    const folder='Travail dans le dossier de cette conversation.'
    options={...options,machine:localHost,reason:why.length<12?folder:why.length+1+folder.length<=240?why+' '+folder:why}
  }
  const strategy=options.workspace||(head&&access==='edit'&&!here?'worktree':'shared')
  requireThat(['shared','worktree'].includes(strategy) && (strategy==='shared'||head),'Un dossier de travail isolé exige un dépôt Git avec un commit.')
  const args={request_id:key,task:text,cwd:root,posture:access==='edit'?'development':'discovery',
    workspace:{strategy},quota_fallback_authorized:false,
    resume_on_limit:options.resume??lifetime==='persistent',reply_timeout:0}
  if(head)args.expected_base_commit=head
  if(lifetime==='persistent')args.keep_alive_secs=1800
  for(const k of Object.keys(axes).filter(k=>options[k]))args[axes[k]]=options[k]
  if(options.machine||options.model){
    const reason=String(options.reason||'').trim()
    if(options.machine)requireThat(reason.length>=12,'Précisez la raison du choix de machine en au moins douze caractères.')
    const pinReason=confirmed&&!options.machine&&reason.length<12?'Conserver le modèle choisi pour cette conversation.':reason
    if(pinReason&&(options.machine||confirmed)) {
      requireThat(pinReason.length>=12 && pinReason.length<=240,'La justification doit tenir entre 12 et 240 caractères.')
      args.pin={reason:pinReason,strict:true}
      if(options.machine)args.pin.machine_id=options.machine
      if(confirmed)args.pin.model=options.model
    }
  }
  checkTransport(text)
  return args
}

function missionText(body){
  // La page du journal est déjà bornée. Un second découpage en unités UTF-16
  // perdait la fin et pouvait laisser un caractère incomplet.
  if(typeof body!=='string')return ''
  const mark='\n\nMission Bridget :\n'
  const start=body.indexOf(mark)
  if(start<0)return body
  const text=body.slice(start+mark.length)
  const footer='\n\nExécute la mission ci-dessus'
  const end=text.lastIndexOf(footer)
  if(end<0)return text
  const rest=text.slice(end+footer.length)
  return rest===''||rest.startsWith(' dans ce tour, dans les limites de ton mandat')?text.slice(0,end):text
}
// L'absence de référence de message est volontairement traitée comme une absence de preuve.
export function publicEvents(entries,ref,rounds) {
  if(!ref)return []
  const events=[]
  for(const entry of list(entries)){
    if(entry.message_id!==ref&&!rounds?.includes(entry.message_id))continue
    const p=entry.payload||{}
    if(p.private||p.expired)continue
    const time=journalTime(entry.ts)
    const kind=entry.event==='update'?p.kind:entry.event
    let type,text,output,input
    const raw=value=>typeof value==='string'?value:''
    if(rounds&&kind==='turn_start'&&entry.message_id!==rounds[0]){
      type='question';text=missionText(raw(p.body))
    }else if(['text','commentary','progress','assistant_message','assistant'].includes(kind)) {
      type='note';text=raw(p.content??p.text)
    }else if(kind==='plan'||kind==='approval'){
      type='tool';text=raw(p.text||p.title||p.content)||(kind==='plan'?'Plan de travail':'Demande d’autorisation')
      output=raw(p.description||p.output)
    }else if(['tool','tool_call','tool_result','command','command_execution'].includes(kind)){
      type='tool';text=raw(p.text||p.title||p.command||p.name||p.tool_type||p.content||'Outil')
      input=raw(p.input??p.command)
      output=raw(p.output??p.result??p.output_tail??p.description)
    }else if(['file','file_change','file_edit','artifact'].includes(kind)){
      type='file';text=raw(p.text||p.path||p.title||p.content)
      output=raw(p.diff??p.output)
    }else if(kind==='refusal'&&p.text){
      type='note';text='Action refusée · '+raw(p.text)
    }else continue
    const {step,caption}=entry.event==='update'?publicActivity(p):{}
    if(caption){
      if(!input&&p.name==='run_command'&&text!==caption&&text!==p.name)input=scanSecrets(text).text
      text=caption
    }
    if(step!==undefined){
      text='Mise à jour du plan'
      if(step)output=step
    }
    if(!text)continue
    const last=events.at(-1)
    if(type==='note'&&kind==='text'&&last?.kind==='text'){
      last.text+=text
    }else events.push({type,kind,text,input,output,...(step!==undefined?{step}:{}),seq:entry.seq,time,failed:p.state==='failed'||['failed','declined'].includes(p.status),
      partial:!!(p.output_omitted||p.details_truncated||p.output_tail&&!p.output)})
  }
  return events
}

export function taskProgress(v) {
  const pending=list(v.pending_requests)
  const state=v.status||v.work_state
  let phase='accepted'
  const waiting=state==='waiting_for_children'||v.work_state==='waiting_for_children'
  const incomplete=state==='result_available'&&!v.result&&(v.summary_truncated||v.result_bytes>0&&!v.summary)
  if(waiting||incomplete)phase='working'
  else if(['result_available','completed','succeeded'].includes(state))phase='finished'
  else if(['refused','rejected'].includes(state))phase='refused'
  else if(['failed','failure','expired','error','timeout','timed_out'].includes(state))phase='failed'
  else if(['cancelled','canceled'].includes(state))phase='cancelled'
  else if(pending.length)phase='decision'
  else if(v.quota_wait||v.suspended||['suspended','quota_wait','paused'].includes(state))phase='paused'
  else if(['working','running','started','in_progress'].includes(state))phase='working'
  else if(!v.task_id&&['outcome_unknown','in_flight'].includes(state))phase='unknown'
  const f=v.factual_summary||{}
  const details={pending,human:[],attentionWarning:'',recent:list(v.recent_requests).slice(0,10),round:v.round,protocol:f.protocol,available:v.continuable===true,engine:f.agent_type||v.agent_type,
    model:f.model||v.model,effort:f.effort||v.effort,machine:f.machine_id||v.machine_id,
    receipt:state,summary:cut(v.summary,1200),reason:cut(v.error?.message||v.error||v.detail?.message||v.detail||v.reason||v.message,1600),
    quota:cut(v.quota_wait?.message||v.quota_wait?.reason,450),quotaWait:Boolean(v.quota_wait),resumesAt:Number(v.quota_wait?.resumes_at)||0,fallback:f.fallback?.used===true,
    lines:list(f.lines).map(l=>cut(l,400)),duration:f.duration_secs}
  if(v.quota_wait){
    details.quotaPhase=v.quota_wait.phase
    details.quotaRound=v.quota_wait.round
  }
  if(phase==='cancelled'){
    details.stopConfirmed=f.stop_confirmed===true
    details.cleanBase=f.git?.report_status==='observed'&&f.git.uncommitted_changes===false&&
      f.git.base_commit===f.git.head_commit?f.git.base_commit:null
  }
  const rule=v.work_duration_rule,threshold=rule?.choice?.value
  details.durationWarning=phase==='working'&&!waiting&&!incomplete&&rule?.choice?.mode==='warn'&&
    typeof rule.warning==='string'&&rule.warning.trim()&&Number.isSafeInteger(threshold)&&threshold>0?threshold:null
  if(phase==='refused'&&v.code==='routing_candidate_unavailable'){
    details.code=v.code
    details.reason=routingProblem(v.detail)
  }else if(v.error_message||details.reason)details.reason=bridgeProblem(v.error_message||details.reason,v.error?.code)
  if(v.quota_switch_report?.kind)details.switched=v.quota_switch_report.kind
  details.waiting=waiting
  if(typeof v.session_resumed==='boolean')details.resumed=v.session_resumed
  if(phase==='failed'&&/^resume_session_missing\b/.test(String(v.error?.code||v.error||'')))details.lostMemory=true
  if(waiting&&state!=='waiting_for_children')details.reason='Bridget vérifie encore les sous-agents ou le dossier de travail.'
  if(incomplete)details.reason='Le reçu est disponible. La réponse intégrale reste à récupérer.'
  const body=phase==='finished'?(typeof v.result==='string'?v.result:typeof v.result?.text==='string'?v.result.text:cut(v.summary,260000)):undefined
  return {phase,task:v.task_id,remoteId:v.message_id,child:v.child_agent_id,details,body,meta:{partial:!v.result&&Boolean(v.summary_truncated)}}
}

export function respondArgs(job,id,decision,answer){
  const request=list(job.details.pending).find(x=>x.request_id===id)
  requireThat(request && request.verdict==='parent','Cette demande nécessite une décision humaine dans son canal d’origine.')
  const choices=request.offered||request.decisions||request.offered_decisions
  requireThat(choices?list(choices).includes(decision):decision==='decline','Cette décision n’est plus proposée.')
  const args={task_id:job.task,request_id:id,decision}
  if(decision==='accept' && answer)args.answer=answer
  return args
}

// L’exception d’une liaison fermée peut être partagée avec d’autres appels
// déjà écrits. Marquer une copie, uniquement avant la remise à stdin.
const notWritten=error=>Object.assign(Error(error.message,{cause:error}),{notWritten:true})
const startFailure='Impossible de démarrer la liaison sur ce poste. Vérifiez le programme de liaison et le dossier du projet. Aucune commande transmise.'
class Link {
  constructor(binary,project,store,onIncoming,onDeferred,env,onMail) {
    this.project=project
    this.waiters=new Map()
    this.id=0
    this.closed=false
    const saved=store.pref('owner:'+project.identity,null)
    // Un refus synchrone doit précéder l’inscription dans les liaisons ouvertes.
    let child
    try{child=this.child=spawn(binary,[],{cwd:project.root,env,stdio:'pipe'})}
    catch{throw Error(startFailure)}
    // La fin de stdin demande la fermeture. Seule la fin du processus
    // atteste que son verrou d'identité ne lui appartient plus.
    this.exited=new Promise(resolve=>child.once('close',resolve))
    let finishProject
    this.projectChecked=new Promise(resolve=>{finishProject=resolve})
    this.ready=new Promise((resolve,reject)=>{
      const startup=setTimeout(()=>{reject(Error('Bridget ne répond pas. Vérifiez la liaison.'));this.close()},18000)
      let diagnostic='',reported=false
      const closed=()=>{
        clearTimeout(startup)
        const err=Error(diagnostic||'Liaison Bridget fermée. Vérifiez le reçu sans renvoyer la demande.')
        this.closed=true
        finishProject(false)
        reject(err)
        for(const caller of this.waiters.values())caller.reject(err)
        this.waiters.clear()
      }
      child.stderr.setEncoding('utf8')
      child.stderr.on('data',s=>{diagnostic=(diagnostic+s).slice(-600).trim()})
      child.once('error',()=>{
        // Un échec après création du processus ne prouve rien sur la remise.
        if(child.pid===undefined)diagnostic=startFailure
        closed()
      })
      child.once('close',closed)
      child.stdin.on('error',closed)
      child.stderr.on('error',closed)
      const frames=createInterface({input:child.stdout})
      frames.on('error',()=>{frames.close();this.close();closed()})
      frames.on('line',line=>{
        try{
          const frame=JSON.parse(line)
          if(frame.ready) {
            requireThat(uuid(frame.ready)&&(!saved||saved===frame.ready),'Identité inattendue. Vérifiez le profil du projet.')
            clearTimeout(startup)
            this.address=frame.ready
            store.setPref('owner:'+project.identity,this.address)
            this.longMessage=frame.longMessageV1===true
            this.checksProject=frame.projectCheck===true
            if(!this.checksProject)finishProject(false)
            resolve(this.address)
          }else if(typeof frame.projectChecked==='boolean'){
            // Le maître peut obtenir la preuve à un battement ultérieur.
            this.limitScope=frame.projectChecked&&typeof frame.limitScope==='string'&&/^[a-f0-9]{64}$/.test(frame.limitScope)?frame.limitScope:null
            this.projectChecked=Promise.resolve(frame.projectChecked)
            finishProject(frame.projectChecked)
            if(frame.projectChecked&&frame.personalInbox===true)onMail()
          }else if(frame.personalInbox===true){
            onMail()
          }else if(frame.incoming) {
            const id=frame.incoming.id
            requireThat(typeof id==='string'&&id.length>0,'Réception sans référence.')
            try{onIncoming(project,frame.incoming)}
            catch{
              // Garder le retour dans la boîte native. Le reste de la page
              // peut avancer sans jamais acquitter ce qui n’a pas été écrit.
              this.write({id:0,action:'deferred',args:{id}})
              if(!reported){reported=true;onDeferred()}
              return
            }
            this.write({id:0,action:'consumed',args:{id}})
          }else{
            const cb=this.waiters.get(frame.id)
            if(!cb)return
            this.waiters.delete(frame.id)
            if(frame.error){
              const refusal=frame.code==='native_delegation_refused'?cut(frame.error,140).trim().split(/[ :{]/,1)[0]:undefined
              const admission=admissionState(frame.error,refusal,cb.request)
              cb.reject(Object.assign(Error(bridgeProblem(frame.error,frame.code)),{code:frame.code,refusal,admission}))
            }else cb.resolve(frame.data)
          }
        }catch(e){diagnostic=e.message;this.close()}
      })
      child.stdin.write((saved?'!':'')+project.identity+'\n')
    })
  }
  write(req){
    requireThat(!this.closed && this.child.stdin.writable,'Session Bridget interrompue.')
    const line=JSON.stringify(req)+'\n'
    const extended=this.longMessage&&req.action==='bridget_send'&&req.args?.reply_timeout===0
    requireThat(Buffer.byteLength(line)<=(extended?1024:384)*1024,
      'Le message encodé dépasse la capacité de cette liaison. Aucun envoi effectué. Vérifiez la version du poste.')
    this.child.stdin.write(line)
  }
  async checkProject(action){
    let timer
    try{
      const checked=await Promise.race([this.projectChecked,
        new Promise(resolve=>{timer=setTimeout(()=>resolve(null),10000)})])
      if(action==='desktop_limits_read')
        requireThat(checked===true&&this.limitScope&&!this.closed,'Vérifiez la version de la liaison et le projet. Le projet reste à vérifier. Aucune limite confirmée.')
      else if(action==='desktop_address')
        requireThat(checked&&!this.closed,'Le projet de cette liaison reste à vérifier. Aucune demande d’adresse transmise.')
      else if(action==='desktop_release_idle')
        requireThat(checked&&!this.closed,'Le projet reste à vérifier. La session précédente reste ouverte.')
      else if(action==='piece')
        requireThat((checked===true||!this.checksProject)&&!this.closed,'La liaison ne confirme pas encore le projet. La pièce reste dans le fil.')
      else requireThat(checked!==null&&!this.closed,'La liaison n’a pas fini de vérifier le projet. Aucun message transmis.')
    }finally{clearTimeout(timer)}
  }
  async call(action,args,beforeWrite,timeout=65000) {
    // Une politique peut changer pendant le raccordement. Dernière lecture
    // synchrone avant écriture, sans sérialiser le contrôle avec les données.
    try{
      await this.ready
      // La liaison est utilisable pour lire les reçus avant le résultat du
      // contrôle du projet. Un premier envoi ne doit pas devancer ce résultat.
      // Un ancien relais sans annonce de contrôle conserve son contrat.
      if(action==='desktop_address'||action==='desktop_limits_read'||action==='desktop_release_idle'||action==='bridget_send')await this.checkProject(action)
      beforeWrite?.()
    }catch(e){throw notWritten(e)}
    const id=++this.id
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        this.waiters.delete(id)
        reject(Error('Délai de réponse dépassé. La demande peut avoir été admise. Vérifiez son reçu.'))
      },timeout)
      const request=action==='bridget_auto_delegate'?args.request_id:null
      this.waiters.set(id,{request,resolve:v=>{clearTimeout(timer);resolve(v)},reject:e=>{clearTimeout(timer);reject(e)}})
      try{this.write({action,id,args})}catch(e){this.waiters.get(id)?.reject(notWritten(e));this.waiters.delete(id)}
    })
  }
  close(){
    if(this.child.stdin.writable)this.child.stdin.end()
    this.closed=true
  }
}

async function releaseLinks(links){
  for(const link of links)link.close()
  let timer
  try{
    return await Promise.race([
      Promise.all(links.map(link=>link.exited)).then(()=>true),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(false),10000)})
    ])
  }finally{clearTimeout(timer)}
}

export function enabled(store,p,kind) {
  return (p.settings[kind]??store.pref('prefs')[kind]??false)===true
}

function archivePage(archive,task,address,from){
  requireThat(archive?.task_id,'Le service ne fournit pas le journal demandé.')
  const {journal,owner,agent,message_id:ref,references=[ref]}=archive
  requireThat(archive.task_id===task.task_id&&owner===task.owner&&agent===address&&ref&&Array.isArray(references)&&references.at(-1)===ref&&
    (journal===null||journal?.agent===address&&journal.task_id===task.task_id&&Array.isArray(journal.entries)),
    'Ce journal ne correspond plus à la mission sélectionnée.')
  const next=journal?.next_seq
  const notices=list(journal?.notices)
  const more=Number.isSafeInteger(next)&&next>from&&notices.some(n=>String(n).startsWith('excerpt_limit:'))
  return {archived:true,question:archive.question,questionTime:journalTime(archive.started),
    answer:archive.answer,answerTime:journalTime(archive.ended),events:publicEvents(journal?.entries,ref,references),next,more,
    partial:!journal||archive.round>references.length||(!more&&!journal.complete)||notices.some(n=>!String(n).startsWith('excerpt_limit:'))}
}

// Le relais lit les reçus et les limites sur un seul lecteur. Garder les
// lectures en attente ici permet de donner la main à un geste avant le
// prochain rafraîchissement. Les écritures ne passent jamais par cette file.
const readers=new WeakMap()
async function readInOrder(link,urgent,read){
  let queue=readers.get(link)
  if(queue){
    const busy=()=>Object.assign(Error(urgent?
      'Le poste ne répond pas à temps pour cette vérification. Vérifiez le fil avant de poursuivre.':
      'Suivi momentanément différé.'),{code:'desktop_read_busy'})
    if(queue.filter(item=>item.urgent===urgent).length>=4)throw busy()
    await new Promise((resolve,reject)=>{
      const item={urgent,start:()=>{clearTimeout(timer);resolve()}}
      const timer=setTimeout(()=>{
        queue.splice(queue.indexOf(item),1)
        reject(busy())
      },urgent?12000:2000)
      const next=urgent?queue.findIndex(other=>!other.urgent):-1
      if(next<0)queue.push(item)
      else queue.splice(next,0,item)
    })
  }else{
    queue=[]
    readers.set(link,queue)
  }
  try{
    requireThat(!link.closed,'La liaison a changé. Vérifiez le fil avant de poursuivre.')
    return await read()
  }finally{
    if(queue.length)queue.shift().start()
    else readers.delete(link)
  }
}

export class Bridge {
  constructor({store,binary,cli,emit,env=environment(),cacheRoot}) {
    this.cacheRoot=cacheRoot
    this.store=store;this.binary=binary;this.cli=cli;this.emit=emit;this.env=env;this.links=new Map()
    this.activeRoots=new Map()
    this._rosterPending=null
    this._subagentsCache=new Map()
    this._subagentsPending=new Map()
    this.trackingChanges=new Map()
    this.addressSession=randomUUID()
    this.addressChanges=new Map()
    this.opening=new Map()
    this.cache=new Map()
  }
  assert(p) {
    requireThat(enabled(this.store,this.store.must('projects',p.id),'bridget'),'Activez Bridget pour ce projet dans les paramètres.')
    requireThat(uuid(p.identity),'Identité de projet absente. Rétablissez le profil.')
  }
  // Une ouverture de la page À propos ne crée pas de session.
  async runningBuild(p) {
    const link=this.links.get(p.identity)
    const valid=()=>!this.stopping&&link?.address&&!link.closed&&this.links.get(p.identity)===link&&
      link.project.id===p.id&&link.project.root===p.root
    if(!valid()||link.waiters.size||this.opening.has(p.identity))return null
    try{
      this.assert(p)
      const info=await link.call('bridget_status',{},()=>{
        requireThat(valid()&&!link.waiters.size,'Liaison occupée.')
        this.assert(p)
      },1200)
      this.assert(p)
      return valid()&&info?.running===true&&typeof info.build_id==='string'&&/^[a-f0-9]{12}$/.test(info.build_id)?info.build_id:null
    }catch{return null}
  }
  async read(p,args,timeout=24000) {
    this.assert(p)
    const data=await readService('Bridget',sourceLabels[args[0]]||'les données du projet',()=>
      run(this.cli||program('bridget'),args,{cwd:p.root,structured:true,env:this.env,timeout,maxBuffer:12*1024*1024}))
    this.assert(p)
    return data
  }
  async catalogue(p,force=false) {
    this.assert(p)
    // Le catalogue des modèles et les quotas sont globaux à la flotte : partager
    // le cache entre tous les projets évite de lancer N sondes en parallèle.
    const cacheKey='__fleet__'
    const saved=this.cache.get(cacheKey)
    if(!force && saved && Date.now()<saved.until){
      const rows=await saved.data
      this.assert(p)
      return rows
    }
    const readUsage=()=>this.read(p,['usage','--cached','--json'])
      .catch(err=>/option inconnue|--cached/i.test(String(err?.message||''))?this.read(p,['usage','--json']):null)
      .catch(()=>null)
    const data=Promise.all([this.read(p,['delegate','--catalogue','--observed','--json']),
      readUsage()]).then(([models,usage])=>catalogue(models,usage))
    const started=Date.now()
    const entry={data,until:started+45000}
    this.cache.set(cacheKey,entry)
    try {
      const rows=await data
      const minUntil=started+15000
      for(const row of rows){
        if(row.services?.length&&row.serviceUntil*1000>started)entry.until=Math.min(entry.until,Math.max(minUntil,row.serviceUntil*1000))
        if(!row.stale&&row.validUntil)entry.until=Math.min(entry.until,Math.max(minUntil,row.validUntil*1000))
        if(row.renewal?.cancelled&&row.renewal.at*1000>started)entry.until=Math.min(entry.until,Math.max(minUntil,row.renewal.at*1000))
      }
      this.assert(p)
      return rows
    }
    catch(e){
      if(this.cache.get(cacheKey)===entry)this.cache.delete(cacheKey)
      throw e
    }
  }
  // maxAge évite une relecture au moment d'écrire. Le service vérifie de toute
  // façon le destinataire à la réception du message.
  async rosterRows(p,maxAge){
    this.assert(p)
    const saved=this.roster
    if(maxAge&&saved&&Date.now()-saved.time<maxAge)return list(saved.rows)
    if(!this._rosterPending){
      this._rosterPending=this.read(p,['agents','--global','--json'])
        .then(rows=>{this.roster={rows,time:Date.now()};return rows})
        .finally(()=>{this._rosterPending=null})
    }
    const rows=await this._rosterPending
    return list(rows)
  }
  async directory(p,all=false,maxAge=0,recipient) {
    let rows=await this.rosterRows(p,maxAge)
    const directory=()=>projectAgents(rows,projectRoots(p),localHost,all)
    if(!recipient||!all)return directory()
    // Uniquement pour la fiche déjà rattachée. Ne pas publier les autres
    // terminaux locaux ni déduire leur projet de leur nom.
    const matches=()=>rows.filter(r=>r.agent_id===recipient)
    if(maxAge&&matches().some(r=>!r.communication_project||isTerminalSpace(p)))rows=await this.rosterRows(p,0)
    const hits=matches()
    if(hits.length!==1)return directory().filter(r=>r.address!==recipient)
    const row=hits[0]
    if(isTerminalSpace(p)){
      const legacy=legacyTerminal(row,localHost)
      if((!legacy&&row.mode!=='cli')||['operator','desktop'].includes(row.agent_type)||
        row.transport==='t3code'||!row.connection_id||!['busy','connected'].includes(row.state))
        return directory().filter(r=>r.address!==recipient)
      const reported=row.communication_project
      const root=reported?.root||''
      const projectHost=reported?.host||row.host||''
      return [...directory().filter(r=>r.address!==recipient),{address:recipient,host:row.host||localHost,
        projectHost,root,state:row.state,external:false,terminalCli:true}]
    }
    if(row.communication_project||row.host!==localHost||row.mode!=='cli'||!row.connection_id||
      !['busy','connected'].includes(row.state))return directory()
    const terminal=await this.localTerminal(row)
    if(!terminal||terminal.root!==p.root)return directory()
    rows=await this.rosterRows(p,0)
    const current=matches()
    if(current.length!==1||current[0].connection_id!==row.connection_id||current[0].host!==localHost||
      current[0].mode!=='cli'||!['busy','connected'].includes(current[0].state))
      return directory().filter(r=>r.address!==recipient)
    if(current[0].communication_project)return directory()
    return [...directory(),{address:recipient,host:localHost,projectHost:localHost,root:terminal.root,
      state:current[0].state,external:false}]
  }
  // Une annonce de terminal est consultable sans devenir une adresse de remise.
  // L'annonce Git peut manquer quand le dépôt est né après le terminal.
  // Une fiche ou un nom ne suffisent jamais à autoriser la lecture.
  async localTerminal(a,observe=false){
    const legacy=observe&&legacyTerminal(a,localHost)
    if(!this.cacheRoot||a.host!==localHost||a.communication_project||!uuid(a.agent_id)||
      !a.connection_id||(!legacy&&a.mode!=='cli')||['operator','desktop'].includes(a.agent_type))return null
    const dir=join(this.cacheRoot,'agent-pids')
    const names=await readdir(dir).catch(()=>[])
    const matches=[]
    for(const pid of names.filter(n=>/^[1-9]\d{0,8}$/.test(n))){
      try{
        const path=join(dir,pid),stat=await lstat(path)
        if(!stat.isFile()||stat.uid!==process.getuid()||stat.size>4096)continue
        const m=JSON.parse(await readFile(path,'utf8'))
        if(m.pid!==Number(pid)||!uuid(m.instance_id)||!Number.isSafeInteger(m.birth))continue
        const namesDir=join(this.cacheRoot,'agent-names')
        const name=legacy&&/^[a-f0-9]{16}$/.test(m.name_file?.split('/').at(-1))
          ?join(namesDir,m.name_file.split('/').at(-1)):join(namesDir,'instance-'+m.instance_id)
        if(m.name_file!==name||await realpath(name)!==name)continue
        const binding=await lstat(name)
        if(!binding.isFile()||binding.uid!==process.getuid()||binding.size>128||(await readFile(name,'utf8')).trim()!==a.agent_id)continue
        let cwd,conversation
        if(process.platform==='darwin'){
          const opt={timeout:1800,env:{...environment(),LC_ALL:'C'}}
          const listing=await run('/usr/sbin/lsof',['-a','-p',pid,'-d','cwd','-Fn'],opt)
          cwd=listing.match(/^n(\/[^\n]+)$/m)?.[1]
          if(observe&&a.agent_type==='antigravity')
            conversation=conversationId(await run('/bin/ps',['-ww','-p',pid,'-o','command='],opt))
          const stamp=await run('/bin/ps',['-p',pid,'-o','lstart='],opt)
          if(Date.parse(stamp.trim())!==Math.floor(m.birth/1e6)*1000)continue
        }else if(process.platform==='linux'){
          cwd=await realpath('/proc/'+pid+'/cwd')
          const proc=await readFile('/proc/'+pid+'/stat','utf8')
          if(Number(proc.slice(proc.lastIndexOf(')')+2).split(' ')[19])!==m.birth)continue
        }
        if(cwd&&(!legacy||conversation))matches.push({root:await realpath(cwd),instance:m.instance_id,...(conversation?{conversation}:{})})
      }catch{ /* Une présence périmée ne donne aucune autorité. */ }
    }
    return matches.length===1?matches[0]:null
  }
  async terminalNames(p,query,maxAge=3000,folders=true){
    const fold=v=>v.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
    const q=fold(cut(query??'',140).trim())
    const all=query===null
    if(!all&&q.length<3)return []
    const rows=await this.rosterRows(p,maxAge)
    const observed=this.roster?.rows===rows?this.roster.time:Date.now()
    let projects
    const matching=folder=>(projects??=this.store.all('SELECT id,root,common,settings FROM projects')
      .filter(row=>!isTerminalSpace(row))).filter(row=>projectRoots(row).includes(folder))
    const byId=new Map()
    for(const a of rows){
      if(uuid(a?.agent_id))byId.set(a.agent_id,byId.has(a.agent_id)?null:a)
    }
    const matches=[]
    for(const a of byId.values()){
      const legacy=legacyTerminal(a,localHost)
      const acp=localProjectAcp(a,localHost)&&!a.agent_link&&matching(a.communication_project.root).length===1
      if((!legacy&&!acp&&a?.mode!=='cli')||['operator','desktop'].includes(a.agent_type)||!['busy','connected'].includes(a.state))continue
      const name=cut(a.display_name,160)
      if(!fold(name).includes(q))continue
      const local=legacy&&folders?await this.localTerminal(a,true):null
      if(legacy&&folders&&!local)continue
      // L’âge de capacité (last_seen_secs) n’atteste aucune progression.
      // Ne publier que les faits utiles de cette exécution, jamais ses clés.
      const age=a.execution?.progress_age_secs
      const progressAt=Number.isSafeInteger(age)&&age>=0?observed-age*1000:0
      const wait=a.execution?.wait_state||a.execution?.state
      const waiting=['waiting_approval','waiting_user_input','waiting_for_children'].includes(wait)?wait:null
      const served=a.model&&a.model_mismatch?.pinned===a.model&&cut(a.model_mismatch.served,120)
      const delegated=a.agent_link?.role==='native_delegate'&&uuid(a.agent_link.delegation_id)
      matches.push({address:a.agent_id,name,...(delegated?{delegated:true}:{}),host:cut(a.host,80),busy:a.state==='busy'&&!waiting,
        ...(a.transport==='codex_app_server'&&a.host===localHost&&a.mode==='cli'&&!a.agent_link?{runtimeControl:true}:{}),
        confirmed:!!(a.communication_project?.root&&a.communication_project.host),
        engine:cut(a.agent_type,48),model:served||cut(a.model,120),effort:cut(a.effort,32),
        ...(served?{chosenModel:cut(a.model,120)}:{}),...(waiting?{waiting}:{}),
        ...(progressAt>0?{progressAt}:{})})
      if(all&&folders){
        const reported=a.communication_project
        const folder=reported?.host===localHost?reported.root:(local||await this.localTerminal(a))?.root
        const choices=folder?matching(folder):[]
        matches.at(-1).project=choices.length===1?choices[0].id:null
      }else if(!all&&matches.length>=24)break
    }
    this.assert(p)
    return matches
  }
  async rights(p){
    this.assert(p)
    let v=await this.call(p,'bridget_capabilities',{compact:false})
    this.assert(p)
    // L'accès complet suit l'annonce du projet d'environ une seconde. Une liaison
    // toute neuve ne prouve donc pas encore son absence.
    const opened=this.links.get(p.identity)?.opened
    while(opened&&v?.operator_grant==='none'&&Date.now()-opened<(this.store.pref('launch',null)?8000:3000)){
      await new Promise(done=>setTimeout(done,400))
      v=await this.call(p,'bridget_capabilities',{compact:false})
      this.assert(p)
    }
    const last=this.store.pref('rights:'+p.identity,null)
    const scope=['same_project','project','root'].includes(v?.cwd_scope)?v.cwd_scope:'none'
    const full=v?.operator_grant==='full'
    // Une lecture incomplète ne retire pas l'accord connu.
    if(full||v?.operator_grant==='none')this.onAccess?.(full)
    const editors=list(v?.providers).filter(r=>r.development===true&&r.can_run!==false).map(r=>r.agent_type).filter(Boolean)
    const mandate=({discovery:'read',development:'edit',full:'edit'})[v?.operator_grant]||null
    const resumable=v?.features?.resume_task_id===true
    if(this.store.pref('reprise',false)!==resumable)this.store.setPref('reprise',resumable)
    return {full,scope,mandate,resumable,desktopDuration:v?.features?.desktop_duration_v1===true,root:cut(v?.cwd_root,2048),editors:[...new Set(editors)].slice(0,20),
      record:last?.record||null,pending:Boolean(last&&['preparing','unknown'].includes(last.stage))}
  }
  // L'identité du projet est établie sur la connexion. Un aperçu ne réserve
  // aucune adresse et ne se transforme jamais en écriture après une coupure.
  async limitInfo(p,q){
    const s=this.store,{project,level,rule,profile,generation,work,preview}=q
    const reason='Actualisez les limites du projet. La règle ou sa portée n’a pas été confirmée.'
    requireThat(Object.keys(q).every(k=>['project','level','rule','profile','generation','work','preview'].includes(k))&&
      p.id===project&&LIMIT_RULE_IDS.includes(rule)&&['instance','project','agent','work'].includes(level),reason)
    const hasProfile=level==='agent'||level==='work'
    requireThat((hasProfile?uuid(profile)&&Number.isSafeInteger(generation)&&generation>=0:profile===undefined&&generation===undefined)&&
      (level==='work'?uuid(work):work===undefined),reason)
    const saved=hasProfile?s.pref('personalAddress:'+profile,null):null
    const receipt=saved?.receipt
    const check=()=>{
      const current=s.must('projects',project)
      this.assert(current)
      requireThat(!this.stopping&&current.root===p.root&&current.identity===p.identity,reason)
      if(!hasProfile)return
      const now=s.pref('personalAddress:'+profile,null),lease=custody(s,profile)
      requireThat(s.must('agents',profile).project===project&&lease.generation===generation&&lease.state==='active'&&
        uuid(receipt?.address)&&receipt.archived===false&&receipt.profile===profile&&receipt.generation===generation&&
        Number.isSafeInteger(receipt.revision)&&receipt.revision>0&&uuid(saved.owner)&&saved.owner===s.pref('owner:'+p.identity,null)&&
        saved.root===p.root&&saved.identity===p.identity&&saved.project===project&&now?.owner===saved.owner&&
        now.receipt?.address===receipt.address&&now.receipt?.revision===receipt.revision&&now.receipt?.archived===false&&
        now.receipt?.generation===generation&&now.receipt?.profile===profile&&now.project===project&&now.identity===p.identity&&now.root===p.root,reason)
    }
    check()
    const target=hasProfile?{level:'profile',profile,generation,address:receipt.address,revision:receipt.revision,
      ...(work?{work}:{})}:{level}
    const choice=(v,inherit)=>v&&typeof v==='object'&&!Array.isArray(v)&&
      (v.mode==='off'||inherit&&v.mode==='inherit'?Object.keys(v).length===1:
        ['warn','limit'].includes(v.mode)&&Object.keys(v).length===2&&Number.isSafeInteger(v.value)&&v.value>0)
    if(preview!==undefined)requireThat(Number.isSafeInteger(preview?.revision)&&preview.revision>=0&&choice(preview.choice,true)&&Object.keys(preview).length===2,reason)
    const operation=preview?{action:'preview',revision:preview.revision,choice:preview.choice}:{action:'read'}
    const view=await this.call(p,'desktop_limits_read',{target,rule,operation},check)
    check()
    const scope=view?.scope,source=view?.effective?.source
    const levels=['factory','instance','project','agent','work']
    requireThat(view?.rule===rule&&Number.isSafeInteger(view.revision)&&view.revision>=0&&
      (!preview||view.revision===preview.revision&&view.local?.mode===preview.choice.mode&&view.local?.value===preview.choice.value)&&
      scope&&typeof scope==='object'&&!Array.isArray(scope)&&Object.keys(scope).length===levels.indexOf(level)-1&&
      (level==='instance'||typeof scope.project==='string'&&/^[a-f0-9]{64}$/.test(scope.project))&&
      scope.agent===receipt?.address&&scope.work===work&&choice(view.local,true)&&choice(view.effective?.choice,false)&&
      levels.includes(source)&&levels.indexOf(source)<=levels.indexOf(level)&&
      (view.local.mode==='inherit'?source!==level:source===level&&view.local.mode===view.effective.choice.mode&&view.local.value===view.effective.choice.value)&&
      Array.isArray(view.history)&&view.history.every(c=>c?.rule===rule&&c.scope?.project===scope.project&&
        c.scope?.agent===scope.agent&&c.scope?.work===scope.work&&Number.isSafeInteger(c.revision)&&c.revision>0&&
        c.revision<=view.revision&&choice(c.before,true)&&choice(c.after,true)),reason)
    return {project,level,rule,profile,generation,work,scope,revision:view.revision,local:view.local,effective:view.effective,
      history:view.history.map(({at,before,after,revision})=>({at,before,after,revision})),historyFrom:view.history_from}
  }
  async syncAddresses(p){
    const stopped=()=>this.stopping||!this.store.db.isOpen
    if(stopped()||!enabled(this.store,p,'bridget'))return
    const active=this.addressChanges.get(p.identity)
    if(active){
      // Conserver le dernier état demandé pendant un aller-retour, y compris
      // depuis un autre dossier du même dépôt.
      active.next.set(p.id,p)
      return active.work
    }
    const next=new Map([[p.id,p]])
    const work=async()=>{
      try{
        for(const [id,project] of next){
          next.delete(id)
          if(stopped())return
          await syncProfiles(this,project,stopped)
        }
      }finally{this.addressChanges.delete(p.identity)}
    }
    const running=work()
    this.addressChanges.set(p.identity,{work:running,next})
    return running
  }
  // La réservation n'accorde ni mandat, ni session, ni preuve de réception.
  async personalAddress(p,profile,action,isCurrent=()=>true){
    const s=this.store,key='personalAddress:'+profile,ownerKey='owner:'+p.identity
    const saved=s.pref(key,null),previous=saved?.receipt
    const owner=s.pref(ownerKey,null)
    const reason='Vérifiez le rattachement du profil avant de modifier son adresse.'
    requireThat(['reserve','read','archive','restore'].includes(action)&&uuid(profile),reason)
    const change=action==='archive'||action==='restore'
    const generation=custody(s,profile).generation
    const check=()=>{
      requireThat(isCurrent(),reason)
      const project=s.must('projects',p.id),a=s.must('agents',profile),lease=custody(s,profile)
      this.assert(project)
      requireThat(project.root===p.root&&project.identity===p.identity&&a.project===p.id&&a.kind==='auto'&&
        (a.lifetime==='persistent'||(action==='read'||action==='archive')&&
          s.one("SELECT 1 FROM profile_address_changes WHERE profile=? AND intent='archive'",profile))&&
        lease.state==='active'&&lease.generation===generation,reason)
      const current=s.pref(ownerKey,null)
      requireThat((!owner||current===owner)&&(!saved||saved.owner===current&&saved.project===p.id&&
        saved.identity===p.identity&&saved.root===p.root&&previous?.generation===generation&&previous.profile===profile),reason)
      if(change){
        const open=personalThread(s,p.id,profile)
        requireThat(action==='archive'?!open:!!open,'Vérifiez si ce profil a encore un fil ouvert avant de changer son adresse.')
        requireThat(previous?.archived===(action==='restore')&&uuid(previous.address)&&Number.isSafeInteger(previous.revision),reason)
      }
    }
    check()
    const operation=change?{action,address:previous.address,revision:previous.revision}:{action}
    const result=await this.call(p,'desktop_address',{profile,generation,operation},check)
    check()
    const operator=s.pref(ownerKey,null)
    const {address,revision,archived}=result||{}
    requireThat(uuid(operator)&&result?.profile===profile&&result.generation===generation&&uuid(address)&&
      address!==profile&&address!==operator&&Number.isSafeInteger(revision)&&revision>0&&typeof archived==='boolean',reason)
    if(change)requireThat(revision===previous.revision+1&&archived===(action==='archive'),reason)
    // Relire après la réponse : une autre fenêtre a pu confirmer une version plus récente.
    const latest=s.pref(key,null)
    if(latest){
      const known=latest.receipt
      requireThat(latest.owner===operator&&latest.project===p.id&&latest.identity===p.identity&&latest.root===p.root&&
        known?.generation===generation&&known.profile===profile&&known.address===address&&
        (revision>known.revision||revision===known.revision&&archived===known.archived),reason)
    }else requireThat(!saved,reason)
    const receipt={profile,generation,address,revision,archived}
    s.setPref(key,{owner:operator,project:p.id,identity:p.identity,root:p.root,receipt})
    return receipt
  }
  // Un fil peut changer de destinataire. Seule la cible enregistrée à l'envoi
  // lie une session au profil. Une copie d'historique ne confère aucun rôle.
  addressOf(agent){
    const profile=this.store.one(`SELECT a.id,a.address,a.kind,a.project,p.identity FROM agents a
      JOIN projects p ON p.id=a.project LEFT JOIN custody c ON c.agent=a.id
      WHERE a.id=? AND coalesce(c.state,'active')='active'`,agent.id)
    if(!profile||agent.project&&profile.project!==agent.project)return null
    if(profile.kind==='contact')return uuid(profile.address)?profile.address:null
    if(profile.kind!=='auto')return null
    const job=this.store.one(`SELECT j.child,json_extract(j.payload,'$.projectIdentity') AS origin
      FROM jobs j JOIN threads t ON t.id=j.thread AND t.project=j.project
      WHERE j.kind='mission' AND j.child IS NOT NULL AND json_valid(j.payload)
        AND json_extract(j.payload,'$.target')=? AND j.project=?
        AND json_extract(j.payload,'$.transferred') IS NULL
      ORDER BY j.started DESC,j.rowid DESC LIMIT 1`,profile.id,profile.project)
    if(!uuid(job?.child)||job.origin!=null&&job.origin!==profile.identity)return null
    const conflict=this.store.one(`SELECT 1 FROM jobs WHERE kind='mission' AND child IS NOT NULL AND child=?
      AND (project<>? OR NOT json_valid(payload) OR json_extract(payload,'$.target') IS NOT ?) LIMIT 1`,
      job.child,profile.project,profile.id)
    return conflict?null:job.child
  }
  async specialistRead(p,request){
    const file=join(tmpdir(),'bridget-specialist-'+randomUUID()+'.json')
    await writeFile(file,JSON.stringify({version:1,...request}),{mode:0o600,flag:'wx'})
    try{return await this.read(p,['specialists','request','--file',file,'--json'])}
    finally{await rm(file,{force:true})}
  }
  async maintainerTransfer(p,profile){
    const address=this.addressOf(profile)
    requireThat(address,'Cet agent n’a pas encore travaillé avec Bridget.')
    const holders=[]
    let cursor=null
    do{
      const page=await this.specialistRead(p,{action:'search',role_id:'mainteneur-bridget',limit:100,cursor})
      requireThat(page?.status==='ok','Le catalogue des mainteneurs est indisponible.')
      holders.push(...list(page.data?.items).filter(row=>row.specialist?.enabled&&row.specialist?.grant&&row.specialist.grant.revoked_at==null))
      cursor=page.data?.next_cursor||null
    }while(cursor)
    requireThat(holders.length===1,'Le catalogue ne contient pas un unique mainteneur actif. Vérifiez les mandats dans Bridget.')
    const holder=holders[0]
    requireThat(holder.roles?.length===1,'Le mainteneur a aussi un autre mandat. Un transfert global modifierait ce mandat.')
    requireThat(holder.specialist.agent_id!==address,'Cet agent est déjà le mainteneur de Bridget.')
    const target=await this.specialistRead(p,{action:'get',specialist_agent_id:address}).catch(error=>{
      if(error.refusal==='specialist_not_found'||error.code==='specialist_not_found')return null
      throw error
    })
    requireThat(!target||target.status==='ok'||target.code==='specialist_not_found','Impossible de vérifier le mandat du nouvel agent.')
    requireThat(!target?.data?.roles?.some(role=>role.role_id!=='mainteneur-bridget')&&
      !(target?.data?.specialist?.enabled&&target.data.specialist.grant&&target.data.specialist.grant.revoked_at==null),
      'Cet agent dispose déjà d’un autre mandat actif. Choisissez un agent sans mandat incompatible.')
    const generation=custody(this.store,profile.id).generation
    return {from:holder.specialist.agent_id,fromName:holder.display_name||'Mainteneur actuel',to:address,generation,
      toName:profile.name,revision:holder.specialist.revision,targetRevision:target?.data?.specialist?.revision??0}
  }
  // Rôles donnés par l'utilisateur, tous projets confondus. null : ce service ne connaît pas encore ce rôle.
  async advisors(p){
    let rows
    try{rows=list((await this.read(p,['advisor','list','--json']))?.advisors)}
    catch{return null}
    const scopes=new Map(rows.filter(r=>uuid(r.agent_id)&&['project','all'].includes(r.scope)).map(r=>[r.agent_id,r.scope]))
    return Object.fromEntries(this.store.all('SELECT id,address FROM agents')
      .map(a=>[a.id,scopes.get(this.addressOf(a))]).filter(([,scope])=>scope))
  }
  // Lecture seule : un poste chargé répond souvent au deuxième essai.
  async patientRights(p){
    for(let tries=0;;tries++){
      try{return await this.rights(p)}
      catch(error){
        if(!passing.has(error.refusal||error.code))throw error
        // Rien n'est encore parti : ce conseil ne vaut pas après un envoi.
        if(tries>=3)throw Error(busyStation,{cause:error})
        await new Promise(done=>setTimeout(done,this.pause??1500*(tries+1)))
      }
    }
  }
  async authorize(p,options,preview=null){
    if(preview){
      // La lecture de statut de cet envoi peut déjà porter le mandat complet.
      // Aucun cache entre deux clics. Un poste lent garde le contrôle classique.
      const {candidate,early,link}=preview
      let timer,answer
      try{
        answer=await Promise.race([early,new Promise(resolve=>{timer=setTimeout(resolve,350)})])
      }finally{clearTimeout(timer)}
      const status=answer?.value,access=status?.desktop_access_v1
      if(access?.operator_grant==='full'&&access.resume_task_id===true&&access.desktop_duration_v1===true&&
        status.task_id===candidate.task&&status.child_agent_id===candidate.child&&
        Number.isSafeInteger(status.round)&&status.round>0&&status.round===candidate.details.round&&
        !this.stopping&&!link.closed&&this.links.get(p.identity)===link&&link.project.id===p.id&&
        link.project.root===p.root&&this.store.pref('launch',null)){
        this.assert(p)
        return {full:true,resumable:true,desktopDuration:true,statusAccess:true}
      }
    }
    const rights=await this.patientRights(p)
    if(rights.full)return rights
    requireThat(!rights.pending,'Une autorisation reste à vérifier. Consultez le reçu. Le brouillon est conservé.')
    requireThat(rights.scope!=='none','Bridget Desktop n’a pas encore le droit de lancer des agents sur ce poste. Donnez-lui l’accès complet une seule fois, dans Paramètres › Exécution. Votre texte est conservé.')
    requireThat(rights.scope==='project'&&rights.root===p.root&&['read','edit'].includes(rights.mandate),
      'Le bureau n’a pas de mandat pour ce dossier. Vérifiez Autorisations du bureau dans le répertoire Bridget. Le brouillon est conservé. Vous pouvez écrire aux agents rattachés.')
    if(options.access==='edit')requireThat(rights.mandate==='edit','Ce mandat autorise la lecture seule. Choisissez Lecture ou vérifiez les autorisations du bureau.')
    return rights
  }
  projectMember(p,hits){
    return projectAgents(hits,projectRoots(p),localHost)[0]
  }
  async subagents(p,query={},search=false){
    if(query.contact!==undefined)return contactHistory(this,p,query,archivePage,search)
    this.assert(p)
    const isListOnly=!query.mission
    const cacheKey=p.id+':'+(p.identity||'')
    if(isListOnly){
      const cached=this._subagentsCache.get(cacheKey)
      if(cached&&Date.now()-cached.time<3000)return cached.links
      const inFlight=this._subagentsPending.get(cacheKey)
      if(inFlight)return inFlight
    }
    const contacts=this.store.all("SELECT id,address,name FROM agents WHERE project=? AND kind='contact'",p.id)
    const jobs=this.store.all(`SELECT DISTINCT j.task,j.child,
      CASE j.kind WHEN 'delegate' THEN substr(json_extract(j.payload,'$.question'),1,120) END AS 'by',
      CASE j.kind WHEN 'mission' THEN json_extract(j.payload,'$.target') ELSE t.agent END AS owner
      FROM jobs j JOIN threads t ON t.id=j.thread WHERE j.project=? AND j.task IS NOT NULL AND j.child IS NOT NULL
      AND (j.phase NOT IN ('cancelled','failed','refused','finished') OR j.ended>?)`,p.id,Date.now()-dayLong*1000)
    if(!contacts.length&&!jobs.length)return []
    const fetchList=async()=>{
      // Les travaux actifs d'abord : une rafale de missions closes ne les cache pas.
      const [page,recent,roster]=await Promise.all([
        this.read(p,['task','list','--state','active','--limit','100','--json']),
        this.read(p,['task','list','--state','all','--limit','100','--json']).catch(()=>({})),
        this.directory(p,false,10000)
      ])
      this.assert(p)
      const tasks=[...list(page.items),...list(recent.items)]
      const links=childLinks(tasks,contacts,jobs,roster)
      this._subagentsCache.set(cacheKey,{links,time:Date.now()})
      return {tasks,links}
    }
    if(isListOnly){
      const req=fetchList().then(r=>r.links).finally(()=>{this._subagentsPending.delete(cacheKey)})
      this._subagentsPending.set(cacheKey,req)
      return req
    }
    const {tasks,links}=await fetchList()
    // Le navigateur ne choisit jamais une adresse de journal. Refaire le
    // rattachement au projet à chaque lecture, y compris pour la suite.
    const link=links.find(l=>l.id===query.mission&&l.agent===query.parent)
    const task=tasks.find(t=>t.task_id===query.mission)
    const address=link?.address||contacts.find(c=>c.id===link?.linked)?.address||task?.child
    requireThat(link&&address&&task?.child===address&&tasks.every(t=>
      (t.child!==address&&t.task_id!==task.task_id)||(t.task_id===task.task_id&&t.child===address&&t.owner===task.owner)),
    'Impossible de rattacher ce journal à une seule mission de ce projet.')
    const read=async seq=>{
      let page
      try{
        page=await this.read(p,['journal',address,...(seq?['--from-seq',String(seq)]:['--tail','50'])])
      }catch(error){
        this.assert(p)
        if(link.ended&&error.cause?.message?.includes('journal indisponible (AgentStopped)'))return null
        throw error
      }
      this.assert(p)
      requireThat(page.agent===address&&Array.isArray(page.entries),'Journal du sous-agent indisponible.')
      return page
    }
    const closed={phase:link.phase,closed:true,events:[]}
    const from=query.from??1
    requireThat(Number.isSafeInteger(from)&&from>=1,'Position de lecture invalide.')
    // L'admission précède le premier tour. Tant que la remise est en attente,
    // le journal peut être vide ou concerner encore une autre ronde.
    if(link.phase==='accepted')return {phase:link.phase,events:[]}
    if(link.ended){
      let archive
      try{
        archive=await this.read(p,['task','journal',task.task_id,task.owner,address,String(from),'--json'],8000)
      }catch(error){
        this.assert(p)
        // Un ancien service peut encore servir le journal direct.
        if(!/usage: bridget task|invalid_arguments/i.test(error.cause?.message||''))throw error
      }
      if(archive!==undefined){
        return {...closed,...archivePage(archive,task,address,from)}
      }
    }
    const first=await read(1)
    if(!first)return closed
    const start=first.entries[0],ref=start?.message_id
    requireThat(start?.seq===1&&start.event==='turn_start'&&ref&&start.payload?.from===task.owner,
      'La demande d’origine du pilote ne figure pas dans ce journal.')
    const question=missionText(start.payload.body)
    const excerpt=from===1?first:await read(from)
    if(!excerpt)return closed
    const next=excerpt.next_seq??((excerpt.last_seq??from-1)+1)
    const notices=list(excerpt.notices)
    const more=Number.isSafeInteger(next)&&next>from&&notices.some(n=>String(n).startsWith('excerpt_limit:'))
    const tail=more&&from===1?await read(null):null
    if(more&&from===1&&!tail)return {...closed,question,events:publicEvents(excerpt.entries,ref)}
    const firstRecent=tail?.entries[0]?.seq
    const latest=firstRecent>next?{from:firstRecent,events:publicEvents(tail.entries,ref),partial:!tail.complete}:null
    return {phase:link.phase,question,questionTime:journalTime(start.ts),events:publicEvents(excerpt.entries,ref),next,more,recent:latest,
      partial:!more&&(excerpt.complete===false||notices.length>0)}
  }
  async attention(p,task){
    this.assert(p)
    requireThat(uuid(task),'Référence de mission absente.')
    const result=await readService('Bridget','les décisions',()=>
      run(this.binary,['--attention',task],{cwd:p.root,structured:true,env:this.env}))
    this.assert(p)
    requireThat(Array.isArray(result?.items),'Boîte de décisions indisponible.')
    const rows=result.items.flatMap(row=>{
      try {
        const c=JSON.parse(row.context)
        return [{id:row.id,request:c.request_id,options:list(row.options),facts:c.facts,explanation:cut(c.model_text?.quoted_untrusted,1024)}]
      }catch{return []}
    })
    return {rows,truncated:result.truncated===true}
  }
  async spawn(p,{type,persistent,name,groupId,mandate,pilot}){
    this.assert(p)
    const known=await this.read(p,['agents','--global','--json'])
    requireThat(typeof type==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(type)
      && known.some(a=>a.agent_type===type && ['codex_app_server','claude_stream_json','acp'].includes(a.transport) &&
        a.host===localHost),'Choisissez un type géré observé sur ce Mac.')
    if(groupId)requireThat(this.store.must('groups_local',groupId).project===p.id,'Groupe incorrect.')
    const pendingKey='spawn:'+p.id+':'+name
    const old=this.store.pref(pendingKey,null)
    if(old) {
      const match=known.find(a=>a.agent_id===old.address)
      requireThat(match && [p.root,p.common].includes(match.communication_project?.root),'Lancement déjà demandé. Vérifiez le répertoire avant de poursuivre.')
      const linked=this.store.agent(p.id,{name,groupId,mandate,pilot,kind:'contact',address:old.address,lifetime:old.lifetime})
      this.store.setPref(pendingKey,null)
      return linked
    }
    const order={id:crypto.randomUUID(),address:crypto.randomUUID(),lifetime:persistent?'persistent':'temporary'}
    this.store.setPref(pendingKey,order)
    await run(this.cli||program('bridget'),['spawn',type,persistent?'--persistent':'--no-persistent','--agent-id',order.address,
      '--cwd',p.root,'--posture','discovery','--command-id',order.id],{cwd:p.root,env:this.env,timeout:85000})
    const profile=this.store.agent(p.id,{name,groupId,mandate,pilot,kind:'contact',address:order.address,lifetime:order.lifetime})
    this.store.setPref(pendingKey,null)
    return profile
  }
  async types(p){
    const rows=await this.read(p,['agents','--global','--json'])
    return [...new Set(list(rows).filter(a=>a.host===localHost &&
      ['codex_app_server','claude_stream_json','acp'].includes(a.transport)).map(a=>a.agent_type))]
  }
  trackingPending(agentRecord){
    const address=this.addressOf(agentRecord)
    return uuid(address)&&(this.trackingChanges.has(address)||!!this.store.pref('frozenByBureau:'+address,null))
  }
  async renameContact(p,a,name){
    this.assert(p)
    requireThat(uuid(a.address),'Agent sans identité vérifiée.')
    const rows=list(await this.read(p,['agents','--global','--all','--json'])).filter(r=>r.agent_id===a.address)
    requireThat(rows.length===1&&rows[0].display_name,'Agent introuvable dans l’annuaire. Nom conservé.')
    if(rows[0].display_name===name)return name
    const saved=await run(this.cli||program('bridget'),['agents','rename',a.address,rows[0].display_name,name,'--json'],
      {cwd:p.root,structured:true,env:this.env,timeout:15000})
    requireThat(saved?.status==='ok'&&saved.agent_id===a.address&&saved.display_name===name,
      'Bridget n’a pas confirmé le nom. Vérifiez l’annuaire.')
    this.roster=null
    return saved.display_name
  }
  async setAgentDormant(p,agentRecord,dormant){
    if(!p||!agentRecord||!enabled(this.store,p,'bridget'))return {synced:false,reason:'local_only'}
    const address=this.addressOf(agentRecord)
    if(!uuid(address))return {synced:false,reason:'no_bridget_identity'}
    // Deux fenêtres peuvent archiver et rouvrir le même agent simultanément.
    const previous=this.trackingChanges.get(address)
    const next=(previous||Promise.resolve()).then(()=>this.changeTracking(p,agentRecord,address,dormant))
    this.trackingChanges.set(address,next)
    try{return await next}
    finally{if(this.trackingChanges.get(address)===next)this.trackingChanges.delete(address)}
  }
  async changeTracking(p,agentRecord,address,dormant){
    const store=this.store,key='frozenByBureau:'+address,pending='pendingFreeze:'+address
    const marker=store.pref(key,null)
    const uncertain=()=>({synced:false,address,notice:dormant?
      'Fil archivé. Le serveur n’a pas confirmé le gel. Vérifiez l’état de l’agent dans l’annuaire.':
      'Fil ouvert. La réactivation reste à vérifier dans l’annuaire. Aucun message en attente n’a été envoyé.'})
    const canSleep=()=>{
      const shared=store.one(`SELECT 1 FROM threads t JOIN agents a ON (a.id=t.agent OR a.id=t.target)
        WHERE t.archived=0 AND (a.id=? OR a.address=?) LIMIT 1`,agentRecord.id,address)
      if(shared){
        store.setPref(pending,null)
        return {synced:false,reason:'shared_active_thread',address}
      }
      const busy=store.one(`SELECT 1 FROM jobs j JOIN threads t ON t.id=j.thread JOIN agents a ON (a.id=t.agent OR a.id=t.target)
        WHERE j.phase NOT IN ('finished','cancelled','failed','refused') AND (a.id=? OR a.address=? OR j.child=?) LIMIT 1`,agentRecord.id,address,address)
      if(busy){
        store.setPref(pending,{agentId:agentRecord.id,projectId:p.id,at:Date.now()})
        return {synced:false,reason:'job_in_flight',pendingFreeze:true,address}
      }
    }
    const change=async(sleep,requestId,revision)=>{
      this.assert(p)
      requireThat(agentRecord.project===p.id&&this.addressOf(agentRecord)===address,'Le destinataire a changé. Vérifiez le profil avant de continuer.')
      requireThat(Number.isSafeInteger(revision)&&revision>=0&&uuid(requestId),'État de l’agent à vérifier.')
      const args=['agents',sleep?'sleep':'wake',address,'--local-only','--request-id',requestId,'--revision',String(revision),'--json']
      if(sleep)args.push('--if-unassigned')
      const res=await run(this.cli||program('bridget'),args,{cwd:p.root,structured:true,env:this.env,timeout:15000})
      if(sleep&&res?.status==='ok'&&res.outcome==='role_protected'&&res.changed===false&&
        res.agent_id===address&&res.request_id===requestId)return {state:'protected'}
      const tracked=res?.tracking
      requireThat(res?.status==='ok'&&res.agent_id===address&&res.request_id===requestId&&
        res.already_dormant===!sleep&&tracked?.dormant===sleep&&tracked.synchronize===false&&
        Number.isSafeInteger(tracked.revision)&&tracked.revision>revision,'Confirmation incomplète du serveur.')
      this.roster=null
      return {state:'frozen',at:Date.now(),revision:tracked.revision,requestId}
    }
    try{
      if(!dormant){
        store.setPref(pending,null)
        if(!marker)return {synced:false,reason:'not_frozen_by_bureau',address}
        let proof=marker
        if(marker.state==='uncertain'){
          // Seul le reçu de la commande initiale permet de revendiquer ce gel.
          const entry=await this.trackingEntry(p,address)
          if(!entry.tracking?.dormant)return uncertain()
          if(!marker.protectRoles)return uncertain()
          proof=await change(true,marker.requestId,marker.expected)
          if(proof.revision!==entry.tracking.revision)return uncertain()
        }
        if(proof.state!=='frozen'||!(proof.revision>0)||!uuid(proof.requestId))return uncertain()
        const requestId=proof.wakeId||crypto.randomUUID()
        store.setPref(key,{...proof,wakeId:requestId})
        await change(false,requestId,proof.revision)
        store.setPref(key,null)
        return {synced:true,dormant:false,address,requestId}
      }
      const blocked=canSleep()
      if(blocked)return blocked
      const {tracking}=await this.trackingEntry(p,address)
      const recheck=canSleep()
      if(recheck)return recheck
      if(tracking?.dormant&&marker?.state!=='uncertain'){
        store.setPref(pending,null)
        if(marker?.state==='frozen'&&marker.revision===tracking.revision&&!marker.wakeId)
          return {synced:true,dormant:true,address,requestId:marker.requestId}
        if(marker?.wakeId&&marker.revision===tracking.revision)return uncertain()
        store.setPref(key,null)
        return {synced:true,dormant:true,externalFreeze:true,reason:'already_dormant_externally',address}
      }
      const request=marker?.state==='uncertain'?marker:{
        state:'uncertain',requestId:crypto.randomUUID(),expected:tracking?.revision??0,at:Date.now(),protectRoles:true}
      if(!request.protectRoles)return uncertain()
      store.setPref(key,request)
      const proof=await change(true,request.requestId,request.expected)
      if(proof.state==='protected'){
        store.setPref(key,null)
        store.setPref(pending,null)
        return {synced:false,address,reason:'role_protected',
          notice:'Fil archivé sans mise en sommeil. Cet agent est titulaire ou suppléant. Vérifiez ses responsabilités avant de le mettre en sommeil.'}
      }
      if(tracking?.dormant&&tracking.revision!==proof.revision)return uncertain()
      store.setPref(key,proof)
      store.setPref(pending,null)
      return {synced:true,dormant:true,address,requestId:proof.requestId}
    }catch(error){
      if(dormant&&error?.notWritten===true&&!marker)store.setPref(key,null)
      return uncertain()
    }
  }
  async trackingEntry(p,address){
    const rows=await this.read(p,['agents','--global','--all','--json'],12000)
    const matches=list(rows).filter(a=>a?.agent_id===address)
    const tracking=matches[0]?.tracking
    requireThat(matches.length===1&&(!tracking||typeof tracking.dormant==='boolean'&&Number.isSafeInteger(tracking.revision)&&tracking.revision>=0),
      'État de l’agent non confirmé.')
    return matches[0]
  }
  async applyPendingFreezeForThread(threadId){
    const f=this.store.one('SELECT * FROM threads WHERE id=?',threadId)
    if(!f)return null
    const candidates=[f.agent,f.target].filter(Boolean)
    for(const aid of new Set(candidates)){
      const a=this.store.one('SELECT * FROM agents WHERE id=?',aid)
      if(!a)continue
      const address=this.addressOf(a)
      if(!uuid(address))continue
      const pending=this.store.pref('pendingFreeze:'+address,null)
      if(!pending)continue
      const p=this.store.one('SELECT * FROM projects WHERE id=?',a.project)
      if(p)await this.setAgentDormant(p,a,true)
    }
    return null
  }
  async questions(p,agent,{unresolved=false}={}){
    requireThat(uuid(agent),'Cible de la question inconnue.')
    const result=await this.read(p,['questions','list',agent])
    requireThat(Array.isArray(result?.items)&&(!result.status||result.status==='ok')&&(!unresolved||
      (result.status==='ok'&&!result.has_more&&!result.next_cursor&&result.items.every(row=>row?.owner===agent))),
      'Bridget n’a pas confirmé la liste des questions de cet agent. Actualisez le fil.')
    return unresolved?result.items:result.items.filter(row=>row.owner===agent&&row.state==='pending')
  }
  async cursor(p,address){
    const value=await this.read(p,['journal',address,'--tail','1'],2000)
    const next=value.through_seq!=null?value.through_seq+1:value.next_seq
    return value.agent===address&&Number.isSafeInteger(next)&&next>0?next:null
  }
  async journal(p,address,ref,from,probe=false) {
    requireThat(uuid(address)&&ref,'Agent ou reçu du journal absent.')
    const args=from?['--from-seq',String(from)]:['--tail','200']
    const result=await this.read(p,['journal',address,...args])
    requireThat(result.agent===address&&Array.isArray(result.entries),'La source du journal ne correspond pas à cet agent.')
    const next=result.next_seq??((result.through_seq??result.last_seq??0)+1)
    requireThat(Number.isSafeInteger(next)&&next>0,'Impossible de déterminer la suite du journal.')
    const notices=list(result.notices)
    // Sans curseur, la fin du journal peut commencer en plein travail.
    // Relire alors depuis le début et garder le filtre strict sur le reçu.
    const skipped=(result.first_seq||result.entries[0]?.seq)>1
    if(!probe&&!from&&(skipped||notices.length)&&!result.entries.some(e=>e.event==='turn_start'&&e.message_id===ref))
      return this.journal(p,address,ref,1)
    const limited=notices.some(n=>String(n).startsWith('excerpt_limit:'))
    const more=limited&&result.entries.length>0&&next>(from||0)
    const gap=notices.some(n=>!String(n).startsWith('excerpt_limit:'))
    const turnObserved=result.entries.some(e=>e.message_id===ref&&
      (e.event==='turn_start'||e.event==='prompt_dispatched'))
    if(!more&&!gap&&!probe)this.observeCollective?.(p.id,address,result.entries)
    const events=publicEvents(result.entries,ref)
    // Seuls les événements du tour concerné font avancer son horloge.
    let activityAt=0
    for(const entry of result.entries){
      if(entry.message_id!==ref)continue
      if(entry.event==='turn_start'||entry.event==='prompt_dispatched'||
          entry.event==='update'&&entry.payload?.kind==='text'&&entry.payload.content)
        activityAt=Math.max(activityAt,journalTime(entry.ts)||0)
    }
    const ended=result.entries.some(e=>e.message_id===ref&&e.event==='turn_end')
    return {turnObserved,...(ended?{turnEnded:true}:{}),activityAt,events,next:Math.max(from||1,next),more,
      partial:gap||(!more&&(result.complete===false||limited)),stalled:limited&&!more&&!gap}
  }
  resumeInboxes(projects){
    const seen=new Set(),now=Date.now()
    for(const p of projects){
      if(seen.has(p.identity)||!this.store.pref('owner:'+p.identity,null))continue
      const link=this.links.get(p.identity)
      // Plusieurs dossiers du même dépôt partagent un opérateur. Seul le
      // dossier effectivement ouvert peut reprendre cette lecture différée.
      if(link&&!link.closed&&(link.project.id!==p.id||link.project.root!==p.root))continue
      seen.add(p.identity)
      if(!link||link.closed)this.session(p).catch(()=>{})
      else if(link.mailRetry&&link.mailRetry<=now&&!link.mailWork)this.collectPending(p,link).catch(()=>{})
    }
  }
  collectPending(p,link){return collectPending(this,p,link)}
  collectPersonal(p,profile){return collectPersonal(this,p,profile)}
  receivePersonal(p,packet){return receivePersonal(this,p,packet)}
  incoming(p,m) {
    requireThat(m&&typeof m.id==='string' && typeof m.body==='string','Retour de Bridget invalide.')
    const ref=m.in_reply_to
    const notification=/^native-result-([0-9a-f-]{36})(?:-r(\d+))?$/i.exec(m.id)
    const task=notification?.[1]
    let project=p.id
    const hits=this.store.all(`SELECT j.project,j.thread,j.key,j.task,j.child,j.phase,json_extract(j.details,'$.round') AS round FROM jobs j JOIN projects p ON j.project=p.id
      WHERE p.identity=? AND (j.remoteId=? OR j.key=? OR (j.task=? AND
        (json_extract(j.details,'$.round') IS NULL OR json_extract(j.details,'$.round')=?)))
      ORDER BY j.started DESC,j.rowid DESC LIMIT 2`,
      p.identity,ref??null,ref??null,task??null,Number(notification?.[2]||1))
    if(hits.length && (hits.length===1||hits[0].thread===hits[1].thread))project=hits[0].project
    const matches=hits.filter(j=>j.task===task&&j.child===m.from)
    if(task && matches.length===1){
      // La notification est parfois abrégée. Seule la relecture du résultat ferme une mission.
      this.emit({type:'refresh-job',key:matches[0].key})
      return
    }
    // Même règle que BridgetMessage.urgent_kind : une mention dans le texte ne suffit pas.
    const urgent=Array.isArray(m.references)&&(
      (m.references.includes('urgent:blocker')&&/^\[BLOCAGE : ([^\]]+)\]/.exec(m.body)?.[1].trim())||
      (m.references.includes('urgent:decision')&&/^\[DÉCISION : ([^\]]+)\]/.exec(m.body)?.[1].trim()))
    const thread=this.store.receive(project,{...(urgent?{urgent:true}:{}),id:m.id,text:m.body,replyTo:ref,from:m.from??'',name:m.from_display_name,
      notice:Boolean(m.thread_notice||task)})
    const hit=hits.length===1&&hits[0].thread===thread?hits[0]:null
    const key=hit&&hit.phase!=='finished'&&this.store.job(hit.key)?.phase==='finished'?hit.key:undefined
    this.emit({type:'incoming',project,thread,key})
  }
  async session(p) {
    requireThat(!this.stopping,'Le Bureau est en cours de fermeture.')
    this.assert(p)
    const active=this.activeRoots.get(p.identity)
    const pending=this.opening.get(p.identity)
    requireThat((!active||active.root===p.root)&&(!pending||pending.root===p.root),
      'Une opération est en cours dans un autre dossier du dépôt. Attendez son reçu.')
    if(pending)return pending.promise
    const promise=this.open(p)
    this.opening.set(p.identity,{root:p.root,promise})
    try{return await promise}finally{this.opening.delete(p.identity)}
  }
  async open(p) {
    let link=this.links.get(p.identity)
    if(link&&(link.closed||link.project.root!==p.root)){
      requireThat(link.closed||!link.waiters.size,'Une opération est en cours dans un autre dossier du dépôt. Attendez son reçu.')
      requireThat(await releaseLinks([link]),'La liaison précédente utilise encore cette identité. Attendez sa fermeture. Aucun nouvel envoi.')
      requireThat(!this.stopping,'Le Bureau est en cours de fermeture.')
      this.assert(p)
      link=null
    }
    if(!link){
      link=new Link(this.binary,p,this.store,(project,m)=>this.incoming(project,m),()=>{
        this.emit({type:'issue',message:'Un retour est conservé par Bridget mais n’a pas pu être classé. Rouvrez le bureau pour le relire. Les autres réponses restent accessibles.'})
      },this.env,()=>{
        this.collectPending(p,link).catch(()=>{})
      })
      this.links.set(p.identity,link)
      link.exited.then(()=>{
        if(this.links.get(p.identity)===link)this.links.delete(p.identity)
      })
    }
    await link.ready
    requireThat(!this.stopping&&!link.closed,'La liaison est en cours de fermeture. Aucun nouvel envoi.')
    link.opened??=Date.now()
    this.assert(p)
    return link
  }
  async call(p,action,args={},beforeWrite,urgent=false){
    const lease=this.activeRoots.get(p.identity)||{root:p.root,count:0}
    if(lease.root!==p.root)throw notWritten(Error('Une opération est en cours dans un autre dossier du dépôt. Attendez son reçu.'))
    lease.count++
    this.activeRoots.set(p.identity,lease)
    try{
      let link
      try{link=await this.session(p)}catch(e){throw notWritten(e)}
      if(action==='bridget_send'&&typeof args.body==='string'){
        const extended=link.longMessage===true&&args.reply_timeout===0
        try{checkTransport(args.body,false,extended?directBodyBytes:bodyBytes)}
        catch(e){throw notWritten(e)}
      }
      if(action==='desktop_limits_read'){
        let proof
        const result=await readInOrder(link,true,()=>link.call(action,args,()=>{
          beforeWrite?.()
          proof=link.limitScope
        }))
        requireThat(proof&&!link.closed&&this.links.get(p.identity)===link&&link.limitScope===proof&&
          (args.target.level==='instance'||result?.scope?.project===proof),
          'La liaison du projet a changé. Actualisez ses limites.')
        return result
      }
      if(action==='bridget_task_status'||action==='bridget_ledger')
        return await readInOrder(link,urgent,()=>link.call(action,args,beforeWrite))
      return await link.call(action,args,beforeWrite)
    }finally{
      if(!--lease.count)this.activeRoots.delete(p.identity)
    }
  }
  disconnect(p) {
    this.cache.clear()
    const link=this.links.get(p.identity)
    if(link?.project.id===p.id)link.close()
  }
  close(){
    this.stopping=true
    for(const view of this.terminalWatches?.values()||[])view.close()
    return this.closing??=releaseLinks([...this.links.values()])
  }
}
