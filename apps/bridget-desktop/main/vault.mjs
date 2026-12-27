import { missingPresence } from './presence.mjs'
import { randomUUID } from 'node:crypto'
import { Keeper,lineOK,newTitle } from './vault-reader.mjs'
import { guardText,scanSecrets } from '../renderer/secret-text.mjs'
import { UseLog,uuidValue,actionRequest } from './vault-action.mjs'
import { VaultBrowsers } from './vault-browsers.mjs'
import { receiveKey,rsa,seal,unseal,importBrowserKey,browserProof,verifyBrowser } from '../renderer/vault-packet.mjs'
import { publicUrl } from './browser-network.mjs'

const closed='Coffre verrouillé. Ouvrez-le sur le Mac propriétaire.'
const refused='Cette autorisation ne correspond plus à la demande. Vérifiez le poste et le fil.'
const lost='Résultat inconnu. Vérifiez la destination avant toute nouvelle utilisation.'
class Refusal extends Error{}
const demand=(ok,why=refused)=>{if(!ok)throw new Refusal(why)}
const minute=60000
const context=v=>{
  demand(v&&typeof v.post==='string'&&/^[a-z0-9][a-z0-9-]{0,47}$/.test(v.post)&&
    [v.thread,v.agent].every(s=>typeof s==='string'&&/^[a-zA-Z0-9:.@_-]{1,200}$/.test(s)))
  for(const name of [v.threadName,v.agentName])demand(name===undefined||safeLabel(name)&&scanSecrets(name).text===name)
  return JSON.stringify([v.post,v.thread,v.agent,v.threadName||'',v.agentName||''])
}
const safeLabel=s=>lineOK(s)&&s.length<=100
const routeOf=(from,device)=>JSON.stringify([from,device])
function keys(){
  return crypto.subtle.generateKey({...rsa,modulusLength:2048,publicExponent:new Uint8Array([1,0,1])},false,['encrypt','decrypt'])
}
function resultFor(value,action){
  const n=value?.status
  demand(value?.kind===action.kind&&Number.isInteger(n),lost)
  if(value.kind==='program'){
    demand(n>=0&&n<=255,lost)
    return {kind:'program',status:n,hidden:value.hidden===true}
  }
  demand(n>=100&&n<=599,lost)
  return {kind:'get',status:n}
}
function checkAction(spec,prepared){
  demand(prepared?.kind===spec?.kind)
  if(spec.kind==='get'){
    demand(['bearer','x-api-key'].includes(spec.header)&&spec.header===prepared.header&&publicUrl(spec.url).href===prepared.url)
    return {kind:'get',url:prepared.url,header:spec.header}
  }
  demand(spec.kind==='program'&&spec.id===prepared.id&&newTitle(prepared.name)&&lineOK(prepared.program))
  return {kind:'program',id:spec.id,name:prepared.name,program:prepared.program}
}

