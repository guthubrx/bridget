import {immediateGesture} from '../renderer/shortcuts.mjs'
import {macKit,localDictation} from './voix-mac.mjs'
import { BrowserHub } from './browser.mjs'
import { app, clipboard, BrowserWindow, ipcMain, dialog, Menu, Notification, shell, WebContentsView, session } from 'electron'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { configuration, connectWindow, retirementDirectory } from './connection.mjs'
import { exclusive } from './network.mjs'
import { desktopService } from './service.mjs'
import {externalDocument,revealPath} from './external-document.mjs'
import { cleanUrl } from './links.mjs'
import { exportPiece } from './workspace.mjs'

process.umask(0o077)
const checking=process.argv.includes('--verification')
// En recette uniquement, tout incident du processus principal arrête
// l'essai avec sa trace. Aucune boîte système ne doit sortir du banc.
if(checking){
  const failed=error=>{
    console.error('Échec du processus principal en vérification',error)
    app.exit(1)
  }
  dialog.showErrorBox=(title,detail)=>failed(title+' '+detail)
  process.on('uncaughtException',failed)
  process.on('unhandledRejection',failed)
}
const root=app.getAppPath()
app.setName('Bridget Desktop')
function profile(){
  if(!checking)return join(app.getPath('appData'),'Bridget Desktop')
  app.dock?.hide()
  const requested=app.commandLine.getSwitchValue('profil-essai')
  if(!requested)return mkdtempSync(join(tmpdir(),'bridget-verification-'))
  const path=realpathSync(requested)
  if(!existsSync(join(path,'.bridget-verification'))||!path.startsWith('/private/'))throw Error('Profil de vérification non isolé.')
  return path
}
const dir=profile()
mkdirSync(dir,{recursive:true,mode:0o700})
app.setPath('userData',dir)
const entry=pathToFileURL(join(root,'renderer/index.html')).href
// La recette isolée vérifie la même paire que le banc Web, même depuis un autre dossier de travail.
const cli=process.env.BRIDGET_TEST_CLI
const binary=app.isPackaged?join(process.resourcesPath,'bridget-desktop-link')
  :checking&&cli&&isAbsolute(cli)?join(dirname(cli),'bridget-desktop-link')
  :resolve(root,'../../target/debug/bridget-desktop-link')
const security={sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,allowRunningInsecureContent:false}
const lockdown=s=>{
  s.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false))
  s.setPermissionCheckHandler(()=>false)
  s.on('will-download',event=>event.preventDefault())
}
function webPanel(win,emit) {
  let view=null,hidden=false
  const restricted=session.fromPartition('bridget-web')
  lockdown(restricted)
  restricted.webRequest.onBeforeRequest((req,next)=>{
    try{cleanUrl(req.url);next({})}catch{next({cancel:true})}
  })
  const close=()=>{
    if(!view)return
    const old=view
    view=null
    if(!win.isDestroyed())win.contentView.removeChildView(old)
    old.webContents.close({waitForBeforeUnload:false})
  }
  const page=async({url,action})=>{
    if(action==='close')return close()
    if(action==='back'&&view)return view.webContents.navigationHistory.goBack()
    if(action==='reload'&&view)return view.webContents.reload()
    const address=cleanUrl(url)
    if(!view){
      view=new WebContentsView({webPreferences:{...security,session:restricted,devTools:false}})
      view.setVisible(false)
      win.contentView.addChildView(view)
      const content=view.webContents
      content.setAudioMuted(hidden)
      content.setWindowOpenHandler(()=>({action:'deny'}))
      content.on('will-navigate',(e,destination)=>{try{cleanUrl(destination)}catch{e.preventDefault()}})
      content.on('did-navigate',(_e,destination)=>emit({type:'url',url:destination}))
      content.on('before-input-event',(event,key)=>{
        if(key.type==='keyDown'&&key.key==='Escape'){
          event.preventDefault()
          win.webContents.focus()
        }
      })
    }
    try{await view.webContents.loadURL(address)}catch(e){
      if(e.code!=='ERR_ABORTED')throw Error('Cette page ne répond pas. Vérifiez son adresse et la connexion.')
    }
  }
  const pageBounds=({x,y,width,height,visible})=>{
    if(!view)return
    const [w,h]=win.getContentSize()
    const valid=!hidden&&visible&&[x,y,width,height].every(Number.isFinite)&&x>=0&&y>=0&&width>0&&height>0&&x+width<=w+1&&y+height<=h+1
    if(valid)view.setBounds({x:Math.round(x),y:Math.round(y),width:Math.floor(width),height:Math.floor(height)})
    view.setVisible(Boolean(valid))
  }
  return {page,pageBounds,close,mask(enabled){
    hidden=enabled
    if(hidden)view?.setVisible(false)
    if(view)view.webContents.setAudioMuted(hidden)
  }}
}

