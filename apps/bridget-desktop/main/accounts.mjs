// Les identifiants de connexion et de session du fournisseur restent sur le coordinateur.
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { requireThat as check } from './store.mjs'
import { resolveSubscriptionMachineTargets,verifyPreparedConnections } from './vendor/targets.mjs'
import { providerURL } from '../renderer/billing.mjs'
import { machineOnline } from './overview.mjs'

const engines=['codex','claude','antigravity','cursor']
const email=v=>typeof v==='string'&&v.length<=254&&/^[a-z0-9.!#$%&'*+=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(v)
const machineId=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(v)
const conflict='Le compte ou le réglage a changé. Actualisez les abonnements avant de poursuivre.'
const noBase='Cette machine n’a pas de connexion principale utilisable pour ce fournisseur. Vérifiez que son programme est installé.'
const unprepared='Bridget n’a pas confirmé la préparation du profil. Actualisez les connexions avant de recommencer.'
const unopened='Bridget n’a pas confirmé l’ouverture de la connexion. Actualisez les connexions avant de recommencer.'
// Explication rendue par le service, seule à connaître la cause d'un refus.
const reason=v=>typeof v==='string'?v.replace(/[\p{Cc}\s]+/gu,' ').trim().slice(0,600):''
const secret=v=>typeof v==='string'&&v.length>0&&v.length<=1024&&!/\p{Cc}/u.test(v)
const unread='Mot de passe vide ou illisible.'
const same=(a,b)=>email(a)&&email(b)&&a.toLowerCase()===b.toLowerCase()
function exact(data,engine,address){
  const found=data.subscriptions.filter(s=>s.engine===engine&&same(s.account_email,address))
  const live=found.filter(s=>s.logged_in===true)
  check(found.length===1||live.length===1&&found.every(s=>typeof s.logged_in==='boolean'),conflict)
  return live[0]||found[0]
}
function profile(arb,sub){
  const key=sub.account_email.toLowerCase()
  const p=arb.subscription_profiles?.[sub.engine+':'+key]??arb.subscription_profiles?.[key]
  const row=arb.recommendations?.filter(r=>r.engine===sub.engine).flatMap(r=>r.ranking||[]).find(a=>same(a.account_key,key))
  const src=p||row||{}
  return {plan:src.plan_label??sub.plan_type??'',price:src.monthly_price??null,currency:src.currency||'$',
    at:src.renewal_at||null,cancelled:!!(src.cancelled??src.subscription_cancelled),url:src.reset_url||''}
}
function policy(arb,engine){
  const p=arb.policies?.[engine]||arb.recommendations?.find(r=>r.engine===engine)||{}
  check(arb.machines?.length>0&&arb.machines.every(machineId),conflict)
  return {mode:p.mode||'auto',pinned:p.pinned_account||'',order:(p.relay_order||[]).filter(email),machines:arb.machines.slice().sort()}
}
const supported=(s,engine)=>s.engine===engine&&s.logged_in===true&&email(s.account_email)
function valid(p,engine){
  return typeof p?.plan==='string'&&p.plan.length<=80&&!/^[\s-]|[\p{Cc}]/u.test(p.plan)&&
    (p.price===null||Number.isSafeInteger(p.price)&&p.price>=0&&p.price<=1000000)&&['€','$'].includes(p.currency)&&
    (p.at===null||Number.isSafeInteger(p.at)&&p.at>0&&p.at<4102444800)&&typeof p.cancelled==='boolean'&&
    (!p.cancelled||p.at)&&typeof p.url==='string'&&(!p.url||providerURL(engine,p.url))
}
const hostList=(data,status,engine)=>status.known_machines.filter(id=>machineId(id)&&
  machineOnline(data,status,id)===true&&status.connections.some(c=>c.machine_id===id&&
  c.engine===engine&&!c.managed&&!/^(?:detected-)|glm/i.test(c.connection_id)&&['authenticated','unauthenticated'].includes(c.auth_state)))

const isolated=c=>c.managed||c.connection_id.startsWith('account-')
const managedId=v=>typeof v==='string'&&/^account-[a-z0-9][a-z0-9_-]{0,79}$/.test(v)
const sha256=v=>typeof v==='string'&&/^[a-f0-9]{64}$/i.test(v)
function checkedConnections(list){
  check(Array.isArray(list)&&list.length>=1&&list.length<=16&&list.every(managedId)&&new Set(list).size===list.length,
    'Choisissez entre un et seize profils isolés.')
  return list
}
function checkedExpected(map,connections){
  check(map&&typeof map==='object'&&!Array.isArray(map),'Empreintes de vérification manquantes. Refaites l’aperçu avant de confirmer.')
  const out={}
  for(const id of connections){
    check(sha256(map[id]),'Empreinte de vérification invalide. Refaites l’aperçu avant de confirmer.')
    out[id]=map[id].toLowerCase()
  }
  return out
}
function normalizeRemoval(res,applied){
  const allowed=applied?['removed','kept','partial','absent']:['removable','kept','absent']
  check(res&&res.applied===applied&&Array.isArray(res.items),
    applied?'Retrait non confirmé. Vérifiez l’état des profils avant de recommencer.':'Aperçu du retrait incomplet. Recommencez la vérification.')
  const items=res.items.map(item=>{
    check(item&&managedId(item.connection_id)&&(!item.machine_id||machineId(item.machine_id))&&allowed.includes(item.status),
      'Réponse du service inattendue pour le retrait de profils.')
    const hash=sha256(item.sha256)?item.sha256.toLowerCase():''
    if(item.status==='removable')check(hash,'Empreinte de vérification absente pour ce profil. Recommencez la vérification.')
    return {connection_id:item.connection_id,machine_id:item.machine_id||'',status:item.status,
      freed_models:Number.isSafeInteger(item.freed_models)&&item.freed_models>=0?item.freed_models:0,
      sha256:hash,reason:reason(item.reason)}
  })
  return {applied:res.applied,freedModels:Number.isSafeInteger(res.freed_models)&&res.freed_models>=0?res.freed_models:0,
    files:res.files==='preserved'?'preserved':'',items}
}
// Le nom montré quand une adresse a plusieurs connexions sur la même machine.
function connectionLabel(c){
  const prefix='account-'+c.engine+'-',suffix='-'+c.machine_id,id=c.connection_id
  return !isolated(c)?'Connexion principale':'Profil '+(id.startsWith(prefix)&&id.endsWith(suffix)&&id.length>prefix.length+suffix.length?
    id.slice(prefix.length,-suffix.length):id)
}
// Choisit la connexion à ouvrir. Chaque refus nomme sa cause et la suite utile.
async function loginTarget(call,q,data,sub){
  const {engine,machine,op}=q
  const status=await call('status')
  check(engine!=='cursor','Le Bureau ne gère pas encore la connexion des comptes Cursor.')
  check(machineId(machine)&&status.known_machines.includes(machine),'Cette machine n’est pas connue de Bridget.')
  check(machineOnline(data,status,machine)===true,'Cette machine est hors ligne. Allumez-la, puis recommencez.')
  const conns=status.connections
  const here=conns.filter(c=>c.machine_id===machine&&c.engine===engine)
  let slot=q.slot,proof=''
  if(op==='add'){
    check(typeof slot==='string'&&/^[a-z0-9][a-z0-9_-]{0,23}$/.test(slot),'Nom de profil invalide.')
    check(!conns.some(c=>c.connection_id==='account-'+engine+'-'+slot+'-'+machine),'Ce profil existe déjà sur cette machine.')
  }else{
    const named=here.filter(c=>same(c.account_email,q.email))
    const open=named.filter(c=>c.auth_state==='authenticated')
    if(op==='replace'){
      check(open.length,'Ce compte n’est plus connecté sur cette machine. Actualisez ses connexions.')
      // Une connexion mise de côté ne sert à aucune mission : ne la proposer qu'à défaut d'une autre.
      const active=open.filter(c=>c.enabled!==false)
      const usable=active.length?active:open
      if(q.connection===undefined&&usable.length>1){
        const names=usable.map(connectionLabel)
        return {choices:usable.map((c,n)=>[c.connection_id,names.filter(l=>l===names[n]).length>1?names[n]+' · '+c.connection_id:names[n]])}
      }
      const chosen=q.connection===undefined?usable:usable.filter(c=>c.connection_id===q.connection)
      check(chosen.length===1,'La connexion choisie a changé. Recommencez le remplacement.')
      return {connection:chosen[0]}
    }
    if(open.length)return {connected:true}
    check(!named.some(c=>c.auth_state==='keychain_locked'),'Le trousseau de cette machine est verrouillé. Déverrouillez-le, puis recommencez.')
    const target=resolveSubscriptionMachineTargets(sub,conns,status.known_machines,
      {targetMachine:machine,strictTarget:true,mode:'connect'})
    const c=target.primaryList[0]
    if(c){
      check(!c.account_email||same(c.account_email,q.email),'La connexion prévue sert déjà à une autre adresse sur cette machine.')
      check(c.auth_state==='unauthenticated','L’état de cette connexion n’a pas pu être vérifié. Actualisez, puis recommencez.')
      return {connection:c}
    }
    check(target.addable.includes(machine),noBase)
    slot=target.chooseIsolatedSlot([machine])
    proof=target.provenSlot
    check(slot&&/^[a-z0-9_-]{1,24}$/.test(slot),'Aucun nom de profil libre pour cette adresse sur cette machine.')
  }
  check(hostList(data,status,engine).includes(machine),noBase)
  const result=await call('accounts/prepare-fleet',{slot,engine,machines:[machine]})
  const id='account-'+engine+'-'+slot+'-'+machine
  check(!result.errors?.length,reason(result.errors?.[0])||unprepared)
  check(result.prepared?.length===1&&result.prepared[0].connection_id===id,unprepared)
  check(op!=='add'||result.prepared[0].status==='prepared','Ce profil existe déjà sur cette machine.')
  const fresh=(await call('status')).connections
  const {verified,rejected}=verifyPreparedConnections(result.prepared,fresh,[machine],sub||{engine},proof)
  check(!rejected.length&&verified.length===1&&verified[0].managed===true&&verified[0].auth_state==='unauthenticated'&&
    (op!=='add'||!verified[0].account_email),'Le profil est préparé, mais son état n’est pas encore confirmé. Actualisez, puis recommencez.')
  return {connection:verified[0]}
}

export function accountManager(request){
  const sessions=new Map(),pending=new Set()
  async function call(path,body,failure){
    try{return await request(path,body)}
    catch(e){throw Error(reason(e.refusal)||failure||(body?'Action non confirmée. Vérifiez le compte avant de recommencer.':'Lecture impossible. Actualisez pour vérifier le compte.'))}
  }
  async function execute(owner,q){
    const {op,engine,ticket}=q
    if(['poll','code','cancel','unlock'].includes(op)){
      const s=sessions.get(ticket)
      check(s&&s.owner===owner,'Connexion expirée ou ouverte depuis un autre appareil.')
      if(op==='cancel'){
        await call('login/cancel',{session_id:s.id})
        sessions.delete(ticket)
        return {}
      }
      if(op==='code'){
        check(s.input&&!s.sent&&typeof q.text==='string'&&/^[^\s\p{Cc}]{1,4096}$/u.test(q.text),'Code invalide ou déjà envoyé.')
        s.sent=true
        await call('login/input',{session_id:s.id,text:q.text})
        return {}
      }
      if(op==='unlock'){
        check(s.locked&&!s.unlocking,'Le trousseau n’attend plus de mot de passe.')
        check(secret(q.password),unread)
        // Bloque un second envoi, qui serait lu comme la réponse suivante du terminal.
        s.unlocking=true
        try{
          const {status}=await call('login/input',{session_id:s.id,text:q.password,keychain:true,remember_password:q.remember===true},
            'Déverrouillage non confirmé. Vérifiez que ce Mac est allumé, puis recommencez.')
          check(['sent','refused'].includes(status),'Déverrouillage non confirmé.')
          s.unlocking=status==='sent'
          return {refused:status==='refused'}
        }catch(e){s.unlocking=false;throw e}
      }
      const result=await call('login/poll?session='+encodeURIComponent(s.id)+'&offset='+s.offset)
      s.offset=Number.isSafeInteger(result.next_offset)?result.next_offset:s.offset
      if(result.running===false){
        sessions.delete(ticket)
        return {done:true,success:result.exit_code===0,refused:result.keychain_failed===true,mismatch:!!(s.email&&result.logged_in_as&&!same(result.logged_in_as,s.email))}
      }
      check(result.running===true,'Session non confirmée.')
      if(result.auth_url){
        s.url=providerURL(s.engine,result.auth_url)
        check(s.url,'Adresse du fournisseur non reconnue. Fermez la fenêtre et vérifiez la connexion.')
      }
      if(result.device_code)s.code=result.device_code
      s.locked=result.keychain_locked===true
      s.input=!!s.url&&s.engine!=='codex'&&!s.sent&&!result.code_auto_sent&&!result.keychain_locked
      return {url:s.url||'',code:s.code||'',locked:s.locked&&!s.unlocking,input:s.input}
    }
    if(op==='keychain'){
      check(machineId(q.machine)&&(await call('status')).known_machines.includes(q.machine),'Machine inconnue.')
      check(secret(q.password),unread)
      check(q.remember===true,'Cochez la conservation du mot de passe pour que Bridget puisse rouvrir ce trousseau.')
      const {status}=await call('machines/keychain',{machine_id:q.machine,password:q.password},
        'Mot de passe non conservé. Vérifiez que ce Mac est allumé, puis recommencez.')
      check(['saved','refused'].includes(status),'Déverrouillage non confirmé.')
      return {refused:status==='refused'}
    }
    if(op==='removable'){
      const status=await call('status')
      // Seuls les profils isolés confirmés « unauthenticated » peuvent être proposés au retrait.
      const profiles=(status.connections||[]).filter(c=>isolated(c)&&managedId(c.connection_id)&&machineId(c.machine_id)&&c.auth_state==='unauthenticated').map(c=>({
        id:c.connection_id,label:connectionLabel(c),engine:engines.includes(c.engine)?c.engine:'',
        machine:c.machine_id,email:email(c.account_email)?c.account_email:'',
        state:'unauthenticated',enabled:c.enabled!==false
      }))
      return {profiles}
    }
    if(op==='removePreview'||op==='removeApply'){
      const apply=op==='removeApply'
      const connections=checkedConnections(q.connections)
      const body=apply?{connections,apply:true,expected:checkedExpected(q.expected,connections)}:{connections,apply:false}
      const res=await call('accounts/remove-fleet',body,apply?
        'Retrait non confirmé. Vérifiez l’état des profils avant de recommencer.':
        'Vérification impossible sur le parc. Vérifiez que les machines répondent, puis recommencez.')
      return normalizeRemoval(res,apply)
    }
    check(engines.includes(engine),'Fournisseur non pris en charge.')
    const data=await call('usage')
    if(op==='hosts')return {machines:hostList(data,await call('status'),engine)}
    if(op==='policy'||op==='switch'){
      const arb=await call('accounts/arbitrage')
      const current=policy(arb,engine)
      const available=data.subscriptions.filter(s=>supported(s,engine))
      const choices=available.filter(s=>available.filter(o=>same(o.account_email,s.account_email)).length===1).map(s=>s.account_email)
      if(op==='policy')return {policy:current,choices}
      check(isDeepStrictEqual(current,q.before)&&['manual','relay','auto'].includes(q.mode),conflict)
      const pin=q.mode==='manual'?exact(data,engine,q.email):null
      check(!pin||supported(pin,engine),conflict)
      const order=q.mode==='relay'?q.order:[]
      check(Array.isArray(order)&&(q.mode!=='relay'||order.length>0&&order.length===choices.length&&
        new Set(order).size===order.length&&order.every(a=>choices.includes(a))),conflict)
      const res=await call('accounts/switch',{engine,mode:q.mode,relay_order:order,pinned_account:pin?.account_email??null,machines:current.machines})
      check(res.status==='ok'&&res.mode===q.mode&&res.engine===engine,'Bascule non confirmée. Vérifiez le mode.')
      const saved=policy(await call('accounts/arbitrage'),engine)
      check(saved.mode===q.mode&&(!pin||same(saved.pinned,pin.account_email))&&(!order.length||isDeepStrictEqual(order,saved.order)),
        'Répartition non confirmée. Relisez le mode avant toute nouvelle modification.')
      return {changed:res.registry_switch?.changed}
    }
    const sub=op==='add'?null:exact(data,engine,q.email)
    if(op==='details'||op==='save'){
      const arb=await call('accounts/arbitrage')
      const current=profile(arb,sub)
      if(op==='details')return {profile:current,presets:(arb.plan_presets?.[engine]||[]).map(p=>[p.label,p.monthly_price,p.currency])}
      check(isDeepStrictEqual(current,q.before),conflict)
      const p=q.profile
      check(valid(p,engine)&&Object.keys(p).length===6,'Vérifiez le forfait, le prix entier, la date de fin et le lien officiel.')
      await call('accounts/profile',{engine,account_key:sub.account_email,plan_label:p.plan||null,monthly_price:p.price,
        currency:p.currency,renewal_at:p.at,cancelled:p.cancelled,reset_url:p.url||null})
      const saved=profile(await call('accounts/arbitrage'),sub)
      check(isDeepStrictEqual(saved,{...p,plan:p.plan||sub.plan_type||'',price:p.price||null}),'Enregistrement non confirmé. Relisez le forfait.')
      return {}
    }
    if(op==='refresh'){
      check(typeof sub.id==='string'&&sub.id,conflict)
      const fresh=await call('usage/refresh',{subscription_id:sub.id})
      return {observed:exact(fresh,engine,q.email).observed_at||null}
    }
    check(['add','connect','replace'].includes(op),'Action inconnue.')
    const subject=engine+'/'+q.machine
    check(![...sessions.values()].some(s=>s.subject===subject),'Une connexion est déjà ouverte sur cette machine.')
    const target=await loginTarget(call,q,data,sub)
    if(target.connected||target.choices)return target
    const c=target.connection
    check(typeof c.connection_id==='string'&&c.connection_id,unopened)
    const result=await call('login/start',{machine_id:q.machine,connection_id:c.connection_id,
      logout_first:op==='replace',enable_on_success:false,open_in_browser:false})
    check(typeof result.session_id==='string'&&result.session_id,unopened)
    const token=randomUUID()
    sessions.set(token,{id:result.session_id,engine,subject,owner,offset:0,expires:Date.now()+900000,email:op==='connect'?q.email:null})
    return {ticket:token}
  }
  return async(owner,q)=>{
    for(const [key,s] of sessions)if(s.expires<Date.now())sessions.delete(key)
    const lock=['save','switch','add','connect','replace','refresh'].includes(q?.op)?q.engine:q?.op==='removeApply'?'remove':null
    check(q&&typeof q==='object'&&(!lock||!pending.has(lock)),'Une opération est déjà en cours. Vérifiez son résultat.')
    if(lock)pending.add(lock)
    try{return await execute(owner,q)}finally{if(lock)pending.delete(lock)}
  }
}
