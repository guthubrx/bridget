// Exécuté aussi sur un dépôt propre, sans modules privés, compte ou poste connecté.
import {run} from 'node:test'
import {basename} from 'node:path'
import {fileURLToPath} from 'node:url'

const suites=['text-size','queue-policy','receipts','live-activity','echoes','envelope','inbox','client-response',
  'worklist','connection','picker','store','piece-uploads','sleep','remise-stricte','pieces','branches']
const required=[
  ['text-size','150 000 caractères multilingues'],
  ['text-size','les décomptes de la saisie'],
  ['queue-policy','la mission porte uniquement la preuve du fil'],
  ['queue-policy','la limite choisie préserve le brouillon'],
  ['queue-policy','le dépôt hors ligne attend une place'],
  ['remise-stricte','363 - une file pleine conserve les deux consignes'],
  ['branches','362 - changer ensemble mandat et réglages'],
  ['branches','362 - Maintenant conserve la réponse locale si image illisible'],
  ['branches','362 - Maintenant conserve la réponse locale si modèle indisponible'],
  ['branches','Maintenant sur une réponse locale interrompue'],
  ['branches','Maintenant après réouverture sur disque, réponse arrêt confirmé'],
  ['branches','Maintenant après réouverture sur disque, réponse annulée sans preuve'],
  ['branches','362 - une modification des droits après le dépôt'],
  ['branches','362 - le clic immédiat du Bureau'],
  ['remise-stricte','362 - confirmer le mandat relu'],
  ['sleep','une panne pendant la clôture du refus'],
  ['sleep','la file pleine préserve les vingt messages'],
  ['sleep','la remise vérifie toute la file sans charger le texte'],
  ['sleep','363 - une autre page peut passer en tête'],
  ['remise-stricte','363 - cent messages hors ligne conservent leur ordre'],
  ['remise-stricte','363 - si le navigateur manque de place'],
  ['sleep','362 - retirer un rappel en attente'],
  ['sleep','362 - après dix minutes le rappel expiré'],
  ['sleep','362 - un échec du retrait conserve la file'],
  ['sleep','le code de dossier seul ne prouve pas un refus'],
  ['sleep','un reçu tardif contradictoire'],
  ['remise-stricte','362 - le dépôt hors ligne conserve'],
  ['remise-stricte','362 - un clic sur une ancienne adresse'],
  ['remise-stricte','362 - maintenant exige le geste'],
  ['pieces','une reprise vérifie le modèle sur le poste du dossier avant toute copie'],
  ...['pendant','après'].flatMap(cut=>['refus','échec'].map(path=>
    ['sleep','réouverture sur disque '+cut+' la transaction de reprise, '+path])),
  ['sleep','après annulation, une reprise refusée conserve la capture et le brouillon suivant'],
  ['remise-stricte','un refus du portail après écriture'],
  ['remise-stricte','un reçu contradictoire ne libère pas'],
  ['remise-stricte','un retrait de droit pendant la vérification'],
  ['remise-stricte','une admission hors ligne en cours'],
  ['pieces','362 - le projet non confirmé retient le fichier'],
  ['pieces','362 - le manque de place pour le contexte'],
  ['branches','362 - après réouverture le profil autonome'],
  ['receipts','362 - un écran lent ou une mesure absente'],
  ['receipts','362 - le reçu en vol reste prioritaire'],
  ['receipts','362 - le suivi rapide reste borné'],
  ['receipts','362 - la version du poste'],
  ['inbox','362 - le contrôle de version'],
  ['inbox','un retour non enregistré'],
  ['store','coupure après émission'],
  ['store','un message orphelin et un reçu hors projet'],
  ['piece-uploads','une pièce altérée'],
  ['store','la base de remise et ses journaux restent privés'],
  ['echoes','deux consignes identiques'],
  ['client-response','une réponse invalide ne donne jamais un reçu'],
  ['client-response','la perte de la préférence de vue se distingue du refus du poste'],
  ['store','brouillon, retour arrière'],
  ['store','un profil bifurqué garde son identité'],
  ['receipts','un ancien reçu sans admission'],
  ['receipts','362 - une réponse tardive de connexion'],
  ['inbox','362 - attendre la libération de sa propre identité après désactivation'],
  ['inbox','362 - attendre la libération de sa propre identité après fermeture du Bureau'],
  ['inbox','362 - attendre la libération de sa propre identité après réouverture interrompue'],
  ['inbox','362 - attendre la libération de sa propre identité après refus d’une autre fenêtre'],
  ['worklist','une remise en attente reste dans le groupe des missions ouvertes']
]
// Sur le poste de qualification, exercer aussi le service, ses modules
// locaux et les deux extrémités privées de la liaison.
if(process.argv.length>2){
  if(process.argv.length!==3||process.argv[2]!=='--bureau')throw Error('Option de qualification inconnue')
  suites.push('limit-change','turns','ordre-fils','silenio','bridge','advisor','transfer','network','realtime-rayonx-retention')
  required.push(
    ['limit-change','la confirmation est unique'],
    ['limit-change','un autre appareil, une autre portée'],
    ['bridge','la durée choisie avertit'],
    ['turns','363 - Maintenant en dernière page'],
    ['turns','362 - Maintenant via le Bureau avec pièce, liaison'],
    ['turns','362 - Maintenant via le Bureau avec pièce, taille'],
    ['turns','362 - Maintenant via le Bureau avec pièce, pièce'],
    ['turns','362 - Maintenant via le Bureau avec pièce, accord'],
    ['turns','362 - Maintenant via le Bureau avec pièce, panne après arrêt'],
    ['turns','coupure après demande d’arrêt'],
    ['turns','une nouvelle réponse pendant la connexion'],
    ['ordre-fils','un message en attente ou un travail actif empêche la suppression'],
    ['silenio','aucun fournisseur ne peut transmettre une pièce'],
    ['bridge','362 - un programme de liaison absent'],
    ['bridge','362 - le poste imposé par le dossier'],
    ['advisor','362 - le retrait d’un seul rappel'],
    ['advisor','362 - un rappel sans confirmation laisse passer'],
    ['advisor','362 - copier une adresse vérifie'],
    ['advisor','362 - le rappel du profil conserve'],
    ['advisor','362 - la confirmation personnelle'],
    ['advisor','362 - le réveil mesure la première admission'],
    ['advisor','un retrait suivi du retour au mandat précédent'],
    ['transfer','un pair déjà associé ne peut pas activer'],
    ['network','deux postes isolés, dépôt et relecture sous charge'],
    ['network','362 - le réseau peut être fermé avant la base'],
    ['realtime-rayonx-retention','après le repos, une rafale de messages']
  )
}
const files=suites.map(name=>fileURLToPath(new URL(name+'.test.mjs',import.meta.url)))
const passes=new Map(suites.map(s=>[s,[]]))
const started=performance.now()
const execArgv=process.argv.length>2?[]:['--import',new URL('./isolation-remise.mjs',import.meta.url).href]
for await(const {type,data} of run({files,concurrency:2,execArgv})){
  if(type==='test:fail'||type==='test:pass'&&(data.skip||data.todo)){
    console.error('Échec ou scénario non exécuté',data.name,data.details?.error??'')
    process.exitCode=1
  }else if(type==='test:pass'&&data.details?.type!=='suite'){
    passes.get(basename(data.file||'','.test.mjs'))?.push(data.name)
  }else if(type==='test:stderr')process.stderr.write(data.message)
}
for(const [suite,names] of passes){
  if(!names.length){
    console.error('Suite sans résultat',suite)
    process.exitCode=1
  }
  console.log(suite,names.length)
}
for(const [suite,name] of required){
  if(passes.get(suite).filter(n=>n.startsWith(name)).length!==1){
    console.error('Scénario absent ou ambigu',suite,name)
    process.exitCode=1
  }
}
console.log('Durée du contrôle en ms',Math.round(performance.now()-started))