function desktopMenu(emit,kit) {
  const cmd=(label,accelerator,action)=>({label,accelerator,click:()=>emit({type:'shortcut',action})})
  const menus=[
    {label:'Bridget Desktop',submenu:[
      {label:'À propos de Bridget Desktop',role:'about'},
      ...(kit?[{label:'Ouvrir Voix…',click:async()=>{
        const client=kit.ouvrir('Bridget')
        try{await client.gerer()}catch{dialog.showErrorBox('Voix','Ouverture de Voix impossible sur ce Mac.')}
        finally{await client.fermer()}
      }}]:[]),
      cmd('Paramètres…','CmdOrCtrl+,','settings'),{type:'separator'},
      {role:'hide',label:'Masquer Bridget Desktop'},{role:'hideOthers',label:'Masquer les autres'},
      {role:'unhide',label:'Tout afficher'},{type:'separator'},{role:'quit',label:'Quitter Bridget Desktop'}]},
    {label:'Conversation',submenu:[cmd('Nouveau fil','CmdOrCtrl+N','new'),cmd('Ouvrir un dossier…','CmdOrCtrl+O','project'),
      cmd('Rechercher…','CmdOrCtrl+K','search'),cmd('Joindre un fichier…','CmdOrCtrl+Shift+A','attach'),
      cmd('Choisir le modèle…','CmdOrCtrl+Shift+M','picker'),{type:'separator'},{role:'close',label:'Fermer la fenêtre'}]},
    {label:'Édition',submenu:['undo','redo','separator','cut','copy','paste','selectAll'].map((role,i)=>i===2?{type:'separator'}:
      {role,label:['Annuler','Rétablir','','Couper','Copier','Coller','Tout sélectionner'][i]})},
    {label:'Affichage',submenu:[cmd('Barre latérale','CmdOrCtrl+B','menu'),cmd('Fichiers','CmdOrCtrl+Shift+E','files'),
      cmd('Terminal','Ctrl+`','terminal'),cmd('Changements','CmdOrCtrl+Shift+G','diff'),{type:'separator'},
      {role:'togglefullscreen',label:'Plein écran'}]},
    {label:'Fenêtre',submenu:[{role:'minimize',label:'Réduire'},{role:'zoom',label:'Agrandir'},{role:'front',label:'Tout ramener au premier plan'}]}
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(menus))
}

