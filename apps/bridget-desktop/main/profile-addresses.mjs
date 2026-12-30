// Une seule intention par profil, dans la transaction qui crée ou archive le fil.
// Aucun message, texte ou droit n'est copié ici. Le maître conserve l'adresse.
export function installProfileAddresses(db){
  db.exec(`
    CREATE TABLE IF NOT EXISTS mission_dialogues(
      job TEXT PRIMARY KEY REFERENCES jobs(key) ON DELETE CASCADE,
      task TEXT NOT NULL UNIQUE, child TEXT NOT NULL, result INTEGER NOT NULL, digest TEXT NOT NULL,
      profile TEXT NOT NULL UNIQUE REFERENCES agents(id) ON DELETE CASCADE,
      thread TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS profile_address_changes(
      profile TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      project TEXT NOT NULL, identity TEXT NOT NULL, root TEXT NOT NULL,
      generation INTEGER NOT NULL, stamp TEXT NOT NULL, intent TEXT NOT NULL,
      retry INTEGER NOT NULL DEFAULT 0, attempt TEXT
    );
    CREATE INDEX IF NOT EXISTS profile_change_due ON profile_address_changes(project,retry);
  `)
  for(const [name,event,ids,intent] of [
    ['temporary',"UPDATE OF lifetime ON agents WHEN old.lifetime='persistent' AND new.lifetime='temporary'",'new.id',"'archive'"],
    ['return','UPDATE OF target ON threads WHEN old.target<>new.target AND new.target=new.agent','new.agent',"'restore'"],
    ['persistent',"UPDATE OF lifetime ON agents WHEN old.lifetime='temporary' AND new.lifetime='persistent'",'new.id',"'reserve'"],
    ['rename',"UPDATE OF name ON agents WHEN old.name<>new.name",'new.id',"'reserve'"],
    ['create','INSERT ON agents','new.id',"'reserve'"],
    ['attach','INSERT ON threads','new.agent',"CASE WHEN new.archived=0 THEN 'restore' ELSE 'archive' END"],
    ['archive','UPDATE OF archived ON threads WHEN old.archived<>new.archived','new.agent,new.target',
      "CASE WHEN new.archived=0 THEN 'restore' ELSE 'archive' END"],
    ['remove','DELETE ON threads','old.agent,old.target',"'archive'"],
    ['retarget','UPDATE OF target ON threads WHEN old.target<>new.target','old.target',"'archive'"]
  ]){
    db.exec(`CREATE TRIGGER IF NOT EXISTS profile_address_${name} AFTER ${event} BEGIN
      INSERT INTO profile_address_changes(profile,project,identity,root,generation,stamp,intent)
        SELECT a.id,a.project,p.identity,p.root,coalesce(c.generation,0),hex(randomblob(16)),${intent}
        FROM agents a JOIN projects p ON p.id=a.project LEFT JOIN custody c ON c.agent=a.id
        WHERE a.id IN (${ids}) AND a.kind='auto' AND a.lifetime='${name==='temporary'?'temporary':'persistent'}'
          AND coalesce(c.state,'active')='active'
        ON CONFLICT(profile) DO UPDATE SET stamp=excluded.stamp,intent=excluded.intent,retry=0;
    END`)
  }
  // Anciens Bureaux : ne considérer que les profils locaux encore ouverts.
  // Une intention en cours, un reçu ou une passation restent prioritaires.
  db.exec(`INSERT INTO profile_address_changes(profile,project,identity,root,generation,stamp,intent)
    SELECT a.id,a.project,p.identity,p.root,0,hex(randomblob(16)),'reserve'
    FROM agents a JOIN projects p ON p.id=a.project JOIN prefs o ON o.key='owner:'||p.identity
    WHERE a.kind='auto' AND a.lifetime='persistent' AND a.address IS NULL
      AND CASE WHEN json_valid(o.settings) THEN json_type(o.settings)='text' AND length(json_extract(o.settings,'$'))=36 ELSE 0 END
      AND NOT EXISTS(SELECT 1 FROM custody c WHERE c.agent=a.id)
      AND NOT EXISTS(SELECT 1 FROM prefs k WHERE k.key='personalAddress:'||a.id)
      AND EXISTS(SELECT 1 FROM threads t WHERE t.agent=a.id AND t.target=a.id AND t.project=a.project AND t.archived=0)
    ON CONFLICT(profile) DO NOTHING`)
  // Publier les noms des profils déjà rattachés avant cette version.
  db.exec(`INSERT INTO profile_address_changes(profile,project,identity,root,generation,stamp,intent)
    SELECT a.id,a.project,p.identity,p.root,coalesce(c.generation,0),hex(randomblob(16)),'reserve'
    FROM agents a JOIN projects p ON p.id=a.project JOIN prefs k ON k.key='personalAddress:'||a.id
      LEFT JOIN custody c ON c.agent=a.id
    WHERE a.kind='auto' AND a.lifetime='persistent' AND coalesce(c.state,'active')='active'
      AND NOT EXISTS(SELECT 1 FROM prefs n WHERE n.key='publishedContact:'||a.id AND n.settings=json_quote(a.name))
      AND EXISTS(SELECT 1 FROM threads t WHERE t.agent=a.id AND t.target=a.id AND t.project=a.project AND t.archived=0)
    ON CONFLICT(profile) DO NOTHING`)
}

