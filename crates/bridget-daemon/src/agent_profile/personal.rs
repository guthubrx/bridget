//! Réservation par le maître. Un enregistrement ne crée ni route ni mandat.
use super::{AgentProfileError as Error, AgentProfileStore, ensure_profile_identities, now_secs};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(crate) fn project_scope(
    project: &bridget_transport::protocol::CommunicationProject,
) -> Option<String> {
    Some(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(project).ok()?)
    ))
}

pub(crate) fn ensure_schema(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS desktop_profile_addresses (
            address TEXT PRIMARY KEY NOT NULL REFERENCES agent_identities(agent_id),
            profile_id TEXT UNIQUE NOT NULL,
            operator_id TEXT NOT NULL REFERENCES agent_identities(agent_id),
            project_id TEXT NOT NULL,
            generation INTEGER NOT NULL CHECK(generation>=0),
            archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
            revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>0),
            updated_at INTEGER NOT NULL,
            CHECK(address<>profile_id AND address<>operator_id AND profile_id<>operator_id)
        );
        CREATE INDEX IF NOT EXISTS desktop_profiles_by_owner
          ON desktop_profile_addresses(operator_id,project_id,archived,profile_id);
        CREATE TABLE IF NOT EXISTS desktop_contacts (
            address TEXT PRIMARY KEY NOT NULL REFERENCES desktop_profile_addresses(address),
            generation INTEGER NOT NULL, revision INTEGER NOT NULL, display_name TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS desktop_addresses_project ON desktop_profile_addresses(project_id,archived);",
    )
}

// Le nom appartient au profil local. Il ne devient ni une route de session
// ni une identité de sécurité. Une ancienne révision ne peut plus apparaître.
pub(crate) fn contacts(
    db: &Connection,
    scope: &str,
) -> rusqlite::Result<Vec<bridget_transport::protocol::ProfileContact>> {
    db.prepare_cached("SELECT c.display_name,a.address FROM desktop_profile_addresses a
        JOIN desktop_contacts c ON c.address=a.address AND c.generation=a.generation AND c.revision=a.revision
        WHERE a.project_id=?1 AND a.archived=0 ORDER BY a.address")?
        .query_map([scope], |r| Ok(bridget_transport::protocol::ProfileContact{display_name:r.get(0)?,address:r.get(1)?}))?.collect()
}

// La réservation demeure même après archivage. Une session s'inscrit toujours
// avec son identité technique propre, jamais avec celle de la boîte.
pub(crate) fn reserved(db: &Connection, address: &str) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM desktop_profile_addresses WHERE address=?1)",
        [address],
        |r| r.get(0),
    )
}

// Une réouverture ne donne aucun droit sur l'ancienne révision.
// Ne pas accepter un envoi qui resterait derrière une tête inaccessible.
pub(crate) fn delivery_blocked(
    db: &Connection,
    address: &str,
    instance: &str,
) -> rusqlite::Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM send_deliveries WHERE recipient_agent=?1
         AND phase IN ('held','dispatching','indeterminate')
         AND (phase='indeterminate' OR recipient_instance_id<>?2))",
        params![address, instance],
        |row| row.get(0),
    )
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PersonalAddress {
    pub address: String,
    pub revision: i64,
    pub archived: bool,
}

#[derive(Clone, Copy)]
pub struct ProfileBinding<'a> {
    pub operator: &'a str,
    pub project: &'a str,
    pub profile: &'a str,
    pub generation: i64,
}

/// Une boîte n'est jamais une instance exécutable. Ses reçus ne traversent
/// ni une passation ni une réouverture après archivage.
#[derive(Clone, Copy)]
pub(crate) struct PersonalInbox<'a> {
    pub binding: ProfileBinding<'a>,
    pub address: &'a str,
    pub revision: i64,
}

impl PersonalInbox<'_> {
    pub(crate) fn instance(self) -> String {
        format!(
            "desktop-inbox:{}:{}:{}",
            self.address, self.binding.generation, self.revision
        )
    }

    pub(crate) fn current(self, db: &Connection) -> rusqlite::Result<bool> {
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM desktop_profile_addresses
            WHERE address=?1 AND revision=?2 AND archived=0 AND operator_id=?3
            AND project_id=?4 AND profile_id=?5 AND generation=?6)",
            params![
                self.address,
                self.revision,
                self.binding.operator,
                self.binding.project,
                self.binding.profile,
                self.binding.generation
            ],
            |row| row.get(0),
        )
    }
}

impl ProfileBinding<'_> {
    fn validate(self) -> Result<(), Error> {
        if self.operator == self.profile
            || self.generation < 0
            || [self.operator, self.profile]
                .iter()
                .any(|id| bridget_core::router::validate_agent_id(id).is_err())
            || self.project.trim() != self.project
            || self.project.is_empty()
            || self.project.len() > 256
            || self
                .project
                .chars()
                .any(bridget_core::is_disallowed_control)
        {
            return Err(Error::Invalid("rattachement du profil invalide"));
        }
        Ok(())
    }

    fn lookup(self, db: &Connection) -> Result<Option<PersonalAddress>, Error> {
        self.validate()?;
        db.query_row(
            "SELECT address,revision,archived FROM desktop_profile_addresses
            WHERE profile_id=?1 AND operator_id=?2 AND project_id=?3 AND generation=?4",
            params![self.profile, self.operator, self.project, self.generation],
            |r| {
                Ok(PersonalAddress {
                    address: r.get(0)?,
                    revision: r.get(1)?,
                    archived: r.get(2)?,
                })
            },
        )
        .optional()
        .map_err(Error::Sqlite)
    }
}

