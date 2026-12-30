import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,writeFile,rm,realpath,lstat} from 'node:fs/promises'
import {join,resolve,relative,isAbsolute,sep} from 'node:path'
import {tmpdir} from 'node:os'
import {esc} from '../renderer/escape.mjs'
import {documentLimit} from '../renderer/link-choice.mjs'
import {requireThat} from './validation.mjs'

const invalid='Ce fichier ne peut pas être ouvert dans le navigateur.'
export function documentBytes({type,text,src,pdf}){
  let bytes,name
  if(type==='html'||type==='text'){
    requireThat(typeof text==='string'&&Buffer.byteLength(text)<=documentLimit(type),invalid)
    name=type==='html'?'document.html':'document.txt'
    // Le contenu HTML ne reçoit ni les droits de la page parente ni un chemin choisi par le message.
    bytes=Buffer.from(type==='html'?'<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; frame-src \'self\' about:; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:; base-uri \'none\'; form-action \'none\'"><style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="'+esc(text)+'"></iframe>':text)
  }else if(type==='image'){
    const match=typeof src==='string'&&src.length<=documentLimit(type)*4/3+32&&/^data:image\/(jpeg|gif|webp|png);base64,([a-z0-9+/=]+)$/i.exec(src)
    requireThat(match,invalid)
    name='image.'+match[1]
    bytes=Buffer.from(match[2],'base64')
  }else{
    requireThat(type==='pdf'&&typeof pdf==='string'&&pdf.length<=documentLimit(type)*4/3,invalid)
    bytes=Buffer.from(pdf,'base64')
    requireThat(bytes.subarray(0,5).toString()==='%PDF-',invalid)
    name='document.pdf'
  }
  // La page inclut ici le cadre de protection et son échappement.
  // La limite porte sur le fichier d’origine, contrôlé ci-dessus.
  if(type!=='html')requireThat(bytes.length<=documentLimit(type),invalid)
  return {bytes,name}
}
export async function externalDocument(app,payload){
  const {name,bytes}=documentBytes(payload)
  const {path}=await app.getApplicationInfoForProtocol('https:')
  requireThat(path&&isAbsolute(path),'Choisissez un navigateur par défaut sur ce Mac.')
  const dir=await mkdtemp(join(tmpdir(),'bridget-document-'))
  const clear=()=>rm(dir,{recursive:true,force:true}).catch(()=>{})
  try{
    await writeFile(join(dir,name),bytes,{flag:'wx',mode:0o600})
    await promisify(execFile)('/usr/bin/open',['-a',path,join(dir,name)],{timeout:8000})
    const cleanup=()=>{clearTimeout(timer);app.off('will-quit',cleanup);void clear()}
    const timer=setTimeout(cleanup,3600000)
    timer.unref()
    app.once('will-quit',cleanup)
  }catch(error){await clear();throw error}
}
export async function revealPath(root,path){
  const full=resolve(root,path),rel=relative(root,full)
  requireThat(rel&&!isAbsolute(path)&&!isAbsolute(rel)&&!rel.split(sep).some(x=>x.startsWith('.'))&&
    await realpath(full)===full&&(await lstat(full)).isFile(),'Ce fichier ne se trouve pas dans le projet de ce Mac.')
  return full
}