// La même règle détermine la disponibilité annoncée et le dépôt effectif.
// Un fil emprunté par un autre agent ne peut pas recevoir le courrier du titulaire.
export function personalThread(s,project,profile){
  const rows=s.all(`SELECT t.id FROM threads t JOIN agents a ON a.id=t.agent
    WHERE a.project=? AND a.kind='auto' AND a.lifetime='persistent'
      AND t.project=a.project AND t.agent=? AND t.target=a.id AND t.archived=0 LIMIT 2`,
    project,profile)
  return rows.length===1?rows[0].id:null
}

export async function syncProfiles(bridge,p,stopped){
  const s=bridge.store
  const changes=s.all(`SELECT d.*,a.lifetime FROM profile_address_changes d JOIN agents a ON a.id=d.profile
    LEFT JOIN custody c ON c.agent=a.id
    WHERE d.project=? AND d.identity=? AND d.root=? AND (d.retry<=? OR d.attempt IS NOT ?)
      AND a.kind='auto' AND (a.lifetime='persistent' OR d.intent='archive') AND a.project=d.project
      AND coalesce(c.state,'active')='active' AND coalesce(c.generation,0)=d.generation
    ORDER BY d.retry,d.rowid LIMIT 8`,p.id,p.identity,p.root,Date.now(),bridge.addressSession)
  for(const {profile,stamp,lifetime} of changes){
    if(stopped())return
    const current=()=>!stopped()&&s.one('SELECT 1 FROM profile_address_changes WHERE profile=? AND stamp=?',profile,stamp)
    const request=action=>bridge.personalAddress(p,profile,action,current)
    if(!current())continue
    try{
      const cached=s.pref('personalAddress:'+profile,null)
      let record=await request(cached||lifetime==='temporary'?'read':'reserve')
      if(!current())continue
      const open=personalThread(s,p.id,profile)
      if(!open&&!record.archived)await request('archive')
      if(open&&record.archived)record=await request('restore')
      if(open&&current()){
        const {generation,address,revision}=record
        const name=s.must('agents',profile).name
        const guard=()=>{
          if(!current()||personalThread(s,p.id,profile)!==open||s.must('agents',profile).name!==name)
            throw Error('Le profil a changé pendant la publication.')
        }
        const reply=await bridge.call(p,'desktop_address',{profile,generation,
          operation:{action:'publish_contact',display_name:name,address,revision}},guard)
        guard()
        if(reply?.address!==address||reply.profile!==profile||reply.generation!==generation||
          reply.revision!==revision||reply.archived!==false)throw Error('Adresse à vérifier.')
        s.setPref('publishedContact:'+profile,name)
      }
      if(current())s.run('DELETE FROM profile_address_changes WHERE profile=? AND stamp=?',profile,stamp)
    }catch{
      // Limiter les contrôles d'une liaison absente. La prochaine lecture retrouve
      // d'abord le reçu du maître, même si sa réponse précédente a été perdue.
      if(current())s.run('UPDATE profile_address_changes SET retry=?,attempt=? WHERE profile=? AND stamp=?',
        Date.now()+60000,bridge.addressSession,profile,stamp)
    }
  }
}
