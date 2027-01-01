//! Débordement durable avant Seen. Le maître reste l'autorité de remise.
use bridget_transport::protocol::DaemonToWrapper;
use rusqlite::{Connection, OptionalExtension, params};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, Instant};

pub(crate) fn private_connection(path: &Path) -> Result<Connection, String> {
    let parent = path.parent().ok_or("spool_parent_missing")?;
    crate::environment::ensure_private_directory(parent)?;
    // Le contrat permet les alias système /tmp et /var sur macOS. SQLite
    // NOFOLLOW les refuse aussi : résoudre le parent déjà validé, puis
    // revalider ses deux formes, sans suivre le dernier composant du fichier.
    let parent = parent.canonicalize().map_err(|e| e.to_string())?;
    crate::environment::ensure_private_directory(&parent)?;
    crate::environment::validate_path(path)?;
    let path = parent.join(path.file_name().ok_or("spool_name_missing")?);
    // Un journal existant participe à la récupération dès la première lecture.
    // Ne jamais l'ouvrir sous une autre identité ni créer une base de remplacement.
    let private = |m: &std::fs::Metadata| {
        m.is_file()
            && m.uid() == bridget_transport::fsutil::effective_uid()
            && m.mode() & 0o077 == 0
            && m.nlink() == 1
    };
    for suffix in ["-journal", "-wal", "-shm"] {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        match std::fs::symlink_metadata(sidecar) {
            Ok(m) if !private(&m) => return Err("spool_private_file_required".into()),
            Ok(_) if !path.try_exists().map_err(|e| e.to_string())? => {
                return Err("spool_database_missing".into());
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path)
        .map_err(|e| e.to_string())?;
    let m = file.metadata().map_err(|e| e.to_string())?;
    if !private(&m) {
        return Err("spool_private_file_required".into());
    }
    let conn = Connection::open_with_flags(
        &path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
            | rusqlite::OpenFlags::from_bits_retain(rusqlite::ffi::SQLITE_OPEN_NOFOLLOW),
    )
    .map_err(|e| e.to_string())?;
    conn.busy_timeout(std::time::Duration::from_secs(1))
        .map_err(|e| e.to_string())?;
    Ok(conn)
}

pub(crate) struct DeliverySpool {
    conn: Connection,
    instance: String,
}

// Normaliser seulement une copie pour comparer deux remises. Ne jamais
// réécrire l'origine, la durée ou les libellés de la première enveloppe.
pub(crate) fn normalize_replay_metadata(
    old: &mut bridget_core::BridgetMessage,
    new: &bridget_core::BridgetMessage,
) {
    old.deadline_at = new.deadline_at;
    old.from_display_name = new.from_display_name.clone();
    old.thread_display_title = new.thread_display_title.clone();
    old.thread_requester = new.thread_requester.clone();
    // L'attestation de l'utilisateur est relue à chaque remise : Bridget Desktop
    // peut avoir redémarré entre deux tentatives. Toute autre origine reste figée.
    let user = |origin: &Option<bridget_core::MessageOrigin>| {
        matches!(origin, None | Some(bridget_core::MessageOrigin::Human))
    };
    if user(&old.origin) && user(&new.origin) {
        old.origin = new.origin;
    }
}

/// Les libellés et le délai de tour sont recalculés à la reconnexion.
/// Garder la première enveloppe ; une nouvelle autorisation de remise en cours
/// de tour ne peut que restreindre celle déjà conservée, jamais l'élargir.
pub(crate) fn reconcile_delivery_replay(
    prior: &DaemonToWrapper,
    incoming: &DaemonToWrapper,
) -> Result<DaemonToWrapper, String> {
    let mut comparable = prior.clone();
    let (
        DaemonToWrapper::DeliverIdempotent {
            message: old,
            mid_turn_ok: old_mid,
            ..
        },
        DaemonToWrapper::DeliverIdempotent {
            message: new,
            mid_turn_ok: new_mid,
            ..
        },
    ) = (&mut comparable, incoming)
    else {
        return Err("spool_idempotent_delivery_required".into());
    };
    normalize_replay_metadata(old, new);
    *old_mid = *new_mid;
    if serde_json::to_vec(&comparable).map_err(|e| e.to_string())?
        != serde_json::to_vec(incoming).map_err(|e| e.to_string())?
    {
        return Err("spool_envelope_changed".into());
    }
    let mut frozen = prior.clone();
    if let (
        DaemonToWrapper::DeliverIdempotent {
            mid_turn_ok: old, ..
        },
        DaemonToWrapper::DeliverIdempotent {
            mid_turn_ok: new, ..
        },
    ) = (&mut frozen, incoming)
        && old != new
    {
        *old = Some(false);
    }
    Ok(frozen)
}

impl DeliverySpool {
    pub(crate) fn open(path: &Path, instance: &str) -> Result<Self, String> {
        let conn = private_connection(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
            CREATE TABLE IF NOT EXISTS inbox244 (
                seq INTEGER PRIMARY KEY, delivery_id TEXT NOT NULL UNIQUE,
                instance TEXT NOT NULL, message_id TEXT NOT NULL, frame BLOB NOT NULL);
            CREATE INDEX IF NOT EXISTS inbox244_message ON inbox244(message_id);",
        )
        .map_err(|e| e.to_string())?;
        let foreign: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM inbox244 WHERE instance<>?1)",
                [instance],
                |r| r.get(0),
            )
            .map_err(|e| e.to_string())?;
        if foreign {
            return Err("spool_instance_changed".into());
        }
        // Les anciennes lignes restent sans horodatage : aucun délai inventé.
        let dated: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('inbox244') WHERE name='received_at')",
            [], |r| r.get(0),
        ).map_err(|e| e.to_string())?;
        if !dated {
            conn.execute("ALTER TABLE inbox244 ADD COLUMN received_at INTEGER", [])
                .map_err(|e| e.to_string())?;
        }
        Ok(Self {
            conn,
            instance: instance.into(),
        })
    }
    pub(crate) fn has_pending(&self) -> bool {
        // Une erreur de lecture ne peut pas annoncer la file vide.
        self.conn
            .query_row("SELECT EXISTS(SELECT 1 FROM inbox244)", [], |r| r.get(0))
            .unwrap_or(true)
    }
    pub(crate) fn defer(&self, frame: &DaemonToWrapper) -> Result<(), String> {
        let DaemonToWrapper::DeliverIdempotent {
            delivery_id,
            recipient_instance_id,
            message,
            ..
        } = frame
        else {
            return Err("spool_idempotent_delivery_required".into());
        };
        if recipient_instance_id != &self.instance {
            return Err("spool_instance_changed".into());
        }
        let bytes = serde_json::to_vec(frame).map_err(|e| e.to_string())?;
        let previous: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT frame FROM inbox244 WHERE delivery_id=?1",
                [delivery_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(previous) = previous {
            // La date de tour et les libellés sont recalculés par le maître
            // au raccordement. Garder la première trame : aucun report de
            // délai, gain d'autorité ou second dépôt n'est permis ici.
            let prior: DaemonToWrapper =
                serde_json::from_slice(&previous).map_err(|_| "spool_frame_corrupt".to_string())?;
            let frozen = reconcile_delivery_replay(&prior, frame)?;
            let retained = serde_json::to_vec(&frozen).map_err(|e| e.to_string())?;
            if retained != previous {
                self.conn
                    .execute(
                        "UPDATE inbox244 SET frame=?1 WHERE delivery_id=?2",
                        params![retained, delivery_id],
                    )
                    .map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        self.conn
            .execute(
                "INSERT INTO inbox244(delivery_id,instance,message_id,frame,received_at) VALUES(?1,?2,?3,?4,unixepoch())",
                params![delivery_id, self.instance, message.id, bytes],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    pub(crate) fn cancel(&self, message_id: &str) -> Result<(), String> {
        self.conn
            .execute("DELETE FROM inbox244 WHERE message_id=?1", [message_id])
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    pub(crate) fn next(&mut self) -> Result<Option<DaemonToWrapper>, String> {
        self.next_with_wait().map(|row| row.map(|(frame, _)| frame))
    }

    // Conserver la première réception, même après reconnexion. La file mémoire
    // impute déjà cette attente au délai de réponse, jamais au budget du tour.
    pub(crate) fn next_with_wait(&mut self) -> Result<Option<(DaemonToWrapper, Instant)>, String> {
        let tx = self.conn.transaction().map_err(|e| e.to_string())?;
        let first: Option<(i64, usize, u64)> = tx
            .query_row(
                "SELECT seq,length(frame),max(0,unixepoch()-coalesce(received_at,unixepoch())) FROM inbox244 ORDER BY seq LIMIT 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?,r.get(2)?)),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let Some((seq, len, waited)) = first else {
            return Ok(None);
        };
        if len >= bridget_transport::jsonl::MAX_DAEMON_FRAME_BYTES {
            return Err("spool_frame_corrupt".into());
        }
        let bytes: Vec<u8> = tx
            .query_row("SELECT frame FROM inbox244 WHERE seq=?1", [seq], |r| {
                r.get(0)
            })
            .map_err(|e| e.to_string())?;
        let frame: DaemonToWrapper = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        if !matches!(&frame,DaemonToWrapper::DeliverIdempotent{recipient_instance_id,..} if recipient_instance_id==&self.instance)
        {
            return Err("spool_instance_changed".into());
        }
        let received = Instant::now()
            .checked_sub(Duration::from_secs(waited))
            .ok_or("spool_wait_out_of_range")?;
        // Avant Seen seulement. Si le processus s'arrête ensuite, le maître
        // reprend la même remise ; les reçus existants interdisent un doublon.
        tx.execute("DELETE FROM inbox244 WHERE seq=?1", [seq])
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(Some((frame, received)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spec271_spool_system_temp_alias_keeps_user_symlink_refusal() {
        let root = Path::new("/tmp").join(format!("p271-{}", uuid::Uuid::new_v4().simple()));
        crate::environment::ensure_private_directory(&root).unwrap();
        let path = root.join("inbox.sqlite");
        let conn = private_connection(&path).expect("alias système autorisé par le namespace");
        assert_eq!(std::fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        drop(conn);
        let real = root.join("private");
        crate::environment::ensure_private_directory(&real).unwrap();
        let link = root.join("redirect");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        assert!(private_connection(&link.join("forbidden.sqlite")).is_err());
        assert!(!real.join("forbidden.sqlite").exists());
        let linked_file = root.join("linked.sqlite");
        std::os::unix::fs::symlink(&path, &linked_file).unwrap();
        assert!(private_connection(&linked_file).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn spool362_preserves_orphan_journal_and_requires_private_files() {
        let root = Path::new("/tmp").join(format!("p362-{}", uuid::Uuid::new_v4().simple()));
        crate::environment::ensure_private_directory(&root).unwrap();
        let db = root.join("inbox.sqlite");
        for suffix in ["-journal", "-wal", "-shm"] {
            let journal = root.join(format!("inbox.sqlite{suffix}"));
            std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(&journal)
                .unwrap();
            std::fs::write(&journal, b"preuve").unwrap();
            assert_eq!(
                private_connection(&db).err().as_deref(),
                Some("spool_database_missing")
            );
            assert!(!db.exists());
            let other = root.join("other");
            std::fs::hard_link(&journal, &other).unwrap();
            assert_eq!(
                private_connection(&db).err().as_deref(),
                Some("spool_private_file_required")
            );
            assert_eq!(std::fs::read(&journal).unwrap(), b"preuve");
            std::fs::remove_file(other).unwrap();
            std::fs::remove_file(journal).unwrap();
        }
        std::fs::remove_dir_all(root).unwrap();
    }
    fn frame(id: &str) -> DaemonToWrapper {
        let mut message = bridget_core::BridgetMessage::new("a", "b", id);
        message.id = id.into();
        DaemonToWrapper::DeliverIdempotent {
            delivery_id: id.into(),
            recipient_instance_id: "instance".into(),
            delivery_generation: 1,
            expires_at: 200,
            message,
            execution: None,
            mid_turn_ok: None,
        }
    }
    #[test]
    fn spool_wait_survives_reopen_and_replay_without_changing_deadlines() {
        let root = std::env::temp_dir().join(format!("spool-wait-{}", uuid::Uuid::new_v4()));
        let path = root.join("queue.sqlite");
        let mut original = frame("wait");
        if let DaemonToWrapper::DeliverIdempotent { message, .. } = &mut original {
            message.deadline_at = Some(150);
            message.reply_timeout = Some(60);
        }
        let spool = DeliverySpool::open(&path, "instance").unwrap();
        spool.defer(&original).unwrap();
        spool
            .conn
            .execute("UPDATE inbox244 SET received_at=unixepoch()-3600", [])
            .unwrap();
        drop(spool);
        let mut spool = DeliverySpool::open(&path, "instance").unwrap();
        spool.defer(&original).unwrap();
        let (actual, received) = spool.next_with_wait().unwrap().unwrap();
        assert!(received.elapsed() >= Duration::from_secs(3600));
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            serde_json::to_value(original).unwrap()
        );
        assert!(!spool.has_pending());
        drop(spool);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn spec253_replay_metadata_never_increases_mid_turn_authority() {
        let root = std::env::temp_dir().join(format!("spool253-{}", uuid::Uuid::new_v4()));
        let path = root.join("queue.sqlite");
        let mut original = frame("a");
        if let DaemonToWrapper::DeliverIdempotent { mid_turn_ok, .. } = &mut original {
            *mid_turn_ok = Some(true);
        }
        let spool = DeliverySpool::open(&path, "instance").unwrap();
        spool.defer(&original).unwrap();
        let mut replay = original.clone();
        if let DaemonToWrapper::DeliverIdempotent {
            message,
            mid_turn_ok,
            ..
        } = &mut replay
        {
            message.deadline_at = Some(999);
            *mid_turn_ok = Some(false);
        }
        spool.defer(&replay).unwrap();
        spool.defer(&original).unwrap();
        drop(spool);
        let mut spool = DeliverySpool::open(&path, "instance").unwrap();
        assert!(
            matches!(spool.next().unwrap().unwrap(),DaemonToWrapper::DeliverIdempotent {mid_turn_ok:Some(false),message,..} if message.deadline_at.is_none())
        );
        let mut forged = original.clone();
        if let DaemonToWrapper::DeliverIdempotent { message, .. } = &mut forged {
            message.body = "different".into();
        }
        assert!(reconcile_delivery_replay(&original, &forged).is_err());
        drop(spool);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn spec248_spool_reconnexion_garde_premiere_trame_et_refuse_contenu_change() {
        let root = std::env::temp_dir().join(format!("spool248-{}", uuid::Uuid::new_v4()));
        let path = root.join("queue.sqlite");
        let original = frame("d");
        let spool = DeliverySpool::open(&path, "instance").unwrap();
        spool.defer(&original).unwrap();
        let mut replay = frame("d");
        if let DaemonToWrapper::DeliverIdempotent { message, .. } = &mut replay {
            message.deadline_at = Some(999);
            message.from_display_name = Some("Nouveau libellé".into());
            message.thread_display_title = Some("Titre".into());
        }
        spool.defer(&replay).unwrap();
        // L'attestation de l'utilisateur peut apparaître ou manquer, pas une autre origine.
        for (origin, accepted) in [
            (bridget_core::MessageOrigin::Human, true),
            (bridget_core::MessageOrigin::System, false),
        ] {
            let mut attested = replay.clone();
            if let DaemonToWrapper::DeliverIdempotent { message, .. } = &mut attested {
                message.origin = Some(origin);
            }
            assert_eq!(spool.defer(&attested).is_ok(), accepted);
        }
        if let DaemonToWrapper::DeliverIdempotent { message, .. } = &mut replay {
            message.body = "autre contenu".into();
        }
        assert_eq!(spool.defer(&replay).unwrap_err(), "spool_envelope_changed");
        drop(spool);
        let mut spool = DeliverySpool::open(&path, "instance").unwrap();
        assert_eq!(
            serde_json::to_value(spool.next().unwrap().unwrap()).unwrap(),
            serde_json::to_value(original).unwrap()
        );
        assert!(spool.next().unwrap().is_none());
        drop(spool);
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn spec244_debordement_durable_ordre_doublon_et_identite() {
        let root = std::env::temp_dir().join(format!("spool244-{}", uuid::Uuid::new_v4()));
        let path = root.join("queue.sqlite");
        let spool = DeliverySpool::open(&path, "instance").unwrap();
        for i in 0..200 {
            spool.defer(&frame(&format!("d-{i}"))).unwrap();
        }
        spool.defer(&frame("d-0")).unwrap();
        let mut changed = frame("d-0");
        if let DaemonToWrapper::DeliverIdempotent {
            delivery_generation,
            ..
        } = &mut changed
        {
            *delivery_generation = 2;
        }
        assert!(spool.defer(&changed).is_err());
        drop(spool);
        assert!(DeliverySpool::open(&path, "other-instance").is_err());
        let mut spool = DeliverySpool::open(&path, "instance").unwrap();
        for i in 0..200 {
            assert!(
                matches!(spool.next().unwrap(),Some(DaemonToWrapper::DeliverIdempotent{delivery_id,..}) if delivery_id==format!("d-{i}"))
            );
        }
        assert!(!spool.has_pending());
        drop(spool);
        std::fs::remove_dir_all(root).unwrap();
    }
}
