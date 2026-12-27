import { $,api,agent,state as s,register,go,dialog,closeDialog,note,row,esc,icon,button,select,waiting,errorHtml,stamp } from './ui.mjs'
import { current,browser,stations,changeStation,beginView,viewEpoch } from './client.mjs'

const label=id=>stations?.stations.find(p=>p.id===id)?.label||'Poste non associé'
export const moving=a=>['frozen','retired'].includes(a?.custody)
export const canTransfer=()=>(!browser||current?.control===true)&&stations?.stations.length>1
export const transferText=a=>moving(a)?'Voir le transfert':'Transférer sur un autre poste'
const title={frozen:'Copie à terminer',ready:'Copie vérifiée',retired:'Activation à confirmer',done:'Transfert terminé',aborted:'Transfert annulé'}
const action=(id,text,cls='outlined')=>'<button type="button" class="bt '+cls+'" id="'+id+'">'+esc(text)+'</button>'
const destination=name=>'<span class="line"><strong>'+esc(current.label)+'</strong>'+icon('ArrowRight')+'<strong>'+esc(name)+'</strong></span>'
const pathOf=root=>'<div class="copyable destinationPath" id="destinationRoot" dir="auto">'+esc(root)+'</div>'
const count=(n,one,many)=>n===1?'1 '+one:n.toLocaleString('fr-FR')+' '+many
const describe=m=>row('Conversations',count(m.threads,'fil','fils'))+row('Pièces jointes',m.files?count(m.files,'fichier','fichiers'):'Aucune')
const same='Conserver le contact extérieur'
const options=[['same',same],['auto','Reprendre avec Bridget'],['local','Reprendre avec un modèle local']]
function follow(id){
  const a=agent(id)
  if(!a?.peer)throw Error('Le poste d’arrivée n’est pas encore connu.')
  const turn=beginView(),thread=s.f?.agent===a.id?s.f.id:a.latest
  return go('save').then(()=>{if(turn===viewEpoch&&!s.sending)changeStation(a.peer,thread)})
}