impl AgentProfileStore {
    pub(crate) fn no_wait(&self) -> rusqlite::Result<()> {
        self.conn.busy_timeout(std::time::Duration::ZERO)
    }

    /// Le relais doit d'abord contrôler l'opérateur et le projet de la liaison.
    pub fn reserve_personal_address(
        &mut self,
        binding: ProfileBinding<'_>,
    ) -> Result<PersonalAddress, Error> {
        self.reserve_candidate(binding, Uuid::new_v4())
    }

    fn reserve_candidate(
        &mut self,
        b: ProfileBinding<'_>,
        candidate: Uuid,
    ) -> Result<PersonalAddress, Error> {
        b.validate()?;
        let legacy = self.has_legacy_identity_schema()?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(Error::Sqlite)?;
        if let Some(record) = b.lookup(&tx)? {
            return Ok(record);
        }
        let address = candidate.to_string();
        let allowed: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_identities WHERE agent_id=?1)
             AND NOT EXISTS(SELECT 1 FROM agent_identities WHERE agent_id IN (?2,?3))
             AND NOT EXISTS(SELECT 1 FROM desktop_profile_addresses WHERE profile_id IN (?2,?3))
             AND NOT EXISTS(SELECT 1 FROM desktop_profile_addresses WHERE address=?1)",
                params![b.operator, b.profile, address],
                |r| r.get(0),
            )
            .map_err(Error::Sqlite)?;
        if !allowed || address == b.profile {
            return Err(Error::RevisionConflict);
        }
        let now = now_secs();
        ensure_profile_identities(&tx, [&address], legacy, now)?;
        tx.execute(
            "INSERT INTO desktop_profile_addresses
            (address,profile_id,operator_id,project_id,generation,updated_at)
            VALUES (?1,?2,?3,?4,?5,?6)",
            params![address, b.profile, b.operator, b.project, b.generation, now],
        )
        .map_err(Error::Sqlite)?;
        tx.commit().map_err(Error::Sqlite)?;
        Ok(PersonalAddress {
            address,
            revision: 1,
            archived: false,
        })
    }

    pub(crate) fn publish_contact(
        &mut self,
        b: ProfileBinding<'_>,
        expected: PersonalAddress,
        name: &str,
    ) -> Result<PersonalAddress, Error> {
        if name.trim().is_empty()
            || name.chars().count() > 180
            || name.chars().any(char::is_control)
        {
            return Err(Error::Invalid("nom de profil invalide"));
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(Error::Sqlite)?;
        if expected.archived || b.lookup(&tx)?.as_ref() != Some(&expected) {
            return Err(Error::RevisionConflict);
        }
        tx.execute("INSERT INTO desktop_contacts(address,generation,revision,display_name)
            VALUES (?1,?2,?3,?4) ON CONFLICT(address) DO UPDATE SET
            generation=excluded.generation,revision=excluded.revision,display_name=excluded.display_name",
            params![expected.address,b.generation,expected.revision,name.trim()]).map_err(Error::Sqlite)?;
        tx.commit().map_err(Error::Sqlite)?;
        Ok(expected)
    }

    pub fn personal_address(&self, binding: ProfileBinding<'_>) -> Result<PersonalAddress, Error> {
        binding.lookup(&self.conn)?.ok_or(Error::NotFound)
    }

    pub fn set_personal_archive(
        &mut self,
        b: ProfileBinding<'_>,
        expected: &PersonalAddress,
        archived: bool,
    ) -> Result<PersonalAddress, Error> {
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(Error::Sqlite)?;
        if b.lookup(&tx)?.as_ref() != Some(expected) {
            return Err(Error::RevisionConflict);
        }
        if archived
            && !expected.archived
            && tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM specialist_substitutions WHERE ends_at>?1
             AND json_extract(assignment_json,'$.deputy.desktop_profile.address')=?2)",
                    params![now_secs(), expected.address],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(Error::Sqlite)?
        {
            return Err(Error::Invalid("desktop_role_active"));
        }
        if expected.archived != archived {
            tx.execute("UPDATE desktop_profile_addresses SET archived=?1,revision=revision+1,updated_at=?2 WHERE address=?3",
                params![archived,now_secs(),expected.address]).map_err(Error::Sqlite)?;
        }
        let result = b.lookup(&tx)?.ok_or(Error::NotFound)?;
        tx.commit().map_err(Error::Sqlite)?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn id() -> String {
        Uuid::new_v4().to_string()
    }

    #[test]
    fn desktop362_personal_address_survives_restart_and_archive() {
        let path = std::env::temp_dir().join(format!("bridget-address-{}.db", id()));
        let mut store = AgentProfileStore::open(&path).unwrap();
        let operator = id();
        let profile = id();
        let b = ProfileBinding {
            operator: &operator,
            profile: &profile,
            project: "projet",
            generation: 0,
        };
        store.ensure_agent_ids([&operator]).unwrap();
        let initial = store.reserve_personal_address(b).unwrap();
        assert_ne!(initial.address, operator);
        assert_ne!(initial.address, profile);
        store.publish_contact(b, initial.clone(), "Jack").unwrap();
        assert_eq!(
            contacts(&store.conn, "projet").unwrap()[0].display_name,
            "Jack"
        );
        assert!(contacts(&store.conn, "autre").unwrap().is_empty());
        assert!(
            store
                .publish_contact(
                    ProfileBinding {
                        operator: &id(),
                        ..b
                    },
                    initial.clone(),
                    "Autre"
                )
                .is_err()
        );
        let fork = store
            .reserve_personal_address(ProfileBinding {
                profile: &id(),
                ..b
            })
            .unwrap();
        assert_ne!(initial.address, fork.address);
        drop(store);
        let mut store = AgentProfileStore::open(&path).unwrap();
        assert_eq!(store.reserve_personal_address(b).unwrap(), initial);
        let archived = store.set_personal_archive(b, &initial, true).unwrap();
        assert!(archived.archived);
        assert_eq!(archived.revision, 2);
        assert!(contacts(&store.conn, "projet").unwrap().is_empty());
        assert!(store.publish_contact(b, initial.clone(), "Ancien").is_err());
        drop(store);
        let mut store = AgentProfileStore::open(&path).unwrap();
        assert_eq!(store.reserve_personal_address(b).unwrap(), archived);
        assert!(reserved(&store.conn, &initial.address).unwrap());
        assert!(store.set_personal_archive(b, &initial, false).is_err());
        let restored = store.set_personal_archive(b, &archived, false).unwrap();
        assert_eq!(restored.address, initial.address);
        assert_eq!(restored.revision, 3);
        assert!(!restored.archived);
        assert!(contacts(&store.conn, "projet").unwrap().is_empty());
        store.publish_contact(b, restored, "Jack renommé").unwrap();
        assert_eq!(
            contacts(&store.conn, "projet").unwrap()[0].address,
            initial.address
        );
        drop(store);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn desktop362_personal_address_rejects_rebinding_and_collision() {
        let mut store = AgentProfileStore::open(std::path::Path::new(":memory:")).unwrap();
        let operator = id();
        let other = id();
        let profile = id();
        let b = ProfileBinding {
            operator: &operator,
            profile: &profile,
            project: "projet",
            generation: 0,
        };
        assert!(store.reserve_personal_address(b).is_err());
        store.ensure_agent_ids([&operator, &other]).unwrap();
        for candidate in [&operator, &other, &profile] {
            assert!(
                store
                    .reserve_candidate(b, Uuid::parse_str(candidate).unwrap())
                    .is_err()
            );
        }
        let initial = store.reserve_personal_address(b).unwrap();
        for wrong in [
            ProfileBinding {
                operator: &other,
                ..b
            },
            ProfileBinding {
                project: "autre",
                ..b
            },
            ProfileBinding { generation: 1, ..b },
            ProfileBinding {
                profile: &initial.address,
                ..b
            },
        ] {
            assert!(store.reserve_personal_address(wrong).is_err());
            assert!(store.personal_address(wrong).is_err());
            assert!(store.set_personal_archive(wrong, &initial, true).is_err());
        }
        let fresh = id();
        let fork = ProfileBinding {
            profile: &fresh,
            ..b
        };
        assert!(
            store
                .reserve_candidate(fork, Uuid::parse_str(&initial.address).unwrap())
                .is_err()
        );
        assert!(
            store
                .reserve_personal_address(ProfileBinding {
                    operator: &initial.address,
                    ..fork
                })
                .is_err()
        );
        assert_eq!(store.personal_address(b).unwrap(), initial);
        assert!(store.personal_address(fork).is_err());
    }

    #[test]
    fn desktop362_personal_address_does_not_leave_a_profile_on_failure() {
        let mut store = AgentProfileStore::open(std::path::Path::new(":memory:")).unwrap();
        let operator = id();
        let profile = id();
        let b = ProfileBinding {
            operator: &operator,
            profile: &profile,
            project: "projet",
            generation: 0,
        };
        store.ensure_agent_ids([&operator]).unwrap();
        let candidate = Uuid::new_v4();
        store
            .conn
            .execute_batch(
                "CREATE TRIGGER refusal BEFORE INSERT ON desktop_profile_addresses
            BEGIN SELECT RAISE(ABORT,'arrêt simulé'); END;",
            )
            .unwrap();
        assert!(matches!(
            store.reserve_candidate(b, candidate),
            Err(Error::Sqlite(_))
        ));
        assert!(!reserved(&store.conn, &candidate.to_string()).unwrap());
        store.conn.execute_batch("DROP TRIGGER refusal").unwrap();
        assert_eq!(
            store.reserve_candidate(b, candidate).unwrap().address,
            candidate.to_string()
        );
    }
}
