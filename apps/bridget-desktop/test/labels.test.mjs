import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { Store } from '../main/store.mjs'

function makeTempDir(){
  return mkdtempSync(join(tmpdir(),'bridget-labels-'))
}

test('migration v2 -> v3 idempotente fusionne les doublons Twinz/Tools sans perte de messages',()=>{
  const dir=makeTempDir()
  const file=join(dir,'desktop.db')
  try{
    // Créer une base v2 réaliste (groupes dupliqués sur plusieurs répertoires + messages)
    const raw=new DatabaseSync(file)
    raw.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE prefs(key TEXT PRIMARY KEY, settings TEXT NOT NULL);
      CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL UNIQUE,
        common TEXT NOT NULL, identity TEXT NOT NULL, settings TEXT NOT NULL DEFAULT '{}', collapsed INTEGER DEFAULT 0);
      CREATE TABLE groups_local(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects,
        name TEXT NOT NULL, parent TEXT REFERENCES groups_local, collapsed INTEGER DEFAULT 0);
      CREATE TABLE agents(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, groupId TEXT REFERENCES groups_local,
        name TEXT NOT NULL, kind TEXT NOT NULL, address TEXT, pilot INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0,
        mandate TEXT DEFAULT '', options TEXT DEFAULT '{}', lifetime TEXT NOT NULL, UNIQUE(project,address));
      CREATE TABLE threads(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects, agent TEXT NOT NULL REFERENCES agents,
        target TEXT NOT NULL REFERENCES agents, title TEXT NOT NULL, manual INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0,
        archived INTEGER DEFAULT 0, updated INTEGER NOT NULL, draft TEXT NOT NULL, version INTEGER DEFAULT 0, options TEXT DEFAULT '{}',
        handoff TEXT DEFAULT 'null', history TEXT DEFAULT '[]', kairn TEXT DEFAULT 'null');
      CREATE TABLE messages(id INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES threads, role TEXT NOT NULL,
        body TEXT NOT NULL, time INTEGER NOT NULL, job TEXT, files TEXT DEFAULT '[]', summary TEXT, meta TEXT DEFAULT '{}');
      CREATE TABLE origins(thread TEXT PRIMARY KEY REFERENCES threads, source TEXT NOT NULL, remote TEXT NOT NULL, address TEXT NOT NULL, originRoot TEXT NOT NULL DEFAULT '', fetched INTEGER NOT NULL DEFAULT 0);
      PRAGMA user_version=2;
    `)
    const p1=randomUUID(),p2=randomUUID(),p3=randomUUID()
    raw.prepare('INSERT INTO projects(id,name,root,common,identity,settings) VALUES(?,?,?,?,?,?)').run(p1,'73.parix','/tmp/73','/tmp/73',randomUUID(),'{"kairnProject":"parix"}')
    raw.prepare('INSERT INTO projects(id,name,root,common,identity,settings) VALUES(?,?,?,?,?,?)').run(p2,'74.voirie','/tmp/74','/tmp/74',randomUUID(),'{}')
    raw.prepare('INSERT INTO projects(id,name,root,common,identity,settings) VALUES(?,?,?,?,?,?)').run(p3,'64.bridget','/tmp/64','/tmp/64',randomUUID(),'{"kairnProject":"bridget"}')
    // Twinz dupliqué dans p1, p2, p3 + sous-groupe D3D dans p1
    const g1=randomUUID(),g1d=randomUUID(),g2=randomUUID(),g3=randomUUID(),g3t=randomUUID()
    raw.prepare('INSERT INTO groups_local VALUES(?,?,?,?,0)').run(g1,p1,'Twinz',null)
    raw.prepare('INSERT INTO groups_local VALUES(?,?,?,?,0)').run(g1d,p1,'D3D',g1)
    raw.prepare('INSERT INTO groups_local VALUES(?,?,?,?,0)').run(g2,p2,'Twinz',null)
    raw.prepare('INSERT INTO groups_local VALUES(?,?,?,?,0)').run(g3,p3,'Twinz',null)
    raw.prepare('INSERT INTO groups_local VALUES(?,?,?,?,0)').run(g3t,p3,'Tools',null)
    const a1=randomUUID(),a2=randomUUID(),a3=randomUUID(),a4=randomUUID()
    raw.prepare("INSERT INTO agents VALUES(?,?,?,?,?,NULL,1,1,'','{}','persistent')").run(a1,p1,g1d,'Rendu et façades','auto')
    raw.prepare("INSERT INTO agents VALUES(?,?,?,?,?,NULL,1,1,'','{}','persistent')").run(a2,p2,g2,'Pilote D3D','auto')
    raw.prepare("INSERT INTO agents VALUES(?,?,?,?,?,NULL,0,1,'','{}','persistent')").run(a3,p3,g3,'bridget desktop','auto')
    raw.prepare("INSERT INTO agents VALUES(?,?,?,?,?,NULL,0,0,'','{}','persistent')").run(a4,p3,null,'Fil non classé','auto')
    const t1=randomUUID()
    raw.prepare("INSERT INTO threads VALUES(?,?,?,?,?,'0',1,0,1000,'{\"text\":\"\",\"files\":[]}',0,'{}','null','[]','null')").run(t1,p1,a1,a1,'Rendu')
    raw.prepare("INSERT INTO messages(thread,role,body,time) VALUES(?,'user','Conserver ce message',1000)").run(t1)
    raw.prepare("INSERT INTO origins VALUES(?,'t3','rem-1',?,'/tmp/73',1000)").run(t1,randomUUID())
    raw.close()

    // Ouvrir avec Store -> déclenche migrateV3
    const s=new Store(file)
    assert.equal(s.one('PRAGMA user_version').user_version,3)
    const tree=s.tree()
    // Les 3 Twinz ont fusionné en 1 seul libellé global Twinz !
    const twinzLabels=tree.labels.filter(l=>l.name==='Twinz')
    assert.equal(twinzLabels.length,1)
    const d3d=tree.labels.find(l=>l.name==='D3D')
    assert.equal(d3d.parent,twinzLabels[0].id)
    // Tous les agents classés en v2 sont préservés en 'manual' (B1) pour qu'aucun classement v2 ne soit effacé au premier démarrage
    const a1Link=tree.agentLabels.find(x=>x.agent===a1)
    assert.equal(a1Link.label,d3d.id)
    assert.equal(a1Link.source,'manual')
    // B1 : au premier passage de synchro T3, une épingle v2 déjà posée et un classement v2 ne sont jamais effacés
    s.syncAgentLabelFromT3(a1,'',false)
    assert.equal(s.must('agents',a1).favorite,true)
    assert.equal(s.all('SELECT label FROM agent_labels WHERE agent=?',a1).length,1)
    assert.equal(tree.agentLabels.find(x=>x.agent===a2).label,twinzLabels[0].id)
    assert.equal(tree.agentLabels.find(x=>x.agent===a3).label,twinzLabels[0].id)
    assert.equal(tree.agentLabels.find(x=>x.agent===a4),undefined)
    // Message intégralement préservé
    assert.equal(s.one('SELECT body FROM messages WHERE thread=?',t1).body,'Conserver ce message')
    // Projets métier 1:1 auto-créés sans copier kairnProject (M9 : vider le champ du répertoire fonctionne toujours)
    assert.equal(tree.businessProjects.length,3)
    assert.equal(s.effectiveKairnProject(s.must('projects',p1)),'parix')
    s.editProject(p1,{settings:{kairnProject:''}})
    assert.equal(s.effectiveKairnProject(s.must('projects',p1)),'')
    s.close()

    // Réouverture : migration 100 % idempotente
    const s2=new Store(file)
    assert.equal(s2.tree().labels.filter(l=>l.name==='Twinz').length,1)
    assert.equal(s2.tree().businessProjects.length,3)
    s2.close()
  }finally{
    rmSync(dir,{recursive:true,force:true})
  }
})

test('libellés hiérarchiques, anti-cycle, multi-libellés Gmail, DnD exact, sortie racine et synchro T3 non destructive',()=>{
  const s=new Store(':memory:')
  const p1=s.project('/tmp/73.parix','/tmp/73.parix','73.parix')
  const p2=s.project('/tmp/74.voirie','/tmp/74.voirie','74.voirie')
  const a1=s.agent(p1.id,{name:'Pilote DOT',kind:'auto'})
  const a2=s.agent(p2.id,{name:'Pilote D3D',kind:'auto'})
  const a3=s.agent(p1.id,{name:'Sauvegarde et reprise',kind:'auto'})

  // Hiérarchie libre 3 niveaux + anti-cycle
  const twinz=s.label({name:'Twinz'})
  const d3d=s.label({name:'D3D',parent:twinz.id})
  const voirie=s.label({name:'Voirie',parent:d3d.id})
  const tools=s.label({name:'Tools'})
  assert.throws(()=>s.label({id:twinz.id,parent:voirie.id}),/boucle/)
  assert.throws(()=>s.label({id:d3d.id,parent:d3d.id}),/boucle/)

  // Synchro T3 initiale + ajout d'un second libellé manuel (façon Gmail)
  assert.equal(s.syncAgentLabelFromT3(a3.id,'Twinz / DRP',true),true)
  assert.equal(s.must('agents',a3.id).favorite,true)
  s.setAgentLabels({agents:[a3.id],add:[tools.id],manual:true})
  assert.equal(s.all('SELECT * FROM agent_labels WHERE agent=?',a3.id).length,2)
  assert.equal(s.must('agents',a3.id).manual_label_override,false)

  // Déplacement dans T3 : met à jour le lien t3 (DRP -> DOT) sans JAMAIS effacer le lien manuel Tools !
  assert.equal(s.syncAgentLabelFromT3(a3.id,'Twinz / DOT',false),true)
  const linksAfterT3=s.all('SELECT label,source FROM agent_labels WHERE agent=?',a3.id)
  assert.equal(linksAfterT3.length,2)
  assert.ok(linksAfterT3.some(x=>x.label===tools.id&&x.source==='manual'))
  const dotLabel=s.one("SELECT id FROM labels WHERE name='DOT'")
  assert.ok(linksAfterT3.some(x=>x.label===dotLabel.id&&x.source==='t3'))

  // Retrait manuel du libellé T3 -> verrouille manual_label_override=1, T3 ne réécrase plus !
  s.setAgentLabels({agents:[a3.id],remove:[dotLabel.id],manual:true})
  assert.equal(s.must('agents',a3.id).manual_label_override,true)
  assert.equal(s.syncAgentLabelFromT3(a3.id,'Twinz / D3D',true),false)
  assert.deepEqual(s.all('SELECT label FROM agent_labels WHERE agent=?',a3.id).map(r=>r.label),[tools.id])

  // DnD : placer a1 et a2 à des positions exactes dans Tools, puis réordonner
  s.reorderTree({parent:tools.id,items:[{kind:'agent',id:a1.id},{kind:'agent',id:a3.id},{kind:'agent',id:a2.id}]})
  assert.deepEqual(
    s.all('SELECT agent FROM agent_labels WHERE label=? ORDER BY sort_order',tools.id).map(r=>r.agent),
    [a1.id,a3.id,a2.id]
  )

  // Sortir a2 de Tools vers la racine entre Twinz et Tools (root_order)
  s.reorderTree({
    parent:null,
    moving:[{kind:'agent',id:a2.id}],
    removeFromLabel:tools.id,
    order:[{kind:'label',id:twinz.id},{kind:'agent',id:a2.id},{kind:'label',id:tools.id}]
  })
  assert.equal(s.one('SELECT * FROM agent_labels WHERE agent=? AND label=?',a2.id,tools.id),undefined)
  assert.equal(s.must('agents',a2.id).root_order,20)
  assert.equal(s.must('labels',twinz.id).sort_order,10)
  assert.equal(s.must('labels',tools.id).sort_order,30)

  // Imbrication dossier Tools dans Twinz + anti-cycle dans reorderTree
  assert.throws(()=>s.reorderTree({parent:voirie.id,moving:[{kind:'label',id:twinz.id}],order:[{kind:'label',id:twinz.id}]}),/boucle/)
  s.reorderTree({parent:twinz.id,moving:[{kind:'label',id:tools.id}],order:[{kind:'label',id:d3d.id},{kind:'label',id:tools.id}]})
  assert.equal(s.must('labels',tools.id).parent,twinz.id)

  // Unclassify : retire tous les libellés et root_order
  s.reorderTree({unclassify:true,moving:[{kind:'agent',id:a2.id}]})
  assert.equal(s.must('agents',a2.id).root_order,null)
  assert.equal(s.all('SELECT * FROM agent_labels WHERE agent=?',a2.id).length,0)

  // Compatibilité des anciens clients avec les épingles
  s.setQuickAccess({agents:[a1.id,a2.id],value:true})
  assert.equal(s.must('agents',a1.id).favorite,true)
  assert.equal(s.must('agents',a2.id).favorite,true)
  s.setQuickAccess({agents:[a1.id],value:false})
  assert.equal(s.must('agents',a1.id).favorite,false)

  // Projets métier multi-répertoires (1 Projet -> N Répertoires, Kairn partagé)
  const bpTwinz=s.businessProject({name:'Twinz',kairnProject:'parix'})
  s.assignBusinessProject(p1.id,bpTwinz.id)
  s.assignBusinessProject(p2.id,bpTwinz.id)
  assert.equal(s.effectiveKairnProject(s.must('projects',p1.id)),'parix')
  assert.equal(s.effectiveKairnProject(s.must('projects',p2.id)),'parix')

  // Dissolution d'un dossier remonte les sous-dossiers et garde les agents intacts
  s.unlabel(d3d.id)
  assert.equal(s.must('labels',voirie.id).parent,twinz.id)
  assert.ok(s.must('agents',a1.id))
  s.close()
})

test('garanties de contre-revue : voisins multi-libellés préservés, garde custody, protection renommage/épingle et bornes SQLite',()=>{
  const s=new Store(':memory:')
  const p=s.project('/tmp/64.bridget','/tmp/64.bridget','64.bridget')
  const aX=s.agent(p.id,{name:'Fil X',kind:'auto'})
  const aY=s.agent(p.id,{name:'Fil Y (dans A et B)',kind:'auto'})
  const aZ=s.agent(p.id,{name:'Fil Z (gelé)',kind:'auto'})
  const lA=s.label({name:'Dossier A'})
  const lB=s.label({name:'Dossier B'})

  // X dans A, Y dans A et B, Z dans B (et Z gelé en custody)
  s.setAgentLabels({agents:[aX.id],add:[lA.id],manual:true})
  s.setAgentLabels({agents:[aY.id],add:[lA.id,lB.id],manual:true})
  s.setAgentLabels({agents:[aZ.id],add:[lB.id],manual:true})
  s.run("INSERT INTO custody(agent,state,generation,peer,move) VALUES(?,'frozen',1,'m1','move-1')",aZ.id)

  // B2 + M3 : déplacer X de A vers B ne retire PAS A à Y, et Z gelé dans B ne bloque PAS le dépôt de X
  s.reorderTree({
    parent:lB.id,
    moving:[{kind:'agent',id:aX.id,fromLabel:lA.id}],
    order:[{kind:'agent',id:aY.id},{kind:'agent',id:aX.id},{kind:'agent',id:aZ.id}],
    removeFromLabel:lA.id
  })
  assert.equal(s.one('SELECT 1 FROM agent_labels WHERE agent=? AND label=?',aX.id,lA.id),undefined)
  assert.ok(s.one('SELECT 1 FROM agent_labels WHERE agent=? AND label=?',aX.id,lB.id))
  assert.ok(s.one('SELECT 1 FROM agent_labels WHERE agent=? AND label=?',aY.id,lA.id),'Y doit conserver Dossier A')
  assert.ok(s.one('SELECT 1 FROM agent_labels WHERE agent=? AND label=?',aY.id,lB.id),'Y doit conserver Dossier B')
  // Essayer de déplacer Z (gelé) lui-même reste refusé
  assert.throws(()=>s.reorderTree({parent:lA.id,moving:[{kind:'agent',id:aZ.id}],order:[{kind:'agent',id:aZ.id}]}),/Transfert/)

  // M1 : épingler manuellement X pose manual_label_override=1 et le remonte en tête de Dossier B
  s.agent(p.id,{id:aX.id,name:aX.name,favorite:true})
  assert.equal(s.must('agents',aX.id).manual_label_override,true)
  const ordB=s.all('SELECT agent FROM agent_labels WHERE label=? ORDER BY sort_order',lB.id).map(r=>r.agent)
  assert.equal(ordB[0],aX.id)
  // La synchro T3 ne peut plus annuler l'épingle manuelle de X
  assert.equal(s.syncAgentLabelFromT3(aX.id,'Autre',false),false)
  assert.equal(s.must('agents',aX.id).favorite,true)

  // M2 : renommer un dossier issu de T3 protège ses agents contre la recréation par T3
  const aT3=s.agent(p.id,{name:'Fil T3',kind:'auto'})
  assert.equal(s.syncAgentLabelFromT3(aT3.id,'AncienGroupe',false),true)
  const oldLbl=s.one("SELECT * FROM labels WHERE name='AncienGroupe'")
  s.label({id:oldLbl.id,name:'NouveauNom'})
  assert.equal(s.must('agents',aT3.id).manual_label_override,true)
  assert.equal(s.syncAgentLabelFromT3(aT3.id,'AncienGroupe',false),false)
  assert.equal(s.one("SELECT * FROM labels WHERE name='AncienGroupe'"),undefined)

  // Mineur 1 + Mineur 4 : libellé manuel identique à T3 = 0 faux changement ; nom T3 exotique (>180 car + contrôle) nettoyé
  const aClean=s.agent(p.id,{name:'Fil propre',kind:'auto'})
  const lblSame=s.label({name:'Stable'})
  s.setAgentLabels({agents:[aClean.id],add:[lblSame.id],manual:true})
  s.syncAgentLabelFromT3(aClean.id,'Stable',false)
  assert.equal(s.syncAgentLabelFromT3(aClean.id,'Stable',false),false)
  const longBad='A'.repeat(220)+'\u0007\nTest'
  assert.equal(s.syncAgentLabelFromT3(aClean.id,longBad,false),true)

  // M8 : borne sort_order contre dépassement SQLite
  const lblBig=s.label({name:'Borne',sort_order:Number.MAX_SAFE_INTEGER})
  assert.ok(lblBig.sort_order<1000000)
  const lblNext=s.label({name:'Borne 2'})
  assert.ok(Number.isSafeInteger(lblNext.sort_order))
  assert.ok(s.tree().labels.length>=2)
  s.close()
})

test('Une seule épingle par agent, classement et ordre préservés après deux ouvertures',t=>{
  const dir=makeTempDir(),file=join(dir,'desktop.db')
  let s=new Store(file)
  t.after(()=>{s.close();rmSync(dir,{recursive:true,force:true})})
  const p=s.project(dir),group=s.label({name:'Atelier'})
  const ids=['Dessin','Volume','Lumière','Contrôle'].map(name=>s.agent(p.id,{name,kind:'local'}).id)
  const [ancien,commun,favori,autre]=ids
  s.setAgentLabels({agents:ids,add:[group.id],manual:true})
  const thread=s.newThread(ancien,'Esquisse')
  s.run('UPDATE agents SET quick_access=1,quick_access_order=20 WHERE id=?',ancien)
  s.run('UPDATE agents SET quick_access=1,quick_access_order=10,favorite=1 WHERE id=?',commun)
  s.run('UPDATE agents SET favorite=1 WHERE id=?',favori)
  const pins=()=>s.all('SELECT id FROM agents WHERE favorite=1 ORDER BY quick_access_order=0,quick_access_order').map(a=>a.id)
  s.close()
  s=new Store(file)
  assert.deepEqual(pins(),[commun,ancien,favori])
  assert.equal(s.one('SELECT count(*) n FROM agents WHERE quick_access=1').n,0)
  s.reorderTree({section:'project',ids})
  s.reorderTree({section:'quick',ids:[ancien,commun,favori]})
  assert.equal(s.must('agents',autre).sidebar_order,40)
  assert.deepEqual(pins(),[ancien,commun,favori])
  s.setQuickAccess({agents:[ancien],value:false})
  s.close()
  s=new Store(file)
  assert.deepEqual(pins(),[commun,favori])
  assert.equal(s.getThread(thread.id).agent,ancien)
  assert.equal(s.one('SELECT COUNT(*) n FROM agent_labels WHERE label=?',group.id).n,4)
})
