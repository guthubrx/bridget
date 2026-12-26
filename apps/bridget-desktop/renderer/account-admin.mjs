import { $,all,api,esc,button,dialog,formDialog,check,input,select,toast,waiting,empty,closeDialog,note,go,register,stamp,options,fail,actForm,submit,errorHtml } from './ui.mjs'
import { billing,providerURL } from './billing.mjs'
import { labelOfMachine,labelOfEngine,plural } from './metrics.mjs'

const send=q=>api.subscription(q)
const subject=r=>JSON.stringify({engine:r.engine,email:r.email})
const external=(engine,url,label)=>button('providerPage','ExternalLink',label,'Ouvrir la page officielle dans le navigateur.','small outlined',JSON.stringify({engine,url}))
const resetPage={claude:'https://claude.ai/settings/usage',codex:'https://chatgpt.com/codex/settings/usage'}
const dateValue=at=>{
  if(!at)return ''
  const date=new Date(at*1000)
  return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,10)
}
export function accountActions(r){
  if(!r.email||!Object.hasOwn(billing,r.engine))return ''
  const plan=[r.plan,r.price!=null&&r.price+' '+r.currency+'/mois'].filter(Boolean).join(' · ')
  return (plan?'<div class="ovQuiet">'+esc(plan)+'</div>':'')+
    '<div class="ovFlex ovAdmin">'+button('accountEdit','Pencil','Modifier le forfait','Modifier les informations suivies par Bridget pour '+r.email+'.','small outlined',subject(r))+
    button('accountRefresh','RefreshCw','','Demander un nouveau relevé pour '+r.email+'.','small',subject(r),'','Actualiser '+r.email)+
    (r.resets>0&&resetPage[r.engine]?button('accountReset','Zap','Recharger','Vérifier le compte avant l’activation chez le fournisseur.','small outlined',subject(r)):'')+'</div>'
}
function updated(message){
  toast(message)
  go('refreshOverview').catch(fail)
}
async function load(title,q,show){
  const d=dialog(title,waiting('Lecture des réglages…'))
  try{
    const data=await send(q)
    if(d.isConnected)show(data)
  }catch(e){if(d.isConnected) $('.modalBody',d).innerHTML=errorHtml(e)}
}
function edit(id){
  const a=JSON.parse(id),engine=a.engine,title='Forfait · '+labelOfEngine(engine)
  return load(title,{...a,op:'details'},({profile:p,presets})=>{
    const renewal=dateValue(p.at)
    const reset=providerURL(engine,p.url)||resetPage[engine]
    const form=formDialog(title,'<strong>'+esc(a.email)+'</strong>'+
      (presets.length?select('preset','Tarifs proposés',[['','Saisie libre'],...presets.map(([label,price,currency],i)=>[String(i),label+' · '+price+' '+currency])],''):'')+
      input('plan','Forfait',p.plan,'maxlength="80"')+
      '<div class="subscriptionFields">'+input('price','Prix mensuel',p.price??'','type="number" min="0" max="1000000" step="1"')+
      select('currency','Devise',['$','€'],p.currency)+'</div>'+
      input('at',p.cancelled?'Fin de l’abonnement':'Prochain renouvellement',renewal,'type="date" max="2099-12-31"')+
      check('cancelled','Résiliation déjà confirmée par le fournisseur',p.cancelled)+
      note('Ces informations servent au suivi dans Bridget. Pour modifier la facturation ou utiliser une recharge, ouvrez le site du fournisseur.')+
      '<div class="line">'+external(engine,billing[engine],'Facturation')+(reset?external(engine,reset,'Recharges'):'')+'</div>'+
      (reset?'<details><summary>Lien de recharge personnalisé</summary>'+input('url','Adresse officielle',p.url,'type="url"')+'</details>':''),
      'Enregistrer',async v=>{
        const at=v.at===renewal?p.at:v.at?new Date(v.at+'T12:00:00').getTime()/1000:null
        const profile={plan:v.plan.trim(),price:v.price===''?null:Number(v.price),currency:v.currency,at,cancelled:!!v.cancelled,url:v.url?.trim()||''}
        await send({...a,op:'save',before:p,profile})
        updated('Forfait enregistré dans Bridget.')
      })
    const f=form.elements
    if(f.preset)f.preset.onchange=()=>{
      if(f.preset.value==='')return
      const [plan,price,currency]=presets[Number(f.preset.value)]
      f.plan.value=plan
      f.price.value=price??''
      f.currency.value=currency
    }
    f.cancelled.onchange=()=>{
      f.at.required=f.cancelled.checked
      f.at.previousElementSibling.textContent=f.at.required?'Fin de l’abonnement':'Prochain renouvellement'
    }
    f.cancelled.onchange()
  })
}
function recharge(id){
  const a=JSON.parse(id),title='Recharger · '+labelOfEngine(a.engine)
  return load(title,{...a,op:'details'},({profile})=>{
    const url=providerURL(a.engine,profile.url)||resetPage[a.engine]
    formDialog(title,'<strong>'+esc(a.email)+'</strong>'+note('Vérifiez cette adresse chez le fournisseur avant d’activer la recharge. Puis revenez ici pour contrôler le solde.')+
      external(a.engine,url,'Ouvrir les recharges'),'Actualiser le solde',async()=>{
        const {observed}=await send({...a,op:'refresh'})
        updated(observed?'Dernier relevé le '+stamp(observed*1000):'Nouveau relevé indisponible.')
      })
  })
}
function routing(engine){
  const title='Prochaine mission · '+labelOfEngine(engine)
  return load(title,{engine,op:'policy'},({policy,choices})=>{
    const order=[...new Set([...policy.order.filter(a=>choices.includes(a)),...choices])]
    const form=formDialog(title,
      note('Zéro gâchis privilégie les quotas à consommer avant leur échéance. Relais suit votre ordre de préférence. Manuel privilégie une adresse.')+
      select('mode','Choix du compte',[['auto','Automatique · Zéro gâchis'],['relay','Relais'],['manual','Manuel']],policy.mode)+
      select('email','Compte prioritaire',[['','Sélectionner une adresse'],...new Set(choices)],policy.pinned)+
      '<div class="stack relayOrder">'+order.map((a,i)=>select('priority'+i,'Priorité '+(i+1),choices,a)).join('')+'</div>'+
      '<p class="note" role="status"></p><strong>Tout le parc</strong>'+note(policy.machines.map(labelOfMachine).join(' · '))+
      note('Appliquer ce réglage réactive les connexions compatibles de ce fournisseur sur ces machines. Les sessions ouvertes gardent leur compte.'),
      'Appliquer au parc',async v=>{
        const chosen=order.map((_,i)=>v['priority'+i])
        if(v.mode==='relay'&&new Set(chosen).size!==order.length)throw Error('Choisissez une adresse différente à chaque rang.')
        await send({op:'switch',engine,before:policy,mode:v.mode,email:v.email,order:chosen})
        updated('Répartition enregistrée.')
      })
    const {email,mode}=form.elements
    mode.onchange=()=>{
      $('.relayOrder',form).hidden=mode.value!=='relay'
      $('[type=submit]',form).disabled=mode.value!=='auto'&&!choices.length
      email.required=mode.value==='manual'
      email.parentElement.hidden=!email.required
      email.disabled=!email.required
      $('[role=status]',form).textContent=mode.value!=='auto'&&!choices.length?'Connectez d’abord un compte.':({auto:'Bridget privilégie les quotas proches de leur remise à zéro. Un forfait résilié gagne en priorité pendant sa dernière semaine et passe en tête les 72 dernières heures si son quota le permet.',
        relay:'Si le quota sur cinq heures devient faible, Bridget peut passer au compte suivant.',
        manual:'Cette adresse sera prioritaire sur les postes compatibles. Un autre compte peut servir si elle est indisponible.'})[mode.value]
    }
    mode.onchange()
  })
}
function login(q){
  const title=labelOfEngine(q.engine)+' · '+labelOfMachine(q.machine)
  const replace=q.op==='replace'
  formDialog(title,'<strong>'+esc(q.email||q.slot)+'</strong>'+note(replace?
    'Cette action déconnecte cette adresse sur cette machine avant de vous identifier. Les autres machines restent inchangées.':
    'Validez la connexion chez le fournisseur. Les autres comptes et machines restent inchangés.'),
    replace?'Déconnecter et remplacer':'Connecter',()=>{startLogin(title,q);return false})
}
const wrongPassword=machine=>Error('Mot de passe refusé par '+labelOfMachine(machine)+'. Rien n’a été conservé.')
const keychainFields=machine=>input('password','Mot de passe de session · '+labelOfMachine(machine),'','type="password" required autocomplete="off" maxlength="1024"')+
  check('remember','Conserver le mot de passe sur '+labelOfMachine(machine),false)+
  note('macOS referme le trousseau après chaque connexion à distance. Conservé, le mot de passe reste sur '+labelOfMachine(machine)+', lisible par votre seul compte. Vous pourrez le faire oublier dans Gérer les machines.')
