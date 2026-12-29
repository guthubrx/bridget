import {asSeconds,durationField,describeLimit,isDurationRule,LIMIT_RUBRICS,LIMIT_RULES,units} from './limit-values.mjs'
import { $,api,state as s,agent,select,submit,input,note,row,esc,stamp,waiting,errorHtml,enabled } from './ui.mjs'
import { browser,current,stations } from './client.mjs'

const origins={factory:'Valeur par défaut',instance:'Tous les projets',project:'Projet',agent:'Agent',work:'Fil'}
const choices=[['inherit','Hériter'],['off','Désactiver'],['warn','Prévenir sans bloquer'],['limit','Limiter']]
const summary=(view,title='Règle appliquée')=>row(title,describeLimit(view.effective.choice,view.rule))+row('Origine',origins[view.effective.source])
const button=(id,label)=>'<button type="button" class="bt outlined" data-limit="'+id+'">'+esc(label)+'</button>'

function normalizeText(value){
  return String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim()
}

function fieldLabelFor(ruleId){
  const meta=LIMIT_RULES.get(ruleId)
  if(!meta)return 'Seuil'
  if(meta.kind==='duration')return 'Durée'
  if(meta.kind==='days')return 'Nombre de jours'
  if(meta.kind==='minutes')return 'Nombre de minutes'
  if(meta.kind==='hours')return 'Nombre d’heures'
  return 'Nombre de '+meta.plural
}

function effectNoteFor(ruleId){
  const meta=LIMIT_RULES.get(ruleId)
  if(ruleId==='work_seconds')return 'La durée changera pour les nouvelles missions uniquement.'
  if(ruleId==='queue_messages')return 'Le changement concernera les prochains messages du périmètre sélectionné.'
  if(meta?.kind==='days')return 'Le changement s’appliquera aux prochaines opérations de conservation. Aucune donnée déjà enregistrée n’est supprimée immédiatement.'
  return 'Le changement s’appliquera uniquement aux nouveaux travaux du périmètre sélectionné.'
}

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
  const rubricOptions=[['all','Toutes les rubriques'],...LIMIT_RUBRICS.map(r=>[r.id,r.title])]
  host.innerHTML=
    '<div class="limitGrid" data-limit-filter>'+
      select('rubric','Rubrique',rubricOptions,'all')+
      '<label class="field"><span>Filtrer</span>'+
        '<input type="search" name="filter" placeholder="Durée, file, lot, rappel…" autocomplete="off">'+
      '</label>'+
    '</div>'+
    '<div class="limitGrid">'+
      '<label class="field"><span>Règle</span><select name="rule" aria-label="Règle"></select></label>'+
      '<div data-limit-scope></div>'+
    '</div>'+
    '<p class="note" data-limit-help></p>'+
    '<div class="stack" data-limits-body></div>'+
    '<div class="stack limitConsult" data-limit-consult></div>'
  const rubricSelect=$('[name=rubric]',host)
  const filterInput=$('input[name=filter]',host)
  const rule=$('[name=rule]',host)
  const area=$('[data-limit-scope]',host)
  const helpNote=$('[data-limit-help]',host)
  const body=$('[data-limits-body]',host)
  const consultBox=$('[data-limit-consult]',host)
  let scope
  let epoch=0
  const valid=token=>token===epoch&&host.isConnected

  function matchingRubrics(){
    const q=normalizeText(filterInput.value)
    const activeRubric=rubricSelect.value||'all'
    return LIMIT_RUBRICS.map(rubric=>{
      if(activeRubric!=='all'&&rubric.id!==activeRubric)return null
      if(!q)return rubric
      const rubricMatch=normalizeText(rubric.title+' '+rubric.keywords).includes(q)
      const rules=rubricMatch?rubric.rules:rubric.rules.filter(r=>normalizeText(r.label+' '+r.help+' '+r.id).includes(q))
      const consult=rubricMatch?rubric.consult:rubric.consult.filter(c=>normalizeText(c.label+' '+c.value+' '+c.origin).includes(q))
      if(!rules.length&&!consult.length)return null
      return {...rubric,rules:rules.length?rules:rubric.rules,consult}
    }).filter(Boolean)
  }

  function renderConsult(){
    const meta=LIMIT_RULES.get(rule.value)
    const rubric=LIMIT_RUBRICS.find(r=>r.id===meta?.rubricId)
    if(!rubric?.consult?.length){consultBox.innerHTML='';return}
    consultBox.innerHTML='<details class="limitConsultDetails"><summary>Repères en consultation · '+esc(rubric.title)+'</summary>'+
      '<div class="stack">'+note('Ces limites techniques, matérielles ou de sécurité restent en consultation.')+
      rubric.consult.map(item=>'<div class="detail"><span>'+esc(item.label)+' · '+esc(item.origin)+'</span><strong>'+esc(item.value)+'</strong></div>').join('')+
      '</div></details>'
  }

  function rebuildRuleOptions(preferredRule){
    const previous=preferredRule||rule.value||'queue_messages'
    const groups=matchingRubrics()
    if(!groups.length){
      rule.innerHTML=''
      rule.disabled=true
      area.innerHTML=''
      helpNote.textContent=''
      consultBox.innerHTML=''
      body.innerHTML=note('Aucune règle ne correspond à ce filtre.')
      return
    }
    rule.disabled=false
    rule.innerHTML=groups.map(g=>
      '<optgroup label="'+esc(g.title)+'">'+
        g.rules.map(r=>'<option value="'+esc(r.id)+'">'+esc(r.label)+'</option>').join('')+
      '</optgroup>'
    ).join('')
    const available=groups.flatMap(g=>g.rules.map(r=>r.id))
    rule.value=available.includes(previous)?previous:available[0]
    selectRule()
  }

  function selectRule(){
    const meta=LIMIT_RULES.get(rule.value)
    const levels=personalScopes
    const level=scope?.value??'project'
    area.innerHTML=select('level','Appliquer à',levels,levels.some(([id])=>id===level)?level:'project')
    helpNote.textContent=meta?.help||'Le changement s’applique uniquement aux nouveaux travaux.'
    scope=$('[name=level]',area)
    scope.onchange=read
    renderConsult()
    return read()
  }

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
    const timed=isDurationRule(selection.rule)
    const saved=view.local.value??view.effective.choice.value
    const field=timed?durationField(saved):{value:saved??''}
    body.innerHTML=summary(view)+'<form class="stack">'+select('mode','Choix pour cette portée',choices,view.local.mode)+
      '<div data-threshold class="line wrap">'+input('value',fieldLabelFor(selection.rule),field.value,'type="number" min="1" step="1" inputmode="numeric" required')+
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
        summary(view,'Après confirmation')+note(effectNoteFor(selection.rule))+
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
  rubricSelect.onchange=()=>rebuildRuleOptions(rule.value)
  filterInput.oninput=()=>rebuildRuleOptions(rule.value)
  rule.onchange=selectRule
  return rebuildRuleOptions('queue_messages')
}