export class Vault {
  constructor({home,id,peers,deliver,presence,notify=()=>{}}){
    this.presence=presence
    this.home=home
    this.id=id
    this.peers=peers
    this.deliver=deliver
    this.notify=notify
    this.links=new Map()
    this.holds=new Map()
    this.entries=new Map()
    this.executing=new Set()
    this.routes=new Set()
    this.browsers=new VaultBrowsers(home)
    this.log=new UseLog(home,'usages')
    this.generation=0
    this.timer=setInterval(()=>this.expire(),10000)
    this.timer.unref()
  }
  drop(row){
    if(row.hold){
      row.hold.bytes?.fill(0)
      this.holds.delete(row.hold.id)
      row.hold=null
    }
    row.enroll=null
    row.join=0
  }
  detach(row){
    this.drop(row)
    this.links.delete(row.id)
    if(this.owner===row||this.opening===row)this.lock()
  }
  forget(from,device){
    const route=routeOf(from,device)
    for(const row of this.links.values())if(row.route===route)this.detach(row)
    if(device)this.browsers.remove(route)
  }
  lock(retire=false){
    ++this.generation
    this.owner=this.opening=null
    this.reopen=false
    this.entries.clear()
    const reader=this.reader
    this.file=null
    this.reader=null
    this.pair=null
    for(const row of this.links.values()){
      this.drop(row)
      row.planning=null
      if(retire)row.retired=true
      row.granted=false
      row.auth=null
      if(!row.local||!row.key)this.links.delete(row.id)
    }
    this.closing=reader?reader.close():this.closing
    return this.closing
  }
  async close(){
    clearInterval(this.timer)
    this.closed=true
    this.links.clear()
    for(const h of this.holds.values())h.bytes?.fill(0)
    this.holds.clear()
    this.log.close()
    await this.lock()
  }
  expire(){
    const now=Date.now()
    for(const row of this.links.values()){
      if(row.until<=now)this.detach(row)
      else if(row.join&&row.join<=now){this.drop(row);row.refused=true}
      else if(row.hold?.expires<=now)this.drop(row)
    }
  }
  issuer(row){return row.local&&row===this.owner}
  valid(row){
    return this.links.get(row.id)===row&&row.until>Date.now()&&row.granted===true&&this.owner?.until>Date.now()
  }
  guest(id){
    demand(uuidValue(id))
    return [...this.links.values()].find(other=>!other.local&&other.invite===id)
  }
  async handle(from,device,p,file){
    this.expire()
    const local=from===this.id&&!device,route=routeOf(from,device)
    demand(!this.closed&&p&&Object.getPrototypeOf(p)===Object.prototype)
    demand(from===this.id||this.peers.some(item=>item.id===from&&!item.receiverOnly))
    demand(device===''||uuidValue(device))
    if(p.op==='begin'){
      if(local)for(const previous of this.links.values())if(previous.local&&previous.retired)this.detach(previous)
      const room=()=>{
        if(local)return this.links.size<64
        const remote=[...this.links.values()].filter(r=>!r.local&&r.from===from)
        return this.links.size<56&&remote.length<24&&remote.filter(r=>r.route===route).length<8
      }
      demand(room(),'Trop de demandes d’accès. Fermez les fenêtres inutilisées.')
      const id=randomUUID()
      const key=this.pair??=keys()
      const {publicKey}=await key
      demand(key===this.pair&&!this.closed)
      const exported=await crypto.subtle.exportKey('spki',publicKey)
      demand(key===this.pair&&room())
      const label=this.peers.find(item=>item.id===from)?.label||from
      this.links.set(id,{id,from,route,local,web:!!device,source:label+(device?' · Web':''),seq:0,until:Date.now()+minute})
      return {id,publicKey:Buffer.from(exported).toString('base64')}
    }
    const row=this.links.get(p.id)
    demand(row&&row.route===route,'La liaison au coffre a expiré. Rouvrez le sélecteur.')
    if(p.op==='receive'){
      demand(!row.key&&!row.opening)
      row.opening=true
      try{
        const {privateKey}=await this.pair
        const {key,mark,binding}=await receiveKey(privateKey,row.id,p.boxed)
        demand(this.links.get(row.id)===row&&row.until>Date.now())
        Object.assign(row,{key,mark,binding,until:Date.now()+(local?12*60:3)*minute})
        return await seal(key,row.id+'/accepted',{mark,local})
      }catch{this.detach(row);throw new Refusal(refused)}
    }
    const n=p.seq
    demand(row.key&&p.op==='call'&&Number.isSafeInteger(n)&&n>row.seq)
    const scope=row.id+'/'+n
    const q=await unseal(row.key,scope+'/request',p.box).catch(()=>null)
    demand(q&&typeof q.op==='string'&&n>row.seq&&this.links.get(row.id)===row&&row.until>Date.now())
    row.seq=n
    if(q.op!=='status'&&(row.local||row.granted))row.until=Date.now()+(row.local?720:30)*minute
    let response
    try{
      const value=await this.dispatch(row,q,file)
      if(q.op==='apply')row.receipt=q.id
      demand(!this.closed&&(q.op==='lock'||this.links.get(row.id)===row))
      response={ok:true,value}
    }catch(error){response={ok:false,hint:error instanceof Refusal?error.message:refused}}
    return seal(row.key,scope+'/response',response)
  }
  index(){
    this.entries.clear()
    for(const name of this.reader.names)if(scanSecrets(name).text===name)this.entries.set(randomUUID(),name)
  }
  async unlock(row,q,file){
    const remote=!row.local
    demand(!row.retired&&!row.join&&!row.granted)
    if(remote){
      demand(q.op==='unlock'&&row.auth&&row.auth===this.browsers.find(row.route))
      file=row.auth.file
    }
    demand(!this.owner&&!this.opening,'Verrouillez le coffre dans la fenêtre qui l’utilise avant de le rouvrir ici.')
    if(q.op==='unlock')demand(typeof file==='string'&&lineOK(q.password),'Choisissez le fichier et saisissez le mot de passe sur le Mac.')
    const generation=this.generation
    demand(await this.presence?.(remote?'remote':'open')===true,missingPresence)
    demand(this.generation===generation&&!this.closed&&!this.owner&&!this.opening&&this.links.get(row.id)===row&&
      row.until>Date.now()&&!row.retired&&!row.join&&!row.granted)
    if(remote)demand(row.auth&&row.auth===this.browsers.find(row.route))
    if(q.op==='unlock'){
      this.opening=row
      const reader=this.reader=new Keeper(this.home,()=>{
        if(this.reader===reader)this.lock()
      })
      try{
        await reader.open(file,q.password)
        demand(this.opening===row&&this.reader===reader&&!reader.dead)
        this.index()
        this.file=file
      }catch(error){
        if(this.reader===reader)await this.lock()
        throw new Refusal(error.message.includes('Déverrouillage refusé')?error.message:'Impossible d’ouvrir ce fichier. Vérifiez les droits, le format KDBX et KeePassXC.')
      }
      this.opening=null
    }
    if(remote)row.until=Date.now()+30*minute
    this.owner=row
    row.granted=true
    return this.status(row)
  }
  summary(h){
    return {id:h.id,name:h.name,mode:h.mode,target:h.target,action:h.action,context:h.display,expires:h.expires,approved:h.approved}
  }
  status(row){
    const granted=this.valid(row),owner=this.issuer(row)
    const result={open:granted,local:row.local,reader:granted&&!!this.reader,join:row.join||0,
      refused:!!row.refused,until:row.until,hold:granted&&row.hold?this.summary(row.hold):null}
    if(row.web&&!granted){
      const grant=this.browsers.find(row.route)
      result.browser=true
      result.grant=grant?.id
      result.invite=row.join?row.invite:undefined
      result.occupied=!!(this.owner||this.opening)
    }
    if(row.local){
      result.webOpen=!!this.owner?.web
      result.browsers=this.browsers.rows.map(({id,source,at,mark})=>({id,source,at,mark}))
    }
    if(granted&&row.web&&row===this.owner)result.webOwner=true
    if(granted)result.targets=this.peers.map(({id,label})=>({id,label}))
    if(granted&&!owner)result.unknown=this.log.unknown(row.route).filter(v=>!this.executing.has(v.id))
    if(owner||row.local&&!this.owner){
      result.unknown=this.log.unknown().filter(v=>!this.executing.has(v.id)).slice(0,10)
      result.requests=[]
      result.authorized=[]
      for(const guest of this.links.values())if(!guest.local&&guest.key){
        const via={source:guest.source,mark:guest.mark}
        if(guest.join)result.requests.push({id:guest.invite,expires:guest.join,enroll:!!guest.enroll,...via})
        if(guest.granted)result.authorized.push({id:guest.invite,...via})
        if(guest.hold&&!guest.hold.approved)result.requests.push({...via,...this.summary(guest.hold)})
      }
    }
    if(this.reader&&granted)result.skipped=this.reader.skipped+this.reader.names.length-this.entries.size
    return result
  }
  async decide(row,q){
    demand(this.issuer(row)&&typeof q.yes==='boolean')
    const guest=this.guest(q.id)
    if(guest&&guest.join>Date.now()){
      if(guest.enroll&&q.yes){
        demand(q.op==='remember'&&this.reader&&this.file,'Ouvrez votre base KeePassXC sur le Mac pour autoriser ce navigateur.')
      }else demand(q.op==='decide')
      if(q.yes){
        const generation=this.generation
        demand(await this.presence?.(guest.enroll?'remember':'share')===true,missingPresence)
        demand(generation===this.generation&&this.issuer(row)&&this.valid(row)&&this.guest(q.id)===guest&&guest.join>Date.now())
      }
      if(guest.enroll&&q.yes){
        this.browsers.add(guest,this.file)
        this.drop(guest)
        return true
      }
      guest.enroll=null
      guest.join=0
      guest.granted=q.yes
      guest.refused=!q.yes
      guest.until=Date.now()+(q.yes?30:1)*minute
      return true
    }
    demand(q.op==='decide')
    const h=this.holds.get(q.id)
    demand(h&&h.expires>Date.now()&&!h.approved&&!h.row.local&&this.valid(h.row))
    if(q.yes)h.approved=true
    else{h.row.refused=true;this.drop(h.row)}
    return true
  }
  async prepare(row,q){
    const gen=this.generation
    const where=context(q.context)
    const source=this.peers.find(p=>p.id===q.context.post&&!p.receiverOnly)
    demand(source||q.context.post===this.id)
    const display={post:source?.label||this.id,threadName:q.context.threadName||'Conversation non renseignée',
      agentName:q.context.agentName||(q.context.agent==='utilisateur'?'Aucun':'Nom non disponible')}
    demand(!this.log.unknown(row.route).length,'Vérifiez la dernière remise sans confirmation avant tout nouvel usage.')
    demand(!row.hold&&!row.planning&&!row.applying,'Terminez ou annulez la demande précédente.')
    const entry=this.entries.get(q.entry)
    demand((!q.entry&&lineOK(q.pasted))||(entry&&q.pasted===undefined))
    const id=randomUUID()
    const h={id,row,where,display,gen,mode:q.mode,entry,name:entry||'Valeur collée',approved:row===this.owner}
    row.planning=id
    try{
      if(q.mode==='save'){
        guardText(q.name)
        demand(!!this.reader&&!entry&&this.reader.available(q.name)&&!q.name.includes(q.pasted),
          'Choisissez un titre unique, sans barre oblique, guillemet ni retour à la ligne.')
        h.name=q.name
        h.target=this.id
      }else{
        demand(q.mode==='use'&&this.peers.some(p=>p.id===q.target))
        let action
        try{action=actionRequest(q.action)}
        catch{throw new Refusal('Action refusée. Vérifiez le programme ou l’adresse HTTPS du service.')}
        demand(!q.pasted||!(action.url||action.id).includes(q.pasted))
        const offer=await this.deliver(q.target,{target:q.target,op:'prepare',id,action})
        demand(offer?.target===q.target&&id===offer.id&&uuidValue(offer.ticket))
        h.action=checkAction(action,offer.action)
        h.ticket=offer.ticket
        h.target=q.target
      }
      demand(this.valid(row)&&this.generation===gen&&row.planning===id)
      if(!entry)h.bytes=Buffer.from(q.pasted)
      h.expires=Date.now()+90000
      row.refused=false
      this.holds.set(id,h)
      row.hold=h
      if(!h.approved)this.notify()
      return this.summary(h)
    }finally{if(row.planning===id)row.planning=null}
  }
  async apply(row,q){
    const h=row.hold
    const session=()=>this.valid(row)&&this.generation===h.gen
    const allowed=()=>session()&&h.expires>Date.now()
    demand(h&&h.approved&&h.id===q.id&&h.where===context(q.context)&&allowed()&&!row.applying)
    demand(!this.log.unknown(row.route).length,'Vérifiez le résultat précédent avant de recommencer.')
    demand(!this.routes.has(row.route),'Une remise est en cours sur cet appareil.')
    row.hold=null
    this.holds.delete(h.id)
    this.routes.add(row.route)
    row.applying=true
    this.executing.add(h.id)
    let bytes=h.bytes,emitted=false
    try{
      if(h.mode==='save'){
        demand(this.reader)
        demand(!this.reader.operation,'Coffre occupé. Vérifiez le titre avant de recommencer.')
        demand(this.reader.available(h.name),'Ce titre existe déjà. Aucun ajout effectué.')
        try{
          // Le lecteur a vérifié la copie chiffrée. Journaliser juste avant
          // son autorisation de publier, tant que l'original est intact.
          await this.reader.add(h.name,bytes.toString(),()=>{
            if(!allowed())return false
            this.log.start(h.id,row.route)
            emitted=true
            return true
          })
        }catch(error){
          if(!this.closed&&/fichier a changé/.test(error.message)){
            throw new Refusal('Le fichier a changé. Vérifiez votre coffre avant de le rouvrir.')
          }
          if(!emitted)throw new Refusal('Aucun ajout. Vérifiez le titre et rouvrez le coffre sur le Mac.')
          throw new Refusal('Ajout non confirmé. Vérifiez KeePassXC avant tout nouvel ajout.')
        }
        demand(session(),lost)
        try{this.index()}
        catch{
          this.entries.clear()
          this.reopen=true
          return {kind:'saved',reopen:true}
        }
        return {kind:'saved'}
      }
      if(!bytes){
        demand(this.reader)
        try{bytes=await this.reader.read(h.entry)}
        catch{throw new Refusal('Lecture impossible. Si le fichier a changé, rouvrez le coffre sur le Mac.')}
      }
      demand(allowed())
      this.log.start(h.id,row.route)
      emitted=true
      const result=await this.deliver(h.target,{op:'apply',id:h.id,ticket:h.ticket,target:h.target,data:bytes.toString('base64')},allowed)
      demand(session(),lost)
      return resultFor(result,h.action)
    }catch(error){
      if(error instanceof Refusal)throw error
      throw new Refusal(emitted?lost:'Aucun envoi. Vérifiez l’entrée choisie.')
    }finally{bytes?.fill(0);this.executing.delete(h.id);this.routes.delete(row.route);row.applying=false}
  }
  async dispatch(row,q,file){
    if(q.op==='status')return this.status(row)
    if(q.op==='revoke'){
      demand(row.local&&uuidValue(q.id))
      const grant=this.browsers.rows.find(b=>b.id===q.id)
      demand(grant)
      this.browsers.remove(grant.route)
      for(const peer of this.links.values())if(peer.route===grant.route)this.detach(peer)
      return true
    }
    if(q.op==='identify'||q.op==='authenticate'){
      const grant=this.browsers.find(row.route)
      demand(row.web&&grant&&!row.join&&!row.granted&&!row.auth)
      const key=await importBrowserKey(grant.key)
      if(q.op==='identify')return browserProof(key,'mac',row.binding)
      demand(await verifyBrowser(key,'web',row.binding,q.proof))
      demand(grant===this.browsers.find(row.route)&&this.links.get(row.id)===row&&!row.join&&!row.granted)
      row.auth=grant
      row.until=Date.now()+3*minute
      return this.status(row)
    }
    if(q.op==='unlock'||q.op==='temporary')return this.unlock(row,q,file)
    if(q.op==='lock'){
      if(row.local||row===this.owner||row===this.opening)await this.lock(row.local)
      else{this.drop(row);row.granted=false;row.auth=null}
      return true
    }
    if(q.op==='join'||q.op==='enroll'){
      if(q.op==='enroll'){
        demand(row.web&&!this.browsers.find(row.route)&&typeof q.token==='string'&&/^[A-Za-z0-9+/]{43}=$/.test(q.token))
      }
      demand(!row.local&&!row.granted&&!row.join)
      demand(!this.owner?.web,'Ce coffre est déjà ouvert dans un navigateur. Verrouillez-le avant de demander l’accès.')
      row.auth=null
      row.enroll=q.op==='enroll'?q.token:null
      row.refused=false
      row.invite=randomUUID()
      row.join=Date.now()+2*minute
      row.until=row.join+minute
      this.notify()
      return this.status(row)
    }
    if(q.op==='received'){
      demand(this.valid(row)&&uuidValue(q.id)&&q.id===row.receipt&&!this.executing.has(q.id))
      this.log.finish(q.id)
      row.receipt=null
      return true
    }
    if(q.op==='ack'){
      const ownWeb=row.web&&row===this.owner&&this.valid(row)
      demand((ownWeb||row.local&&(!this.owner||this.issuer(row)))&&uuidValue(q.id)&&!this.executing.has(q.id)&&
        this.log.unknown(ownWeb?row.route:'').some(v=>v.id===q.id))
      this.log.finish(q.id)
      return true
    }
    if(q.op==='cancel'){row.planning=null;this.drop(row);return true}
    demand(this.valid(row),closed)
    if(q.op==='decide'||q.op==='remember')return this.decide(row,q)
    if(q.op==='remove'){
      const guest=this.guest(q.id)
      demand(this.issuer(row)&&guest?.granted)
      this.detach(guest)
      return true
    }
    demand(!this.reopen,'Liste des titres indisponible. Verrouillez le coffre et rouvrez-le sur le Mac.')
    if(q.op==='prepare')return this.prepare(row,q)
    if(q.op==='apply')return this.apply(row,q)
    if(q.op==='actions'){
      demand(this.peers.some(p=>p.id===q.target))
      const list=await this.deliver(q.target,{op:'actions',target:q.target})
      demand(this.valid(row)&&Array.isArray(list)&&list.length<=24)
      return list.filter(p=>safeLabel(p.id)&&safeLabel(p.name)).map(({id,name})=>({id,name}))
    }
    demand(q.op==='search'&&this.reader&&typeof q.query==='string'&&q.query.length<=150)
    const items=[],query=q.query.toLocaleLowerCase()
    for(const [id,name]of this.entries){
      if(name.toLocaleLowerCase().includes(query))items.push({id,name})
      if(items.length===30)break
    }
    return items
  }
}