function clearSecret(form){
  form.elements.password.value=''
  $('#toast').hidden=true // Un refus précédent ne décrit plus cette tentative.
}
function unlock(machine){
  const form=formDialog('Déverrouiller le trousseau',keychainFields(machine),'Déverrouiller',async v=>{
    clearSecret(form)
    const {refused}=await send({op:'keychain',machine,password:v.password,remember:!!v.remember})
    if(refused)throw wrongPassword(machine)
    updated('Trousseau accessible. Vérification des comptes…')
  })
  form.elements.remember.required=true
}
async function startLogin(title,q){
  let timer,ticket,last='',finished=false
  const stop=async()=>{
    clearTimeout(timer)
    if(!ticket||finished)return
    finished=true
    await send({op:'cancel',ticket})
    go('refreshOverview').catch(fail)
  }
  const d=dialog(title,waiting('Préparation de la connexion…'),'',()=>stop().catch(fail))
  const body=$('.modalBody',d)
  const problem=e=>{if(d.isConnected)body.innerHTML=errorHtml(e)}
  async function poll(){
    const r=await send({op:'poll',ticket})
    if(!d.isConnected)return
    if(r.done){
      finished=true
      closeDialog()
      updated(r.refused?wrongPassword(q.machine).message:!r.success?'Connexion non confirmée. Vérifiez le relevé.':r.mismatch?'Une autre adresse a été connectée. Vérifiez les comptes.':'Identification terminée. Vérification des connexions…')
      return
    }
    const key=JSON.stringify(r)
    if(last!==key){
      last=key
      body.innerHTML=r.locked?'<form class="stack"><strong>Trousseau verrouillé</strong>'+keychainFields(q.machine)+submit('Déverrouiller')+'</form>':
        !r.url?waiting('En attente du fournisseur…'):'<div class="stack">'+note('Identifiez-vous dans le navigateur'+(q.op==='connect'?' avec '+q.email:'')+'. Revenez ici après validation.')+
        (r.code?'<div>Code à saisir chez le fournisseur</div><strong class="deviceValue">'+esc(r.code)+'</strong>':'')+
        external(q.engine,r.url,'Ouvrir '+labelOfEngine(q.engine))+
        (r.input?'<form class="stack">'+input('text','Si le fournisseur vous donne un code, collez-le ici','','required autocomplete="off" maxlength="4096"')+submit('Valider le code')+'</form>':'')+'</div>'
      const form=$('form',body)
      if(r.locked){
        actForm(form,async v=>{
          clearSecret(form)
          const {refused}=await send({op:'unlock',ticket,password:v.password,remember:!!v.remember})
          if(refused)throw wrongPassword(q.machine)
        })
        form.elements.password.focus()
      }else if(form)actForm(form,async v=>{
        await send({op:'code',ticket,text:v.text.trim()})
        form.remove()
      })
    }
    timer=setTimeout(()=>poll().catch(problem),1250)
  }
  try{
    const opened=await send(q)
    ticket=opened.ticket
    if(!d.isConnected){await stop();return}
    if(opened.connected){
      finished=true
      closeDialog()
      updated(q.email+' est déjà connecté sur '+labelOfMachine(q.machine)+'.')
      return
    }
    if(opened.choices){
      finished=true
      formDialog(title,'<strong>'+esc(q.email)+'</strong>'+note('Cette adresse a plusieurs connexions sur '+labelOfMachine(q.machine)+'. Choisissez celle à remplacer. Les autres restent connectées.')+
        select('connection','Connexion à remplacer',opened.choices),'Déconnecter et remplacer',v=>{startLogin(title,{...q,connection:v.connection});return false})
      return
    }
    await poll()
  }catch(e){problem(e)}
}
function add(){
  const form=formDialog('Ajouter un compte',select('engine','Fournisseur',['codex','claude','antigravity'].map(k=>[k,labelOfEngine(k)]),'codex')+
    select('machine','Première machine',[],'','required')+input('slot','Nom du profil sur cette machine','','required pattern="[a-z0-9][a-z0-9_\\-]{0,23}" maxlength="24" placeholder="ex. equipe"')+
    note('Utilisez des minuscules, chiffres, tirets ou traits de soulignement. Bridget crée un profil séparé. Vous pourrez ensuite connecter cette adresse sur les autres machines.'),
    'Continuer',v=>{login({...v,op:'add'});return false})
  const {engine,machine}=form.elements
  engine.onchange=async()=>{
    const chosen=engine.value
    machine.innerHTML=options([['','Recherche des machines…']])
    try{
      const data=await send({engine:chosen,op:'hosts'})
      if(engine.value===chosen)machine.innerHTML=options([['',data.machines.length?'Choisir une machine':'Aucune machine disponible'],...data.machines.map(m=>[m,labelOfMachine(m)])])
    }catch(e){if(form.isConnected&&engine.value===chosen){machine.innerHTML=options([['','Lecture impossible']]);fail(e)}}
  }
  engine.onchange()
}
const profileSummary=(p,item)=>{
  if(p)return [p.label,p.engine&&labelOfEngine(p.engine),labelOfMachine(p.machine)].filter(Boolean).join(' · ')
  return [item.connection_id,item.machine_id&&labelOfMachine(item.machine_id)].filter(Boolean).join(' · ')
}
const modelsFreedText=n=>n>0?plural(n,'modèle libéré','modèles libérés'):''
function removeProfiles(){
  const d=dialog('Retirer des profils',waiting('Lecture des profils du parc…'),'wide')
  const body=$('.modalBody',d)
  let profiles=[],byId=new Map()
  const picked=new Set()

  function renderSelect(){
    if(!d.isConnected)return
    if(!profiles.length){
      body.innerHTML=empty('Aucun profil isolé non connecté à retirer',
        'Seuls les profils isolés dont l’état est confirmé non connecté peuvent être retirés ici. Les comptes connectés ou d’état non vérifié ne sont pas proposés.')
      return
    }
    body.innerHTML='<div class="stack">'+
      note('Choisissez jusqu’à seize profils isolés non connectés à vérifier. Bridget contrôle chaque machine avant toute modification. Les dossiers restent conservés sur le disque.')+
      '<div class="historyHits">'+profiles.map(p=>{
        const detail=[p.engine&&labelOfEngine(p.engine),labelOfMachine(p.machine),'Non connecté',p.enabled===false?'Mis de côté':''].filter(Boolean).join(' · ')
        return '<label class="hit archiveRow"><input type="checkbox" value="'+esc(p.id)+'" '+(picked.has(p.id)?'checked':'')+'>'+
          '<span class="grow"><strong>'+esc(p.label)+'</strong><small>'+esc(detail)+'</small></span></label>'
      }).join('')+'</div>'+
      '<div class="line wrap away"><span class="note grow" role="status"></span>'+
      '<div class="line">'+button('dismissDialog','','Annuler','Fermer sans rien modifier.','outlined')+
      '<button type="button" id="removePreviewBtn" class="bt primary" disabled>Vérifier avant retrait</button></div></div></div>'
    const status=$('[role=status]',body),next=$('#removePreviewBtn',body)
    const sync=()=>{
      const n=picked.size
      status.textContent=n>16?'Seize profils au maximum par vérification.':n?plural(n,'profil sélectionné','profils sélectionnés'):'Sélectionnez au moins un profil.'
      next.disabled=n<1||n>16
    }
    for(const box of all('input[type=checkbox]',body))box.onchange=()=>{
      picked[box.checked?'add':'delete'](box.value)
      sync()
    }
    next.onclick=()=>runPreview([...picked])
    sync()
  }

  function itemList(items,showReason=false){
    return '<div class="stack">'+items.map(item=>{
      const name=profileSummary(byId.get(item.connection_id),item)
      const models=modelsFreedText(item.freed_models)
      return '<div class="record"><strong>'+esc(name)+'</strong>'+
        (models?'<small>'+esc(models)+'</small>':'')+
        (showReason&&item.reason?'<p class="note">'+esc(item.reason)+'</p>':'')+'</div>'
    }).join('')+'</div>'
  }

  async function runPreview(connections){
    if(!d.isConnected)return
    body.innerHTML=waiting('Vérification sur chaque machine… Cette étape peut prendre quelques secondes.')
    try{
      const preview=await send({op:'removePreview',connections})
      if(!d.isConnected)return
      const removable=preview.items.filter(i=>i.status==='removable')
      const kept=preview.items.filter(i=>i.status==='kept')
      const absent=preview.items.filter(i=>i.status==='absent')
      const names=removable.map(i=>profileSummary(byId.get(i.connection_id),i))
      const freed=modelsFreedText(preview.freedModels)
      const expected=Object.fromEntries(removable.map(i=>[i.connection_id,i.sha256]))
      body.innerHTML='<div class="stack">'+
        (removable.length?'<h3>'+esc(plural(removable.length,'profil peut être retiré','profils peuvent être retirés'))+
          (freed?' · '+esc(freed):'')+'</h3>'+itemList(removable,false):
          note('Aucun des profils sélectionnés ne peut être retiré.'))+
        (kept.length?'<h3>'+esc(plural(kept.length,'profil conservé','profils conservés'))+'</h3>'+itemList(kept,true):'')+
        (absent.length?'<h3>'+esc(plural(absent.length,'profil déjà absent','profils déjà absents'))+'</h3>'+itemList(absent,true):'')+
        note('Les dossiers correspondants restent conservés sur le disque. Aucun fichier local n’est supprimé.')+
        (removable.length?'<div class="askSection"><strong>Confirmer le retrait</strong><p>Les profils suivants seront retirés de la liste active de Bridget : '+
          esc(names.join(', '))+'.</p></div>':'')+
        '<div class="line wrap end formEnd"><button type="button" id="removeBackBtn" class="bt outlined">Modifier la sélection</button>'+
        (removable.length?'<button type="button" id="removeConfirmBtn" class="bt outlined danger">'+
          esc(removable.length===1?'Retirer ce profil':'Retirer ces '+removable.length+' profils')+'</button>':
          button('dismissDialog','','Fermer','Fermer cette fenêtre.','primary'))+'</div></div>'
      $('#removeBackBtn',body).onclick=renderSelect
      const confirm=$('#removeConfirmBtn',body)
      if(confirm)confirm.onclick=()=>runApply(removable.map(i=>i.connection_id),expected)
    }catch(e){
      if(!d.isConnected)return
      body.innerHTML='<div class="stack">'+errorHtml(e)+
        '<div class="line end formEnd"><button type="button" id="removeBackBtn" class="bt outlined">Retour</button>'+
        button('dismissDialog','','Fermer','Fermer cette fenêtre.','primary')+'</div></div>'
      $('#removeBackBtn',body).onclick=renderSelect
    }
  }

  async function runApply(connections,expected){
    if(!d.isConnected)return
    body.innerHTML=waiting('Retrait des profils en cours sur chaque machine…')
    try{
      const result=await send({op:'removeApply',connections,expected})
      go('refreshOverview').catch(fail)
      if(!d.isConnected)return
      const removed=result.items.filter(i=>i.status==='removed')
      const partial=result.items.filter(i=>i.status==='partial')
      const kept=result.items.filter(i=>i.status==='kept')
      const absent=result.items.filter(i=>i.status==='absent')
      const freed=modelsFreedText(result.freedModels)
      if(removed.length&&!partial.length)toast(plural(removed.length,'profil retiré','profils retirés')+(freed?' · '+freed:'')+'.')
      body.innerHTML='<div class="stack">'+
        (removed.length?'<h3>'+esc(plural(removed.length,'profil retiré','profils retirés'))+
          (freed?' · '+esc(freed):'')+'</h3>'+itemList(removed,false)+
          note('Les dossiers correspondants restent conservés sur le disque.'):'')+
        (partial.length?'<div class="askSection"><h3>'+esc(plural(partial.length,'retrait à terminer','retraits à terminer'))+'</h3>'+
          note('Refaites l’aperçu puis relancez pour terminer le retrait sur la liste commune.')+
          itemList(partial,true)+'</div>':'')+
        (kept.length?'<h3>'+esc(plural(kept.length,'profil conservé','profils conservés'))+'</h3>'+itemList(kept,true):'')+
        (absent.length?'<h3>'+esc(plural(absent.length,'profil déjà absent','profils déjà absents'))+'</h3>'+itemList(absent,true):'')+
        (!removed.length&&!partial.length&&!kept.length&&!absent.length?note('Aucun profil n’a été modifié.'):'')+
        '<div class="line wrap end formEnd">'+
        (partial.length?'<button type="button" id="removeRetryBtn" class="bt primary">Refaire l’aperçu pour terminer</button>':'')+
        button('dismissDialog','','Fermer','Fermer cette fenêtre.',partial.length?'outlined':'primary')+'</div></div>'
      const retry=$('#removeRetryBtn',body)
      if(retry)retry.onclick=()=>runPreview(partial.map(i=>i.connection_id))
    }catch(e){
      if(!d.isConnected)return
      body.innerHTML='<div class="stack">'+errorHtml(e)+
        '<div class="line end formEnd"><button type="button" id="removeRetryBtn" class="bt outlined">Refaire l’aperçu</button>'+
        button('dismissDialog','','Fermer','Fermer cette fenêtre.','primary')+'</div></div>'
      $('#removeRetryBtn',body).onclick=()=>runPreview(connections)
    }
  }

  send({op:'removable'}).then(({profiles:rows})=>{
    if(!d.isConnected)return
    profiles=(rows||[]).slice().sort((a,b)=>a.label.localeCompare(b.label,'fr')||a.machine.localeCompare(b.machine,'fr'))
    byId=new Map(profiles.map(p=>[p.id,p]))
    renderSelect()
  }).catch(e=>{
    if(d.isConnected)body.innerHTML=errorHtml(e)
  })
}
export function startAccounts(){
  register({
    accountEdit:edit,accountReset:recharge,accountPolicy:routing,accountAdd:add,accountRemove:removeProfiles,accountUnlock:unlock,
    accountLogin(id){
      const {action,...a}=JSON.parse(id)
      login({...a,op:action==='changer'?'replace':'connect'})
    },
    providerPage(id){
      const {engine,url}=JSON.parse(id)
      const safe=providerURL(engine,url)
      if(safe)return api.external({url:safe})
    },
    async accountRefresh(id,el){
      el.disabled=true
      try{
        const {observed}=await send({...JSON.parse(id),op:'refresh'})
        updated(observed?'Dernier relevé le '+stamp(observed*1000):'Pas de nouveau relevé disponible.')
      }finally{el.disabled=false}
    }
  })
}
