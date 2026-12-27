// Une seule fenêtre du coffre par Bureau. Aucun identifiant d'entrée ou
// contenu confidentiel n'est placé dans la conversation ou son stockage.
import { $,state as s,agent,icon,esc,button,go,register,toast,dialog,closeDialog,input,select,
  submit,note,waiting,stamp,errorHtml,row } from './ui.mjs'
import { browser,current,viewEpoch,stations,vaultRequest } from './client.mjs'
import { enroll,authenticate } from './vault-browser.mjs'
import { exchange } from './vault-packet.mjs'
import { guardText,scanSecrets } from './secret-text.mjs'

let link,connecting,panel,access=false,request=false,epoch=0
const closing='La conversation a changé. Rouvrez le coffre pour vérifier la destination.'
const unknown='Résultat inconnu. Vérifiez la destination et le coffre avant tout nouvel essai.'
const label=()=>stations?.vault?.label||'Mac'
const broadcast=()=>document.documentElement.hasAttribute('data-diffusion')
const refresh=()=>go('header').catch(()=>{})
const tip='Coffre. Rechercher une entrée ou utiliser une clé sans l’envoyer dans le message. Raccourci /secret.'
export function vaultButtons(){
  if(!stations?.vault&&!stations?.vaultIssue)return ''
  return button('vault','KeyRound','',request?'Une autorisation attend votre décision dans le coffre.':tip,
    'vaultTool'+(request?' needsReply':access?' isOn':''),'','','Coffre')+
    (access?button('vaultLock','LockKeyhole','',stations.vault.local||link?.verified?'Verrouiller le coffre sur tous les appareils.':'Fermer l’accès au coffre sur cet appareil.',
      'vaultLock','','',stations.vault.local||link?.verified?'Verrouiller':'Fermer l’accès'):'')
}
export function vaultNotice(){
  if(!stations?.vault?.local)return
  request=true
  refresh()
  if(panel)panel.poll()
  else if(!broadcast())toast('Une demande attend votre décision dans le coffre.')
}
function setStatus(status){
  const pending=!!status?.requests?.length,active=!!status?.open
  if(access===active&&request===pending)return
  access=active
  request=pending
  refresh()
}
async function connect(){
  const n=epoch
  const channel=await (connecting??=exchange(vaultRequest))
  if(epoch!==n)throw Error('La fenêtre du coffre a changé.')
  link=channel
  return channel
}
function reset(){
  ++epoch
  connecting=null
  link=null
  setStatus(null)
}
export async function lockVault(){
  const previous=link
  if(panel){panel.dispose(false);closeDialog()}
  reset()
  try{
    const ch=previous||await connect()
    await ch.ask({op:'lock'})
    if(link===ch)reset()
    return ch.local||ch.verified?'Coffre verrouillé.':'Accès fermé sur cette fenêtre.'
  }catch{
    reset()
    throw Error('Verrouillage non confirmé. Vérifiez le coffre sur '+label()+'.')
  }
}
function command(key,title,symbol='',style='outlined',id=''){
  return '<button type="button" class="bt '+style+'" data-v="'+key+'" data-ref="'+esc(id)+'">'+icon(symbol)+'<span>'+esc(title)+'</span></button>'
}
function describe(h,targets=[]){
  const a=h.action,target=targets.find(item=>item.id===h.target)?.label||h.target
  const current=h.context||{}
  return '<div class="vaultDetails">'+row('Conversation',current.threadName)+row('Agent',current.agentName)+
    row('Poste du fil',current.post)+row(h.mode==='save'?'Nouvelle entrée':'Source',h.name)+row('Destination',target)+
    (a?.kind==='get'?row('Adresse',a.url)+row('En-tête',a.header==='bearer'?'Authorization · Bearer':'X-API-Key'):
      a?row('Programme',a.name)+row('Chemin',a.program):row('Action','Enregistrer dans KeePassXC'))+'</div>'
}
function place(){
  const name=value=>{
    if(typeof value!=='string'||!value.trim())return
    const safe=scanSecrets(value).text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim()
    return safe.length>100?Array.from(safe).slice(0,49).join('')+'…':safe||undefined
  }
  return {post:current?.id,thread:s.f?.id||'bureau',agent:s.f?.target||'utilisateur',
    threadName:name(s.f?.title)||(!s.f?'Hors conversation':'Sans titre'),agentName:name(agent(s.f?.target)?.name)}
}
const hour=ts=>new Date(ts).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit',second:'2-digit'})
const line=(...items)=>'<div class="line wrap vaultLine">'+items.join('')+'</div>'
const security='autocomplete="off" autocapitalize="off" spellcheck="false" autocorrect="off"'
const secretField=label=>input('value',label,'','type="password" maxlength="4096" autocomplete="new-password" spellcheck="false" required')
function checkValue(value){
  if(typeof value!=='string'||!value||new TextEncoder().encode(value).length>4096||/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))
    throw Error('Utilisez une seule valeur sur une ligne, sans caractère de contrôle.')
  return value
}
function actionResult(value){
  if(value.kind==='saved')return 'Entrée enregistrée dans KeePassXC.'+(value.reopen?' Rouvrez le coffre pour actualiser les titres.':'')
  if(value.kind==='get')return 'Le service a répondu avec le code HTTP '+value.status+'.'
  return (value.status?'Le programme a renvoyé le code '+value.status+'.':'Le programme a terminé sans erreur.')+
    (value.hidden?' Une valeur a été masquée dans la sortie.':'')
}

