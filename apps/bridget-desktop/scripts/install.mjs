// Outillage local du propriétaire. Ne copie ni dépôt de travail, ni comptes,
// ni clés de pairs. L'activation par le gestionnaire de services est séparée.
import { accessSync, chmodSync, constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync,
  mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { createSecureContext } from 'node:tls'
import { DatabaseSync } from 'node:sqlite'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configuration, retirementDirectory, sendLocal, verifiedRetirements } from '../main/connection.mjs'
import { provision, peerSettings, stationId } from '../main/peers.mjs'
import { requireThat } from '../main/store.mjs'
import { exclusive } from '../main/network.mjs'

const self=fileURLToPath(import.meta.url),app=dirname(dirname(self))
const label='app.cartae.bridget.bureau.service'
const file={mode:0o600,flag:'wx'}
const empty=location=>requireThat(!lstatSync(location,{throwIfNoEntry:false}),'Destination déjà utilisée. Vérifiez la version et les données en place.')
const folder=dir=>{
  const st=lstatSync(dir)
  requireThat(st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077),'Dossier privé du compte requis.')
}
export function identify(dir,id){
  mkdirSync(dir,{recursive:true,mode:0o700})
  folder(dir)
  const path=provision(dir,id)
  return {path,empreinte:new X509Certificate(readFileSync(path)).fingerprint256}
}
const version=path=>JSON.parse(readFileSync(join(path,'package.json'),'utf8')).version
function onlyRegular(source){
  const st=lstatSync(source)
  requireThat(st.isDirectory()||st.isFile(),'Fichier spécial ou lien symbolique refusé dans la copie.')
  return true
}
function fresh(dest,stage){
  empty(dest)
  const temp=mkdtempSync(join(dirname(dest),'.bridget-'))
  try{
    stage(temp)
    empty(dest)
    renameSync(temp,dest)
  }finally{if(existsSync(temp))rmSync(temp,{recursive:true,force:true})}
}
// Le poste sans fenêtre n'a besoin ni d'Electron ni du terminal du Mac.
export function assemble(dest,binary){
  onlyRegular(binary)
  accessSync(binary,constants.X_OK)
  fresh(dest,temp=>{
    for(const entry of ['main','renderer','package.json','modules.json','scripts/install.mjs'])
      cpSync(join(app,entry),join(temp,'app',entry),{recursive:true,filter:onlyRegular})
    copyFileSync(binary,join(temp,'bridget-desktop-link'))
    chmodSync(join(temp,'bridget-desktop-link'),0o700)
  })
  return {version:version(app),destination:dest}
}
export function saveProfile(dir,dest){
  folder(dir)
  requireThat(!resolve(dest).startsWith(resolve(dir)+'/'),'Enregistrez la sauvegarde hors du profil.')
  const db=join(dir,'desktop.db')
  requireThat(lstatSync(db).isFile(),'Base du bureau absente.')
  const release=exclusive(dir)
  try{
    const original=new DatabaseSync(db,{readOnly:true})
    try{
      const dataVersion=()=>original.prepare('PRAGMA data_version').get().data_version
      const previous=dataVersion()
      const quiet=()=>{
        for(const suffix of ['-wal','-journal'])
          requireThat(!lstatSync(db+suffix,{throwIfNoEntry:false})?.size,'Journal actif. Fermez proprement le bureau et son service avant sauvegarde.')
        requireThat(dataVersion()===previous,'Le profil a changé pendant la copie.')
      }
      quiet()
      fresh(dest,temp=>{
        // La copie contient le registre à titre de preuve. Elle ne remplace jamais le registre actif.
        const config=configuration(dir)
        const outside=existsSync(config)?verifiedRetirements(dir,JSON.parse(readFileSync(config,'utf8'))):null
        for(const name of ['desktop.db','pieces','transferts','retraits','pairs','poste.json']){
          const src=name==='retraits'&&outside?outside:join(dir,name)
          if(lstatSync(src,{throwIfNoEntry:false}))
            cpSync(src,join(temp,name),{recursive:true,filter:onlyRegular,mode:constants.COPYFILE_FICLONE})
        }
        const check=new DatabaseSync(join(temp,'desktop.db'),{readOnly:true})
        try{
          const rows=check.prepare('PRAGMA quick_check').all()
          requireThat(rows.length===1&&rows[0].quick_check==='ok','Base de sauvegarde invalide.')
          for(const row of check.prepare('SELECT id,size FROM files').iterate()){
            requireThat(/^[a-z0-9-]+$/i.test(row.id),'Référence de fichier invalide.')
            const item=lstatSync(join(temp,'pieces',row.id))
            requireThat(item.isFile()&&item.size===row.size,'Pièce absente ou incomplète.')
          }
        }finally{check.close()}
        quiet()
      })
    }finally{original.close()}
  }finally{release()}
  return {sauvegarde:dest}
}

