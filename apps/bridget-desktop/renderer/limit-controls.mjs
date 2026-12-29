import {asSeconds,durationField,describeLimit,units} from './limit-values.mjs'
import { $,api,state as s,agent,select,submit,input,note,row,esc,stamp,waiting,errorHtml,enabled } from './ui.mjs'
import { browser,current,stations } from './client.mjs'

const origins={factory:'Valeur par défaut',instance:'Tous les projets',project:'Projet',agent:'Agent',work:'Fil'}
const choices=[['inherit','Hériter'],['off','Désactiver'],['warn','Prévenir sans bloquer'],['limit','Limiter']]
const rules=[['queue_messages','Messages en attente'],['work_seconds','Durée des missions']]
const summary=(view,title='Règle appliquée')=>row(title,describeLimit(view.effective.choice,view.rule))+row('Origine',origins[view.effective.source])
const button=(id,label)=>'<button type="button" class="bt outlined" data-limit="'+id+'">'+esc(label)+'</button>'

// La confirmation appartient à la sélection affichée. Toute navigation ou
// nouvelle lecture invalide aussi les réponses tardives de la vue précédente.
export function limitControls(host){
  const station=current,p=s.p,f=s.f,a=agent(f?.target)
  host.innerHTML=''
  if(!p||!enabled('bridget',p)){
    host.innerHTML+=note('Choisissez un projet relié à Bridget pour consulter ses réglages.')
    return
  }
  const scopes=[['instance','Tous les projets'],['project','Projet · '+p.name]]
  const personal=a?.project===p.id&&f?.project===p.id&&a.kind==='auto'&&a.lifetime==='persistent'
  const personalScopes=personal?[...scopes,['agent','Agent · '+a.name],['work','Fil · '+f.title]]:scopes
  host.innerHTML=select('rule','Règle',rules,'queue_messages')+'<div data-limit-scope></div><div class="stack" data-limits-body></div>'
  const rule=$('[name=rule]',host),area=$('[data-limit-scope]',host),body=$('[data-limits-body]',host)
  let scope
  function selectRule(){
    const timed=rule.value==='work_seconds'
    const levels=personalScopes
    const level=scope?.value??'project'
    area.innerHTML=select('level','Appliquer à',levels,levels.some(([id])=>id===level)?level:'project')+
      note(timed?'Par tour des nouvelles missions. Un délai plus court reste prioritaire.':
        'Le seuil s’applique à chaque fil. Les messages déjà enregistrés restent dans la file.')
    scope=$('[name=level]',area)
    scope.onchange=read
    return read()
  }
  let epoch=0
  const valid=token=>token===epoch&&host.isConnected
  function check(token){
    const who=agent(a?.id)
    if(!valid(token)||station!==current||s.p?.id!==p.id||s.p?.name!==p.name||
      personal&&(who?.project!==p.id||who.name!==a.name||who.generation!==a.generation||s.f?.id!==f.id||
        s.f.target!==a.id||s.f.title!==f.title))throw Error('La sélection a changé. Rouvrez les limites pour vérifier la portée.')
  }
  function failed(token,e){
    if(!valid(token))return
    body.innerHTML=errorHtml(e)+button('read','Relire la règle')
    $('button[data-limit=read]',body).onclick=read
  }
  async function read(){
    const token=++epoch,level=scope.value
    body.innerHTML=waiting('Lecture de la règle')
    try{
      check(token)
      const selection={project:p.id,rule:rule.value,level}
      if(level==='agent'||level==='work')Object.assign(selection,{profile:a.id,generation:a.generation??0})
      if(level==='work')selection.work=f.id
      const view=await api.limitInfo(selection)
      check(token)
      edit(token,selection,view)
    }catch(error){failed(token,error)}
  }
  function edit(token,selection,view){
    if(!stations?.measurements||browser&&!stations.tools){
      body.innerHTML=summary(view)+note('Lecture seule. Ouvrez le Bureau relié au poste de gestion pour modifier cette règle.')
      return
    }
    const changes=view.history.slice().reverse()
    const describe=c=>describeLimit(c,selection.rule)
    const timed=selection.rule==='work_seconds'
    const saved=view.local.value??view.effective.choice.value
    const field=timed?durationField(saved):{value:saved??''}
    body.innerHTML=summary(view)+'<form class="stack">'+select('mode','Choix pour cette portée',choices,view.local.mode)+
      '<div data-threshold class="line wrap">'+input('value',timed?'Durée':'Nombre de messages',field.value,'type="number" min="1" step="1" inputmode="numeric" required')+
      (timed?select('unit','Unité',units,field.unit):'')+'</div>'+
      '<div class="line end">'+submit('Voir l’effet')+'</div></form>'+
      (changes.length?'<details><summary>Historique de cette règle</summary><div class="stack">'+
        changes.map((c,i)=>'<div class="stack">'+note(stamp(c.at*1000)+' · '+describe(c.before)+' → '+describe(c.after))+
          button(i,'Rétablir « '+describe(c.before)+' »')+'</div>').join('')+'</div></details>':note('Aucun changement enregistré pour cette portée.'))
    const form=$('form',body),{mode,value}=form.elements
    function update(){
      value.disabled=['off','inherit'].includes(mode.value)
      $('[data-threshold]',form).hidden=value.disabled
    }
    mode.onchange=update
    update()
    form.onsubmit=event=>{
      event.preventDefault()
      const choice={mode:mode.value}
      if(!value.disabled){
        try{choice.value=timed?asSeconds(value.valueAsNumber,form.elements.unit.value):value.valueAsNumber}
        catch(error){value.setCustomValidity(error.message);value.reportValidity();value.setCustomValidity('');return}
      }
      prepare(token,selection,view,choice)
    }
    for(const el of body.querySelectorAll('button[data-limit]'))
      el.onclick=()=>prepare(token,selection,view,changes[Number(el.dataset.limit)].before)
  }
  async function prepare(token,selection,before,choice){
    try{
      check(token)
      if(choice.mode===before.local.mode&&choice.value===before.local.value){
        const info=$('[role=status]',body)
        if(!info)body.insertAdjacentHTML('beforeend','<p class="note" role="status">Ce choix est déjà enregistré.</p>')
        return
      }
      token=++epoch
      body.innerHTML=waiting('Vérification du changement')
      const preview={revision:before.revision,choice}
      const {confirmation,view}=await api.limitChange({action:'prepare',selection:{...selection,preview}})
      check(token)
      const describe=c=>describeLimit(c,selection.rule)
      body.innerHTML=row('Actuellement',describe(before.effective.choice))+row('Votre choix',describe(choice))+
        summary(view,'Après confirmation')+note(selection.rule==='work_seconds'?'La durée changera pour les nouvelles missions uniquement.':'Le changement concernera les prochains messages du périmètre sélectionné.')+
        '<form class="line end">'+button('back','Annuler')+submit('Confirmer')+'</form>'
      $('[data-limit=back]',body).onclick=read
      $('form',body).onsubmit=async event=>{
        event.preventDefault()
        try{
          check(token)
          const operation=++epoch
          body.innerHTML=waiting('Enregistrement de la règle')
          try{
            await api.limitChange({action:'apply',confirmation})
            check(operation)
            await read()
          }catch(error){failed(operation,error)}
        }catch(error){failed(token,error)}
      }
    }catch(error){failed(token,error)}
  }
  rule.onchange=selectRule
  return selectRule()
}
