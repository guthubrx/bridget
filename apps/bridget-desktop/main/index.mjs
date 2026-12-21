import { app, clipboard, BrowserWindow, ipcMain, dialog, Menu, Notification, shell, WebContentsView, session } from 'electron'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { desktopService } from './service.mjs'
import { cleanUrl } from './links.mjs'

process.umask(0o077)
const checking=process.argv.includes('--verification')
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
const binary=app.isPackaged?join(process.resourcesPath,'bridget-desktop-link'):resolve(root,'../../target/debug/bridget-desktop-link')
const security={sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,webviewTag:false,allowRunningInsecureContent:false}
const lockdown=s=>{
  s.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false))
  s.setPermissionCheckHandler(()=>false)
  s.on('will-download',event=>event.preventDefault())
}
function webPanel(win,emit) {
  let view=null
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
    const valid=visible&&[x,y,width,height].every(Number.isFinite)&&x>=0&&y>=0&&width>0&&height>0&&x+width<=w+1&&y+height<=h+1
    if(valid)view.setBounds({x:Math.round(x),y:Math.round(y),width:Math.floor(width),height:Math.floor(height)})
    view.setVisible(Boolean(valid))
  }
  return {page,pageBounds,close}
}

function desktopMenu(emit) {
  const cmd=(label,accelerator,action)=>({label,accelerator,click:()=>emit({type:'shortcut',action})})
  const menus=[
    {label:'Bridget Desktop',submenu:[
      {label:'À propos de Bridget Desktop',role:'about'},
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
  const win=new BrowserWindow({width:1420,height:908,minWidth:780,minHeight:560,title:'Bridget Desktop',
    show:false,backgroundColor:'#F7F8FC',titleBarStyle:'hiddenInset',trafficLightPosition:{x:16,y:17},
    webPreferences:{...security,preload:join(root,'preload.cjs'),spellcheck:true}})
  let closing=false,ending=false,ready=false,service
  const activate=()=>{if(!checking&&!win.isDestroyed()){if(win.isMinimized())win.restore();win.show();win.focus()}}
  const notifications=new Set()
  const emit=data=>{
    if(win.isDestroyed())return
    win.webContents.send('desktop:change',data)
    if(data.type==='job'&&!checking&&!win.isFocused()&&['decision','finished','failed'].includes(data.phase)
        &&service?.commands.tree().prefs.desktopNotifications&&Notification.isSupported()){
      const category=({decision:'permission',finished:'resultat',failed:'incident'})[data.phase]
      const key=data.key+':'+category
      if(notifications.has(key)||service.commands.tree().prefs.channels?.[category]==='coupe')return
      notifications.add(key)
      const n=new Notification({title:'Bridget Desktop',body:({decision:'Une décision est attendue.',finished:'Une réponse est disponible.',failed:'Une tâche a échoué.'})[data.phase],silent:true})
      n.on('click',()=>{activate();emit({type:'open-thread',id:data.thread})})
      n.show()
    }
  }
  const pick=async kind=>(await dialog.showOpenDialog(win,{properties:kind==='directory'?['openDirectory']:['openFile','multiSelections'],
    title:kind==='directory'?'Ouvrir un projet':'Joindre au message'})).filePaths
  const confirm=async(message,detail,action)=>(await dialog.showMessageBox(win,{message,detail,buttons:['Annuler',action],defaultId:0,cancelId:0,
    type:'question',noLink:true})).response===1
  const web=webPanel(win,emit)
  service=desktopService({dir,binary,emit,pick,confirm})
  const closeReady=({error})=>{
    if(!closing)return
    if(error){closing=false;return}
    ending=true
    setImmediate(()=>{if(!win.isDestroyed())win.close()})
  }
  const methods={...service.commands,ready:()=>{ready=true},copy:({text})=>{if(typeof text==='string'&&text.length<=1000000)clipboard.writeText(text)},version:()=>app.getVersion(),page:web.page,pageBounds:web.pageBounds,
    external:({url})=>shell.openExternal(cleanUrl(url)),closeReady}
  ipcMain.handle('desktop:call',async(e,name,payload)=>{
    if(ending||e.sender!==win.webContents||!e.senderFrame||e.senderFrame!==win.webContents.mainFrame||
       e.senderFrame.url!==entry||typeof name!=='string'||!Object.hasOwn(methods,name)||!payload||typeof payload!=='object'){
      throw Error('Commande indisponible dans cette fenêtre.')
    }
    try{return {ok:true,value:await methods[name](payload)}}
    catch(e){return {ok:false,error:String(e.message||'La commande a échoué.').slice(0,2000)}}
  })
  desktopMenu(emit)
  win.webContents.on('will-navigate',event=>event.preventDefault())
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
    if(service.hasTerminal()&&!checking&&!await confirm('Fermer les terminaux ouverts ?','Leur fermeture peut interrompre des commandes en cours sur ce Mac.','Fermer')){
      closing=false
      return
    }
    if(!ready||win.webContents.isCrashed()||!win.webContents.getURL()){closeReady({});return}
    emit({type:'closing'})
  })
  win.on('closed',()=>{
    ending=true
    ipcMain.removeHandler('desktop:call')
    web.close()
    service.close()
  })
  win.loadURL(entry).catch(error=>{console.error(error);ending=true;win.close()})
}

app.on('window-all-closed',()=>app.quit())
if(!app.requestSingleInstanceLock())app.quit()
else app.whenReady().then(()=>{
  lockdown(session.defaultSession)
  openDesktop()
})
