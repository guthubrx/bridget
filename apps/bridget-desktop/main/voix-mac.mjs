// Ce client reste dans le processus du Mac. Aucun appel réseau du Bureau
// ne peut ouvrir le micro. Le service de lecture ne reçoit que la synthèse.
import {createRequire} from 'node:module'
import {statSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'

const load=createRequire(import.meta.url)
export function macKit(resources){
  if(process.platform!=='darwin'||process.arch!=='arm64'||!resources)return null
  return load(join(resources,'voix','voix.cjs'))
}

export function sharedSpeech(kit){
  if(!kit)return null
  const client=kit.ouvrir('Bridget')
  const dir=process.env.STT_DOSSIER||join(homedir(),'Library/Application Support/guthubrx-stt')
  return {
    // Les deux fichiers sont remplacés atomiquement par Voix. Invalider les
    // anciennes lectures sans charger le dictionnaire ni les extraits sonores.
    revision:()=>['reglages','vocabulaire'].map(name=>{
      const s=statSync(join(dir,name+'.json'),{throwIfNoEntry:false,bigint:true})
      return s?s.ino+'-'+s.mtimeNs:'0'
    }).join('/'),
    speak:(text,voice)=>client.synthetiser(text,voice?{voice}:{}),
    close:()=>client.fermer()
  }
}

export function localDictation(kit){
  let active
  function cancel(){active?.abort()}
  async function listen(focused){
    if(active||!focused())throw Error('Dictée indisponible.')
    const control=new AbortController()
    const {signal}=control
    const client=kit.ouvrir('Bridget')
    active=control
    let result=''
    const limit=setTimeout(cancel,120000)
    try{
      // Établir la connexion avant le premier bloc audio.
      await client.diagnostic()
      if(signal.aborted||!focused())return ''
      await client.capturer({gesteUtilisateur:true,signal,surBloc:async block=>{
        if(signal.aborted)return
        const events=await client.envoyer(block)
        if(signal.aborted)return
        const end=events.find(event=>event.type==='parole_fin'&&event.texte?.trim())
        if(end){
          result=end.texte.trim()
          control.abort()
        }
      }})
      return result
    }finally{
      clearTimeout(limit)
      control.abort()
      try{await client.fermer()}finally{active=null}
    }
  }
  return {listen,cancel}
}