class VaultPanel {
  constructor(values){
    this.epoch=viewEpoch
    this.tag=JSON.stringify(place())
    this.valid=()=>this.d.isConnected&&panel===this&&!broadcast()
    this.d=dialog('Coffre','<div class="vaultBanner"></div><div class="vaultAlerts"></div><div class="vaultBody stack"></div>'+
      '<div class="vaultError" role="status"></div>','vaultDialog',()=>this.dispose())
    this.d.addEventListener('click',e=>{
      const b=e.target.closest('[data-v]')
      if(!b||b.disabled)return
      if(b.dataset.v==='lock')return void this.lock()
      if(b.dataset.v==='close')return closeDialog()
      this.run(()=>this.command(b.dataset.v,b.dataset.ref))
    })
    this.d.addEventListener('submit',e=>{
      e.preventDefault()
      const f=e.target
      if(!this.busy)this.run(()=>this.submit(f))
    })
    this.body=$('.vaultBody',this.d)
    this.body.innerHTML=waiting('Vérification du coffre')
    this.many=values.length>1
    this.pasted=values.length===1?values[0]:null
    values.length=0
  }
  dispose(cancel=true){
    if(this.disposed)return
    this.disposed=true
    this.pendingKey=null
    clearInterval(this.interval)
    this.pasted=null
    this.entry=null
    this.clean()
    if(panel===this)panel=null
    if(cancel&&this.ch&&(this.status?.join||this.status?.hold||this.preparing))
      this.ch.ask({op:'cancel'}).catch(()=>{})
  }
  clean(){
    for(const field of this.d.querySelectorAll('input'))field.value=''
  }
  same(){
    if(!this.valid()||viewEpoch!==this.epoch||this.tag!==JSON.stringify(place()))throw Error(closing)
  }
  async lock(){
    try{toast(await lockVault())}catch(e){toast(e.message,true)}
  }
  async run(fn){
    if(this.busy||!this.valid())return
    this.busy=true
    this.body.inert=true
    this.body.setAttribute("aria-busy","true")
    $('.vaultError',this.d).replaceChildren()
    const before=this.body.firstElementChild
    try{await fn()}
    catch(e){
      if(!this.valid())return
      this.error(e)
    }finally{
      this.busy=false
      this.body.inert=false
      this.body.removeAttribute("aria-busy")
      if(this.valid()&&this.body.firstElementChild!==before)$('input:not([type=hidden])',this.body)?.focus()
    }
  }
  error(e){
    if(!this.valid())return
    $('.vaultError',this.d).innerHTML=errorHtml(e)
    if(!this.ch||!this.status||!this.body.childElementCount||$('.waiting',this.body))
      this.body.innerHTML=line(command('retry','Revérifier','RefreshCw'))
  }
  paint(html){
    if(!this.valid())return
    this.clean()
    this.body.innerHTML=html
    $('.modalBody',this.d).scrollTop=0
  }
  async start(){
    if(!stations?.vault){
      this.paint(note('Le coffre n’est pas configuré sur ce poste.'+(this.pasted||this.many?' Le collage reste masqué.':'')))
      this.pasted=null
      return
    }
    try{
      this.ch=await connect()
      this.same()
      this.status=await this.ch.ask({op:'status'})
      if(browser){
        if(this.status.local)throw Error('Vérifiez la liaison au Mac.')
        if(!this.ch.verified)this.status=await authenticate(this.ch,this.status)
      }
    }catch(error){
      if(this.valid())reset()
      throw error
    }
    if(!this.valid())return
    clearInterval(this.interval)
    this.interval=setInterval(()=>this.poll(),2400)
    this.show()
  }
  async poll(){
    if(!this.valid()||this.busy||this.polling||!this.ch||document.hidden||this.finished)return
    const old=this.status
    if(!old||!(old.join||old.open||old.webOpen||request))return
    this.polling=true
    try{
      const data=await this.ch.ask({op:'status'})
      if(!this.valid()||this.status!==old||this.busy)return
      if(this.pairing&&old.join&&!data.join){
        if(data.grant===old.invite)return this.compare()
        this.pairing=false
        this.pendingKey=null
      }
      this.status=data
      if(old.webOpen!==data.webOpen||old.open!==data.open||old.reader!==data.reader||old.join!==data.join||old.hold?.id!==data.hold?.id||
         old.hold?.approved!==data.hold?.approved||this.waitDecision&&!data.requests?.length||
         data.requests?.length&&this.body.querySelector('[name=find]')?.value==='')this.show()
      else this.banner()
    }catch{
      if(!this.valid()||this.busy||this.status!==old)return
      if(this.pairing){
        // Le Mac a pu verrouiller sa fenêtre juste après l’accord.
        try{
          reset()
          const next=await connect()
          const info=await next.ask({op:'status'})
          if(this.valid()&&info.grant===old.invite)return this.compare()
        }catch{/* La fermeture seule ne confirme aucune autorisation. */}
      }
      if(!this.valid()||this.status!==old)return
      this.pendingKey=null
      this.pairing=false
      this.pasted=null
      this.status=null
      this.ch=null
      reset()
      this.paint('')
      this.error(Error('Accès interrompu. Vérifiez la session du coffre sur '+label()+'.'))
    }finally{this.polling=false}
  }
  paired(){
    this.status=null
    reset()
    this.paint(note('Navigateur autorisé. Verrouillez le coffre dans l’autre fenêtre avant de l’ouvrir ici.')+
      line(command('reconnect','Continuer','KeyRound','primary')))
  }
  compare(){
    this.pairing=false
    this.status=null
    reset()
    this.paint(note('Sur le Mac, vérifiez que vous avez autorisé ce même code pour ce navigateur.')+
      '<code class="vaultPair">'+esc(this.ch.mark)+'</code>'+
      line(command('close','Annuler'),command('match','Les codes correspondent','Check','primary')))
  }
  banner(){
    const st=this.status
    setStatus(st)
    const head=$('.vaultBanner',this.d)
    const info=line(icon(st.open?'LockKeyholeOpen':'LockKeyhole',17),
      '<strong>'+esc(label())+'</strong><span class="vaultKind">'+(st.open?(st.reader?'KeePassXC':'Usage temporaire'):'Verrouillé')+'</span>',
      st.open?command('lock',st.local||st.webOwner?'Verrouiller':'Fermer l’accès','LockKeyhole','small outlined'):'')
    if(this.lastInfo!==info){head.innerHTML=info;this.lastInfo=info}
    const pending=$('.vaultAlerts',this.d)
    const browsers=(st.browsers||[]).map(b=>line('<span>'+esc(b.source)+' · '+esc(stamp(b.at))+'</span>',
      '<code>'+esc(b.mark)+'</code>',command('revoke','Révoquer','','small outlined',b.id))).join('')
    const items=(browsers?'<section class="vaultReview"><h3>Navigateurs autorisés pour KeePassXC</h3>'+browsers+'</section>':'')+
      (st.requests||[]).map(r=>'<section class="vaultReview"><h3>'+esc(r.source)+'</h3>'+
      (r.mode?describe(r,st.targets):r.enroll?note('Comparez le code. Ce navigateur pourra ouvrir cette base avec son mot de passe et confirmer les utilisations sans revenir sur le Mac.'):note('Vérifiez que ce code est affiché sur l’autre appareil.'))+
      line('<code>'+esc(r.mark)+'</code>','<small>Expire à '+esc(hour(r.expires))+'</small>')+
      (st.open?line(command('refuse','Refuser','','outlined small',r.id),r.enroll?
        (st.reader?command('remember','Autoriser ce navigateur','','primary small',r.id):note('Ouvrez une base sur le Mac pour autoriser ce navigateur.')):
        command('approve',r.mode?'Autoriser une fois':'Autoriser la fenêtre','','primary small',r.id)):'')+'</section>').join('')+
      (st.unknown||[]).map(r=>'<section class="vaultReview">'+note('Action du '+stamp(r.started)+' sans confirmation. Vérifiez son résultat à destination.')+
        (st.local||st.webOwner?command('ack','J’ai vérifié','','outlined small',r.id):note('Confirmez cette vérification sur '+label()+'.'))+'</section>').join('')
    if(this.lastAlerts!==items){pending.innerHTML=items;this.lastAlerts=items}
  }
  async read(){
    const state=await this.ch.ask({op:'status'})
    if(!this.valid())return
    this.status=state
    this.show()
  }
  show(){
    if(!this.valid())return
    this.banner()
    const st=this.status
    if(this.many){
      this.pasted=null
      return this.paint(note('Plusieurs valeurs ont été masquées. Utilisez /secret pour en remettre une seule à la fois.')+
        line(command('close','Fermer')))
    }
    if(!st.open){
      this.entry=null
      return this.closed()
    }
    if(st.hold)return this.confirm(st.hold)
    this.waitDecision=!!st.requests?.length&&!this.pasted
    if(this.waitDecision)return this.paint('')
    if(st.refused)return this.paint(note('Demande refusée ou expirée. Aucune valeur transmise.')+line(command('close','Fermer')))
    return this.choices()
  }
  closed(){
    const st=this.status
    const pasted=this.pasted?'<div class="vaultSuccess">'+icon('ShieldCheck')+'Clé isolée du message</div>':''
    if(st.webOpen)return this.paint(note('Le coffre est ouvert depuis un navigateur. Vous pouvez verrouiller la base à distance.')+
      line(command('lock','Verrouiller','LockKeyhole')))
    if(browser&&this.ch.verified&&!st.join){
      if(st.occupied)return this.paired()
      return this.paint(pasted+'<form class="stack" data-form="webUnlock" autocomplete="off">'+
        secretField('Mot de passe de la base KeePassXC')+
        note('Vous confirmerez chaque utilisation ici. Le coffre se verrouille après 30 minutes sans activité.')+
        line(submit('Déverrouiller'))+'</form>')
    }
    if(!st.local)return this.paint(pasted+(st.join?
      note(this.pairing?'Sur le Mac, ouvrez la base et comparez ce code avant d’autoriser le navigateur.':'Sur le Mac, ouvrez le coffre et comparez ce code avant d’autoriser cette fenêtre.')+
        '<code class="vaultPair">'+esc(this.ch.mark)+'</code>'+note('Cette demande expire à '+hour(st.join)+'.')+line(command('close','Annuler')):
      note(st.refused?'Accès refusé ou expiré.':st.missing?'Clé locale absente. Révoquez ce navigateur sur le Mac avant de l’associer à nouveau.':
        'Pour un accès ponctuel, ouvrez le coffre sur le Mac et comparez les codes.')+
        line(command('join','Demander l’accès','KeyRound','primary'))+
        (browser&&st.browser&&!st.grant?'<div class="vaultDivider"><h3>Sur un navigateur personnel</h3>'+
          note('Après votre accord sur le Mac, vous pourrez ouvrir cette base et confirmer chaque utilisation ici.')+
          line(command('enroll','Associer ce navigateur','KeyRound'))+'</div>':'')))
    this.paint(pasted+'<form class="stack" data-form="unlock" autocomplete="off">'+
      secretField('Mot de passe de la base KeePassXC')+note('Choisissez votre fichier .kdbx sur ce Mac. Le coffre se verrouille à la fermeture de la fenêtre du Bureau.')+
      line(submit('Choisir le fichier et ouvrir'))+'</form>'+
      '<div class="vaultDivider">'+command('temporary',this.pasted?'Utiliser une fois sans enregistrer':'Utiliser une valeur sans ouvrir de base','Timer','')+'</div>')
  }
  choices(){
    const st=this.status
    this.entry=null
    const users=(st.authorized||[]).map(u=>line('<span>'+esc(u.source)+'</span><code>'+esc(u.mark)+'</code>',command('remove','Retirer l’accès','','small outlined',u.id))).join('')
    const shared=users?'<div class="vaultDivider"><h3>Appareils autorisés</h3>'+users+'</div>':''
    if(this.pasted){
      this.paint('<div class="vaultSuccess">'+icon('ShieldCheck')+'Valeur isolée du message</div>'+
        note('La clé reste hors de la conversation. Fermez pour l’abandonner.')+
        line(command('use','Utiliser une fois','Send','primary'),...(st.reader?[command('save','Enregistrer dans KeePassXC','KeyRound')]:[]))+shared)
      return
    }
    this.paint((st.reader?input('find','Rechercher une entrée','',security+' placeholder="Titre ou groupe" maxlength="150"')+
      '<div class="vaultResults" aria-live="polite"></div>'+
      (st.skipped?note('Certaines entrées ambiguës ou non prises en charge sont masquées. Vérifiez leurs noms dans KeePassXC.'):''):'')+
      line(command('new','Saisir une valeur','Plus'))+shared)
    const field=$('[name=find]',this.d)
    if(field){
      let ticket=0
      const search=async()=>{
        const n=++ticket
        try{
          const answer=await this.ch.ask({op:'search',query:field.value})
          if(ticket!==n||!this.valid()||!field.isConnected)return
          $('.vaultResults',this.d).innerHTML=answer.length?answer.map(item=>
            command('entry',item.name,'KeyRound','vaultChoice',item.id)).join(''):note('Aucune entrée trouvée.')
        }catch(e){if(field.isConnected)this.error(e)}
      }
      field.oninput=search
      search()
    }
  }
  chooseTarget(){
    const choices=this.status.targets.map(p=>[p.id,p.label])
    const selected=choices.some(p=>p[0]===current?.id)?current.id:''
    this.paint(row('Source',this.entry?.name||'Valeur saisie')+
      '<form class="stack" data-form="use" autocomplete="off">'+select('target','Exécuter sur',[['','Choisir un poste',true],...choices],selected,'required')+
      '<div class="vaultActions stack"></div></form>')
    const selectTarget=$('[name=target]',this.d)
    const host=$('.vaultActions',this.d)
    const refresh=async()=>{
      const dest=selectTarget.value
      if(!dest)return
      host.innerHTML=waiting('Lecture des actions disponibles')
      try{
        const list=await this.ch.ask({op:'actions',target:dest})
        if(!host.isConnected||dest!==selectTarget.value)return
        const remoteFields=input('url','Adresse HTTPS publique','','type="url" required placeholder="https://service.example/etat" maxlength="600" '+security)+
          select('header','Authentification',[['bearer','Authorization · Bearer'],['x-api-key','X-API-Key']],'bearer')+
          note('Requête de lecture seule (GET), sans paramètre ni redirection. Seul le code de réponse revient.')
        host.innerHTML=(list.length?select('program','Action',[['','Requête HTTPS'],...list.map(i=>[i.id,i.name])],''):'')+
          '<div class="vaultRemote stack"></div>'+line(command('back','Retour','ArrowLeft'),submit('Vérifier'))
        const program=$('[name=program]',host)
        const draw=()=>{$('.vaultRemote',host).innerHTML=program?.value?
          note('Ce programme autorisé recevra la valeur sur son entrée standard. Sa sortie ne sera pas publiée.'):remoteFields}
        if(program)program.onchange=draw
        draw()
      }catch{
        if(host.isConnected&&dest===selectTarget.value)host.innerHTML=errorHtml('Poste indisponible. Vérifiez la liaison ou choisissez un autre poste.')+
          line(command('back','Retour','ArrowLeft'),command('use','Revérifier','RefreshCw'))
      }
    }
    selectTarget.onchange=refresh
    refresh()
  }
  confirm(h){
    this.paint('<h3>'+(h.mode==='save'?'Enregistrer cette valeur ?':'Autoriser cette utilisation ?')+'</h3>'+
      describe(h,this.status.targets)+
      (h.approved?note(h.mode==='save'?'Une nouvelle entrée sera ajoutée à la base ouverte.':
        'La destination recevra la valeur. Aucun message ne sera envoyé à l’agent.'):
        note('Confirmez cette utilisation sur '+label()+'.')+'<code class="vaultPair">'+esc(this.ch.mark)+'</code>')+
      line(command('cancel','Annuler'),...(h.approved?[command('apply',h.mode==='save'?'Enregistrer':'Utiliser une fois','Check','primary',h.id)]:[])))
  }
  async prepare(q){
    this.same()
    this.preparing=true
    try{
      const payload=this.entry?{entry:this.entry.id}:{pasted:checkValue(this.pasted)}
      const h=await this.ch.ask({op:'prepare',context:place(),...q,...payload})
      this.same()
      this.status.hold=h
      this.confirm(h)
    }finally{this.preparing=false}
  }
  async submit(f){
    this.same()
    const field=f.elements
    const action=f.dataset.form
    if(action==='unlock'||action==='webUnlock'||action==='manual'){
      const value=field.value.value
      field.value.value=''
      checkValue(value)
      if(action==='manual'){
        this.pasted=value
        return this.choices()
      }
      if(browser&&(action!=='webUnlock'||!this.ch.verified))throw Error('Vérifiez votre navigateur sur le Mac.')
      try{this.status=await this.ch.ask({op:'unlock',password:value},!browser)}
      catch(e){
        if(browser){this.status=null;this.ch=null;reset();this.clean()}
        throw e
      }
      if(!this.valid())return this.ch.ask({op:'lock'})
      return this.show()
    }
    if(action==='save'){
      const name=field.titleEntry.value.trim()
      if(name.includes(this.pasted))throw Error('Choisissez un titre distinct de la valeur.')
      guardText(name)
      return this.prepare({mode:'save',name})
    }
    const program=field.program?.value
    if(!program){
      if(!field.url)throw Error('Sélectionnez le poste et son action.')
      const url=field.url.value.trim()
      guardText(url)
      if(!/^https:\/\/[a-z0-9.-]+(\/[a-zA-Z0-9._~/-]*)?$/.test(url)||(this.pasted&&url.includes(this.pasted)))
        throw Error('Indiquez une adresse HTTPS publique, sans identifiant, clé ni paramètres.')
    }
    return this.prepare({mode:'use',target:field.target.value,action:program?{kind:'program',id:program}:
      {kind:'get',url:field.url.value.trim(),header:field.header.value}})
  }
  async command(key,id){
    if(key==='retry')return this.start()
    this.same()
    switch(key){
      case 'match':
        await this.pendingKey()
        this.pendingKey=null
        if(!this.valid())return
        this.ch=null
        return this.start()
      case 'reconnect':
        this.ch=null
        return this.start()
      case 'enroll':
        this.preparing=true
        try{
          const {result,save}=await enroll(this.ch)
          this.status=result
          this.pendingKey=save
          this.pairing=true
          if(!this.valid())return this.ch.ask({op:'cancel'})
          return this.show()
        }finally{this.preparing=false}
      case 'temporary':
      case 'join':
        this.preparing=true
        try{
          this.status=await this.ch.ask({op:key})
          if(!this.valid()&&key==='temporary')return this.ch.ask({op:'lock'})
          return this.show()
        }finally{this.preparing=false}
      case 'remember':
        await this.ch.ask({op:'remember',id,yes:true})
        return this.read()
      case 'revoke':
      case 'remove':
      case 'ack':
      case 'approve':
      case 'refuse':
        if(['approve','refuse'].includes(key))await this.ch.ask({op:'decide',id,yes:key==='approve'})
        else await this.ch.ask({op:key,id})
        return this.read()
      case 'new':
        return this.paint('<form class="stack" data-form="manual" autocomplete="off">'+secretField('Valeur confidentielle')+
          note('Elle restera hors de la conversation et du brouillon.')+line(command('back','Retour','ArrowLeft'),submit('Continuer'))+'</form>')
      case 'save':
        return this.paint('<form class="stack" data-form="save" autocomplete="off">'+
          input('titleEntry','Titre de la nouvelle entrée','',security+' maxlength="150" required')+
          line(command('back','Retour','ArrowLeft'),submit('Vérifier'))+'</form>')
      case 'entry':
        this.entry={id,name:[...this.d.querySelectorAll('[data-v=entry]')].find(el=>el.dataset.ref===id)?.textContent}
        return this.chooseTarget()
      case 'use':
        return this.chooseTarget()
      case 'back':
        return this.choices()
      case 'cancel':
        await this.ch.ask({op:'cancel'})
        return this.read()
      case 'apply':{
        const h=this.status?.hold
        if(!h?.approved||h.id!==id||h.expires<=Date.now())throw Error('Confirmation expirée. Vérifiez le poste avant de recommencer.')
        this.status.hold=null
        this.pasted=null
        this.finished=true
        this.paint(waiting('Attente de la confirmation'))
        let result
        try{
          result=await this.ch.ask({op:'apply',id,context:place()})
        }catch(e){
          this.paint(line(command('close','Fermer')))
          throw Error(/fichier a changé|Lecture impossible|Ajout non confirmé|Aucun envoi|Aucun ajout|Coffre occupé|en cours sur cet appareil|Liste des titres/.test(e.message)?e.message:unknown)
        }
        if(!this.valid())return
        this.same()
        const success=result.kind==='saved'||(result.kind==='program'?result.status===0:result.status>=200&&result.status<300)
        this.paint('<div class="'+(success?'vaultSuccess':'problem')+'">'+icon(success?'CircleCheck':'CircleAlert')+
          '<span>'+esc(actionResult(result))+'</span></div>'+line(command('close','Fermer','','primary')))
        // La réponse peut avoir traversé le réseau sans atteindre l'écran.
        // Un autre fil, la fermeture ou l'arrière-plan conservent le reçu.
        if(!document.hidden)await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
        this.same()
        if(document.hidden||!this.body.isConnected)throw Error('Résultat à confirmer sur '+label()+'.')
        try{await this.ch.ask({op:'received',id})}
        catch{throw Error('Le résultat reste à vérifier dans le coffre sur '+label()+'.')}
        return
      }
    }
  }
}

export function startVault(){
  register({
    vault(values){
      if(broadcast()||panel?.valid())return
      panel=new VaultPanel(Array.isArray(values)?values:[])
      panel.run(()=>panel.start())
    },
    vaultLock:async()=>toast(await lockVault())
  })
  window.addEventListener('pagehide',()=>{
    panel?.dispose()
    const old=link,oldAccess=access
    reset()
    if(old&&(!old.local||oldAccess))old.ask({op:'lock'}).catch(()=>{})
  })
}