const xml=value=>value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const arg=value=>'"'+value.replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('%','%%').replaceAll('$',()=>'$$')+'"'
export function definition(platform,node,entry,dir){
  const args=[node,entry,dir]
  requireThat(args.every(s=>isAbsolute(s)&&!/[\r\n\0]/.test(s)),'Chemin de service invalide.')
  const path=[dirname(node),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':')
  if(platform==='darwin')return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>`+label+`</string>
<key>ProgramArguments</key><array>`+args.map(v=>'<string>'+xml(v)+'</string>').join('')+`</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>15</integer><key>ProcessType</key><string>Background</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>`+xml(path)+`</string></dict>
<key>StandardErrorPath</key><string>`+xml(join(dir,'service.log'))+`</string>
<key>Umask</key><integer>63</integer>
</dict></plist>
`
  requireThat(platform==='linux','Système non équipé pour ce service.')
  return `[Unit]
Description=Bridget Desktop
After=network.target

[Service]
Type=simple
ExecStart=`+args.map(arg).join(' ')+`
UMask=0077
NoNewPrivileges=yes
Restart=on-failure
RestartSec=15
KillMode=mixed
SendSIGKILL=no
TimeoutStopSec=150

[Install]
WantedBy=default.target
`
}
function validatePortal(portal){
  if(!portal)return
  const u=new URL(portal.origin)
  requireThat(u.protocol==='https:'&&u.origin===portal.origin&&Number.isInteger(portal.port)&&portal.port>0&&portal.port<65536,
    'Adresse et port du portail à vérifier.')
  requireThat(portal.requireSSO===true||portal.requireSSO===false&&u.hostname.endsWith('.ts.net'),
    'Identification obligatoire en dehors du réseau privé.')
}
export function prepare(dir,config,trust,service,resources=dirname(app)){
  folder(dir)
  empty(service)
  const settings=configuration(dir)
  empty(settings)
  const entry=join(resources,'app','main','server.mjs')
  accessSync(entry,constants.R_OK)
  accessSync(join(resources,'bridget-desktop-link'),constants.X_OK)
  requireThat(version(join(resources,'app'))===version(app),'Le service et le paquet doivent avoir la même version.')
  const {id,peers}=config
  requireThat(stationId(id)&&config.label?.trim()&&Array.isArray(peers),'Vérifiez les identifiants du poste.')
  requireThat(!config.initial||[id,...peers.map(p=>p.id)].includes(config.initial),'Poste de départ inconnu.')
  validatePortal(config.portal)
  requireThat(config.measurements===undefined||[id,...peers.map(p=>p.id)].includes(config.measurements),
    'Le poste de mesure doit être ce poste ou un de ses voisins.')
  requireThat(config.tools===undefined||config.tools===false||config.tools===true&&config.portal?.requireSSO===true,
    'Les outils de gestion exigent le portail avec connexion centralisée.')
  const pairs=join(dir,'pairs')
  folder(pairs)
  const own=join(pairs,id+'.pem')
  requireThat(existsSync(own),'Créez d’abord l’identité du poste.')
  const install=[]
  for(const p of peers){
    requireThat(stationId(p.id)&&p.id!==id&&typeof p.control==='boolean'&&
      (p.readLinks===undefined||p.readLinks===false||p.readLinks===true&&p.id===config.measurements)&&
      (p.receiveTransfers===undefined||typeof p.receiveTransfers==='boolean'),'Vérifiez le poste et son droit de contrôle.')
    const name=p.id+'.pem',source=join(trust,name),dest=join(pairs,name)
    const st=lstatSync(source)
    requireThat(st.isFile()&&st.size<16384,'Certificat de poste invalide.')
    const data=readFileSync(source)
    const cert=new X509Certificate(data)
    requireThat(data.toString().trim()===cert.toString().trim()&&cert.checkHost(p.id+'.bridget.invalid')&&
      cert.fingerprint256===p.fingerprint,'Vérifiez le certificat public de chaque poste.')
    if(!lstatSync(dest,{throwIfNoEntry:false}))install.push({dest,data})
    else requireThat(readFileSync(dest).equals(data),'Un certificat différent est déjà installé.')
  }
  const unit=definition(process.platform,process.execPath,entry,dir)
  const outside=retirementDirectory(dir),register=randomUUID()
  empty(outside)
  const buffer=Buffer.from(JSON.stringify({...config,register},null,2)+'\n')
  const created=[]
  try{
    for(const {dest,data} of install){
      writeFileSync(dest,data,file)
      created.push(dest)
    }
    const {identity}=peerSettings(config,dir)
    createSecureContext(identity)
    mkdirSync(outside,{mode:0o700})
    created.push(outside)
    writeFileSync(join(outside,'poste'),register,file)
    writeFileSync(settings,buffer,file)
    created.push(settings)
    writeFileSync(service,unit,file)
  }catch(error){
    for(const name of created.reverse())rmSync(name,{recursive:name===outside})
    throw error
  }
  return {version:version(app),poste:id,service,configuration:createHash('sha256').update(buffer).digest('hex')}
}
export async function inspect(dir){
  folder(dir)
  const info=await sendLocal(dir,{name:'health',params:{}})
  const expected=JSON.parse(readFileSync(configuration(dir),'utf8'))
  requireThat(info.id===expected.id&&info.version===version(app),'Le service chargé ne correspond pas au paquet.')
  return {poste:info.id,version:info.version,occupe:info.busy,ecoute:info.incoming,postes:info.stations.length}
}
async function addProject(dir,root){
  await inspect(dir)
  const p=await sendLocal(dir,{name:'project',params:{},meta:{files:[root]}})
  if(p.settings.bridget!==true)
    await sendLocal(dir,{name:'editProject',params:{id:p.id,settings:{...p.settings,bridget:true}}})
  await sendLocal(dir,{name:'connect',params:{id:p.id}})
  const rights=await sendLocal(dir,{name:'rights',params:{id:p.id}})
  return {dossier:p.root,mandat:rights.mandate||'aucun'}
}
export async function syncState(dir,action='etat'){
  const actions=new Map([['activer','start'],['reprendre','start'],['pause','pause'],['actualiser','refresh']])
  requireThat(action==='etat'||actions.has(action),'Choisissez etat, activer, pause, reprendre ou actualiser.')
  await inspect(dir)
  const data=await sendLocal(dir,action==='etat'?{name:'syncStatus',params:{}}:
    {name:'syncControl',params:{action:actions.get(action)}})
  // Ne pas écrire les titres, les coordonnées des contacts ou les textes dans le terminal.
  return {mode:data.mode,projets:data.projects,fils:data.total,disponibles:data.available,verifies:data.copied,
    aVerifier:data.issues.length,piecesManquantes:data.missing,enCours:data.running,
    derniereLecture:data.checked?new Date(data.checked).toISOString():null,erreur:data.error||null}
}
async function command([op,dir,a,b,c]){
  process.umask(0o077)
  requireThat(dir&&isAbsolute(dir),'Un dossier absolu est requis.')
  switch(op){
  case 'identite':return identify(dir,a)
  case 'assembler':return assemble(dir,a)
  case 'service':return prepare(dir,JSON.parse(readFileSync(a,'utf8')),b,c)
  case 'sauvegarder':return saveProfile(dir,a)
  case 'verifier':return inspect(dir)
  case 'synchronisation':return syncState(dir,a)
  case 'dossier':return addProject(dir,a)
  default:throw Error('Précisez identite, assembler, service, sauvegarder, verifier, synchronisation ou dossier.')
  }
}
if(process.argv[1]&&resolve(process.argv[1])===self){
  try{console.log(JSON.stringify(await command(process.argv.slice(2))))}
  catch(error){console.error(error.message);process.exitCode=1}
}