async function transfer(id){
  if(!canTransfer())throw Error('Ouvrez le bureau sur un poste de contrôle associé.')
  if(s.sending)throw Error('Attendez la confirmation du dernier envoi.')
  await go('save')
  const a=agent(id)
  const d=dialog('Transférer '+a.name,'<div class="stack transferBody"></div>','wide')
  const host=$('.transferBody',d)
  const choices=stations.stations.filter(p=>p.id!==current.id)
  let request=0
  async function run(op,args){
    ++request
    host.innerHTML=waiting(op==='prepareTransfer'?'Vérification et copie en cours':'Vérification de la passation')
    let value,error
    try{value=await api[op](args)}catch(e){error=e}
    await go('reload',{background:true}).catch(()=>{})
    if(!d.isConnected)return
    if(!error)return receipt(value)
    const last=await api.transferInfo({agent:id}).catch(()=>null)
    if(last?.move?.id===args.id)return receipt(last.move,error)
    host.innerHTML=errorHtml(error)+note('Vérifiez l’état du transfert depuis la fiche avant de recommencer.')
  }
  function receipt(move,error){
    const status=move.status
    const args={agent:id,id:move.id}
    const text={
      ready:'Les données sont prêtes. Confirmer retire le droit d’écrire sur le poste de départ puis active le poste d’arrivée. Aucun travail ne démarre.',
      frozen:'La source est en lecture seule. Reprenez la copie ou annulez pour écrire de nouveau ici.',
      retired:'Le poste de départ a cédé le droit d’écrire. Vérifiez la même activation pour retrouver l’agent sans le lancer deux fois.',
      done:'Le poste d’arrivée a confirmé l’activation. Les échanges d’origine restent ici en lecture seule.',
      aborted:move.pendingCleanup?'La saisie est rétablie ici. Il reste à retirer la copie inactive du poste d’arrivée.':'Vous pouvez reprendre sur ce poste.'}
    host.innerHTML=destination(label(move.peer))+(error?errorHtml(error):'')+
      '<h3>'+esc(title[status])+'</h3>'+note(text[status])+
      (move.destinationRoot?'<div><strong>Dossier à l’arrivée</strong>'+pathOf(move.destinationRoot)+'</div>':'')+
      '<div>'+describe(move)+row('Dernière vérification',stamp(move.updated))+'</div>'+
      (a.kind==='contact'?note(move.mode==='same'?'La session de votre interlocuteur reste sur sa machine. Elle doit être joignable pour répondre.':
        'Les prochains messages seront traités par '+(move.mode==='local'?'un modèle local.':'Bridget.')+' La session d’origine reste indépendante.'):'')+
      '<div class="line wrap end">'+(['frozen','ready'].includes(status)?action('cancelMove','Annuler le transfert'):'')+
      (status==='ready'?action('commitMove','Confirmer le transfert','primary'):
        status==='frozen'||status==='retired'||move.pendingCleanup?action('resumeMove',status==='retired'?'Vérifier l’activation':move.pendingCleanup?'Retirer la copie inactive':'Reprendre la copie','primary'):
        status==='done'?button('follow','ArrowRight','Ouvrir sur '+label(move.peer),'Retrouver après activation ce même agent sur le poste choisi.','primary',a.id):
        button('dismissDialog','','Fermer','Fermer le reçu.','outlined'))+'</div>'
    for(const [key,op] of [['cancelMove','abortTransfer'],['commitMove','commitTransfer'],['resumeMove','resumeTransfer']]){
      const el=$('#'+key,d)
      if(el)el.onclick=()=>run(op,args)
    }
  }
  function choose(initial=''){
    const rows=[['','Choisir un poste'],...choices.map(p=>[p.id,p.label])]
    host.innerHTML=select('station','Poste d’arrivée',rows,initial)+
      '<div class="stack" id="location">'+note('Le profil et toutes ses conversations suivent l’agent. Pour une seule demande, choisissez la machine dans la saisie.')+'</div>'
    const menu=$('[name=station]',host)
    const location=$('#location',host)
    menu.onchange=async()=>{
      const station=menu.value,ticket=++request
      if(!station)return choose()
      location.innerHTML=waiting('Vérification de l’agent et des dossiers autorisés')
      try{
        const data=await api.transferInfo({agent:id,station})
        if(!d.isConnected||ticket!==request)return
        if(data.custody!=='active')return receipt(data.move)
        if(!data.projects.length){
          location.innerHTML=note('Aucun dossier autorisé sur '+label(station)+'. Ajoutez le projet sur ce poste avant de le choisir.')
          return
        }
        const projects=data.projects
        location.innerHTML=select('destination','Dossier de travail à l’arrivée',projects.map(p=>[p.id,
          projects.some(other=>other.id!==p.id&&other.name===p.name)?p.name+' · '+p.root:p.name]))+
          pathOf(projects[0].root)+
          (a.kind==='contact'?select('mode','Prochains messages',options,'same')+'<div id="modeNote"></div>':'')+
          '<div>'+describe(data)+row('Données incluses','Messages, étapes, consignes, brouillons et reçus')+
          row('Restent au départ','Dossier de travail, terminaux, comptes et droits')+'</div>'+
          note('La préparation suspend temporairement l’écriture sur ce profil. Vous pourrez vérifier la copie et revenir avant le transfert.')+
          '<div class="line end">'+action('prepareMove','Préparer la copie','primary')+'</div>'
        const project=$('[name=destination]',location)
        const selected=()=>projects.find(p=>p.id===project.value)
        project.onchange=()=>{$('#destinationRoot',location).textContent=selected().root}
        const mode=$('[name=mode]',location)
        if(mode){
          mode.onchange=()=>{$('#modeNote',location).innerHTML=note(mode.value==='same'?
            'Vous écrirez toujours au même interlocuteur. Sa session reste sur sa machine, qui devra être allumée.':
            'Vous changez de destinataire en gardant les échanges. La session extérieure reste indépendante. Le nouveau moteur utilise les droits du poste d’arrivée.')}
          mode.onchange()
        }
        $('#prepareMove',location).onclick=()=>run('prepareTransfer',{id:crypto.randomUUID(),agent:id,generation:data.generation,
          station,destination:project.value,destinationRoot:selected().root,mode:mode?.value||'same'})
      }catch(e){if(ticket===request)location.innerHTML=errorHtml(e)}
    }
    menu.focus()
  }
  host.innerHTML=waiting('Lecture du dernier reçu')
  try{
    const first=await api.transferInfo({agent:id})
    if(!d.isConnected)return
    if(first.custody!=='active'||first.move?.pendingCleanup)receipt(first.move)
    else choose()
  }catch(e){host.innerHTML=errorHtml(e)}
}
export function startTransfers(){
  register({transfer,follow:async id=>{closeDialog();await follow(id)}})
}
