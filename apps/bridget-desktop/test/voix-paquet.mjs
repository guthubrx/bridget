// Exécution volontaire du paquet Mac sur un compte vocal éphémère.
// Modèles de test déjà disponibles. Aucun accès au micro ou au haut-parleur.
import {join,resolve} from 'node:path'
import {createServer} from 'node:net'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,readdirSync,readFileSync,existsSync,rmSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'

const resources=resolve('dist/Bridget Desktop.app/Contents/Resources')
const {macKit,sharedSpeech,localDictation}=await import(join(resources,'app/main/voix-mac.mjs'))
assert.equal(process.platform,'darwin')
assert(process.env.STT_MODELES&&existsSync(join(process.env.STT_MODELES,'cohere-transcribe-2.0-Q8_0.gguf')))
const listener=createServer()
await new Promise(ok=>listener.listen(0,'127.0.0.1',ok))
const port=listener.address().port
assert.notEqual(port,9472)
await new Promise(ok=>listener.close(ok))
const home=mkdtempSync('/private/tmp/vocal-')
process.env.STT_DOSSIER=home
process.env.STT_SOCKET=join(home,'stt.sock')
process.env.TTS_PORT=String(port)
const prefix='app.guthubrx.voix.'+createHash('sha256').update(home).digest('hex').slice(0,10)
const id=name=>'gui/'+process.getuid()+'/'+prefix+'.'+name
const kit=macKit(resources)
const presence=()=>readdirSync(join(home,'applications')).map(p=>JSON.parse(readFileSync(join(home,'applications',p))))
const reader=sharedSpeech(kit)
try{
  assert.deepEqual(presence(),[{application:'Bridget',pid:process.pid}])
  assert(!existsSync(join(home,'active')))
  const output=await reader.speak('Bonjour, le soleil brille sur la montagne.')
  assert(output.wav.length>44)
  assert(!existsSync(process.env.STT_SOCKET))
  const pid=()=>execFileSync('launchctl',['print',id('tts')],{timeout:4000,encoding:'utf8'}).match(/pid = (\d+)/)[1]
  const first=pid()
  const other=kit.ouvrir('Application témoin')
  try{
    assert((await other.synthetiser('Bonjour.')).wav.length>44)
    assert.equal(first,pid())
    const pcm=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-ar','16000','-ac','1','-f','s16le','pipe:1'],{input:output.wav,timeout:6000})
    const frames=new Float32Array(Math.ceil(pcm.length/640)*320+16000)
    for(let i=0;i<pcm.length/2;i++)frames[i]=pcm.readInt16LE(2*i)/32768
    const reference=await other.diagnostic()
    const mic=localDictation({ouvrir(name){
      const session=kit.ouvrir(name)
      return {...session,
        async diagnostic(){assert.equal((await session.diagnostic()).pid,reference.pid)},
        async capturer({signal,surBloc}){
          for(let i=0;i<frames.length&&!signal.aborted;i+=320)await surBloc(frames.slice(i,i+320))
        }}
    }})
    assert.match(await mic.listen(()=>true),/soleil/i)
    assert.equal(readdirSync(join(home,'versions')).length,1)
  }finally{await other.fermer()}
}finally{
  await reader.close()
  for(const name of ['stt','tts']){
    if(existsSync(join(home,'agents',prefix+'.'+name+'.plist')))execFileSync('launchctl',['bootout',id(name)],{timeout:5000})
  }
  assert.deepEqual(presence(),[])
  rmSync(home,{recursive:true})
}
console.log('Deux clients, une installation, une synthèse partagée, dictée sur son injecté et retrait des présences vérifiés.')