function openDesktop(){
  const kit=app.isPackaged&&!checking?macKit(process.resourcesPath):null
  const microphone=kit&&localDictation(kit)
  const win=new BrowserWindow({width:1420,height:908,minWidth:780,minHeight:560,title:'Bridget Desktop',
    show:false,backgroundColor:'#F7F8FC',titleBarStyle:'hiddenInset',trafficLightPosition:{x:16,y:17},
    webPreferences:{...security,additionalArguments:kit?['--bridget-voix']:[],preload:join(root,'preload.cjs'),spellcheck:true}})
  let closing=false,ending=false,ready=false,service
  const activate=()=>{if(!checking&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus()}}
  const notifications=new Set()
  const emit=async data=>{
    if(win.isDestroyed())return
    win.webContents.send('desktop:change',data)
    if(data.type==='job'&&!checking&&!win.isFocused()&&['decision','finished','failed'].includes(data.phase)&&Notification.isSupported()){
      const category=({decision:'permission',finished:'resultat',failed:'incident'})[data.phase]
      const key=data.key+':'+category
      const prefs=await Promise.resolve(shared?service.call('tree'):service.commands.tree()).then(t=>t.prefs).catch(()=>null)
      if(!prefs?.desktopNotifications||notifications.has(key)||prefs.channels?.[category]==='coupe')return
      notifications.add(key)
      const n=new Notification({title:'Bridget Desktop',body:({decision:'Une décision est attendue.',finished:'Une réponse est disponible.',failed:'Une tâche a échoué.'})[data.phase],silent:true})
      n.on('click',()=>{activate();emit({type:'open-thread',id:data.thread})})
      n.show()
    }
  }
  const pick=async kind=>kind==='vault'?(await dialog.showOpenDialog(win,{properties:['openFile'],
    title:'Ouvrir mon coffre KeePassXC',filters:[{name:'Coffre KeePassXC',extensions:['kdbx']}]})).filePaths:(await dialog.showOpenDialog(win,{properties:kind==='directory'?['openDirectory']:['openFile','multiSelections'],
    title:kind==='directory'?'Ouvrir un projet':'Joindre au message'})).filePaths
  const confirm=async(message,detail,action,responseStop=false)=>{
    if(responseStop){
      const prefs=shared?(await service.call('tree')).prefs:service.store.pref('prefs')
      if(prefs?.confirmStop!==true)return true
    }
    return (await dialog.showMessageBox(win,{message,detail,buttons:['Annuler',action],defaultId:0,cancelId:0,
      type:'question',noLink:true})).response===1
  }
  const web=webPanel(win,emit)
  const shared=existsSync(configuration(dir))||existsSync(retirementDirectory(dir))
  const release=shared?null:exclusive(dir)
  service=shared?connectWindow({dir,emit,pick,confirm}):desktopService({dir,binary,voiceKit:kit,emit,pick,confirm,authorizeImmediate:immediateGesture})
  if(!shared){
    const localBrowser=new BrowserHub({id:'local',roots:()=>service.store.all('SELECT root,name FROM projects')})
    service.commands.browser=q=>localBrowser.handle({...q,_expectedStation:'local'},'desktop')
    app.once('before-quit',()=>{localBrowser.close().catch(()=>{})})
  }
  const closeReady=async({error})=>{
    if(!closing||ending)return
    if(error){closing=false;return}
    ending=true
    // Le service partagé survit à la fenêtre. En mode autonome, attendre les
    // terminaux de ce processus avant de laisser Electron se libérer.
    if(!shared){
      let timer
      try{
        await Promise.race([service.closeTerminals(),new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('Un terminal se ferme encore. Vérifiez le travail en cours puis fermez la fenêtre.')),10000)
        })])
      }catch(e){ending=false;closing=false;throw e}
      finally{clearTimeout(timer)}
    }
    setImmediate(()=>{if(!win.isDestroyed())win.close()})
  }
  const methods={...service.commands,ready:()=>{ready=true},copy:({text})=>{if(typeof text==='string'&&text.length<=1000000)clipboard.writeText(text)},version:()=>app.getVersion(),page:web.page,pageBounds:web.pageBounds,
    diffusion:({enabled})=>{
      const hidden=enabled===true
      web.mask(hidden)
      win.webContents.setAudioMuted(hidden)
      if(hidden)win.webContents.focus()
    },
    async savePiece({id,file}){
      const request={id,file,infoOnly:true}
      const item=await (shared?service.call('piece',request):service.commands.piece(request))
      const {filePath,canceled}=await dialog.showSaveDialog(win,{title:'Enregistrer une copie',defaultPath:basename(item.name)})
      if(canceled||!filePath)return false
      await exportPiece(join(dir,'pieces'),file,item.size,filePath,item.digest)
      return true
    },
    openDocument:payload=>externalDocument(app,payload),
    async revealDocument({id,path}){
      const tree=await (shared?service.call('tree'):service.commands.tree())
      const project=tree.projects.find(p=>p.id===id)
      if(!project)throw Error('Projet absent de ce Mac.')
      shell.showItemInFolder(await revealPath(project.root,path))
    },
    external:({url})=>shell.openExternal(cleanUrl(url)),closeReady}
  ipcMain.handle('desktop:call',async(e,name,payload,station)=>{
    if(ending||e.sender!==win.webContents||!e.senderFrame||e.senderFrame!==win.webContents.mainFrame||
       e.senderFrame.url!==entry||typeof name!=='string'||!payload||typeof payload!=='object'||Array.isArray(payload)){
      throw Error('Commande indisponible dans cette fenêtre.')
    }
    try{
      if(station&&shared)return {ok:true,value:await service.remote(name,payload,station)}
      if(!station&&name==='folders'&&payload.finder===true){
        const {filePaths}=await dialog.showOpenDialog(win,{properties:['openDirectory'],
          defaultPath:payload.path||undefined,title:'Choisir le dossier du projet'})
        if(!filePaths.length)return {ok:true,value:{cancelled:true}}
        payload={...payload,path:filePaths[0],finder:false}
      }
      if(Object.hasOwn(methods,name))return {ok:true,value:await methods[name](payload)}
      if(shared)return {ok:true,value:await service.call(name,payload)}
      if(name==='stations')return {ok:true,value:null}
      throw Error('Commande indisponible dans cette fenêtre.')
    }
    catch(e){return {ok:false,error:String(e.message||'La commande a échoué.').slice(0,2000)}}
  })
  desktopMenu(emit,kit)
  if(microphone){
    ipcMain.handle('desktop:dictation',async(e,action)=>{
      if(ending||e.sender!==win.webContents||!e.senderFrame||e.senderFrame!==win.webContents.mainFrame||e.senderFrame.url!==entry)throw Error('Fenêtre non autorisée.')
      if(action==='cancel')return microphone.cancel()
      if(action!=='listen')throw Error('Action inconnue.')
      try{return await microphone.listen(()=>!ending&&!win.isDestroyed()&&win.isFocused())}
      catch{throw Error('Impossible de dicter. Vérifiez Voix et l’accès au micro.')}
    })
    win.on('blur',microphone.cancel)
    win.webContents.on('render-process-gone',microphone.cancel)
    win.webContents.on('did-start-loading',microphone.cancel)
  }
  const closeVault=()=>{if(shared)service.call('vaultClosed').catch(()=>{})}
  win.webContents.on('render-process-gone',closeVault)
  win.webContents.on('did-start-navigation',event=>{if(ready&&event.isMainFrame&&!event.isSameDocument)closeVault()})
  win.webContents.on('will-navigate',(event,url)=>{
    if(url!==entry||closing)return event.preventDefault()
    ready=false
    web.close()
  })
  const previews=new Set(['about:srcdoc','about:blank',...['render.html','vendor/diagram.html','vendor/direct.html'].map(path=>new URL(path,entry).href)])
  win.webContents.on('will-frame-navigate',event=>{
    if(!event.isMainFrame&&!previews.has(event.url))event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-attach-webview',event=>event.preventDefault())
  win.once('ready-to-show',activate)
  app.on('second-instance',activate)
  app.on('activate',activate)
  win.on('close',async event=>{
    if(ending)return
    event.preventDefault()
    if(closing)return
    closing=true
    if(!checking&&await Promise.resolve(service.hasTerminal()).catch(()=>true)&&!await confirm('Fermer les terminaux ouverts ?','Leur fermeture peut interrompre des commandes en cours sur ce Mac.','Fermer')){
      closing=false
      return
    }
    if(!ready||win.webContents.isCrashed()||!win.webContents.getURL()){
      await closeReady({}).catch(e=>console.error(e.message))
      return
    }
    emit({type:'closing'})
  })
  win.on('closed',()=>{
    ending=true
    microphone?.cancel()
    ipcMain.removeHandler('desktop:dictation')
    ipcMain.removeHandler('desktop:call')
    web.close()
    Promise.resolve(service.close()).then(()=>release?.()).catch(e=>console.error(e.message))
  })
  win.loadURL(entry).catch(error=>{console.error(error);ending=true;win.close()})
}

app.on('window-all-closed',()=>app.quit())
if(!app.requestSingleInstanceLock())app.quit()
else app.whenReady().then(()=>{
  lockdown(session.defaultSession)
  openDesktop()
})
