//! Mémoire157 volatile par profil, avec faits de compte liés à leur instance.
use bridget_transport::protocol::{RateLimitFact, RateLimitSource};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// Sans retour attesté, réévaluation possible après cinq minutes. Ce délai
// évite les relances immédiates et ne devient jamais une date de rétablissement.
const CLAUDE_UNKNOWN_REFUSAL_RETRY_SECS: i64 = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Seen {
    fact: RateLimitFact,
    source: RateLimitSource,
    observed_at: i64,
}

#[derive(Debug, Default)]
pub(crate) struct ProviderLimits {
    by_agent_type: BTreeMap<String, BTreeMap<String, Seen>>,
    account_refusals244: BTreeMap<String, BTreeMap<String, Seen>>,
    // Alias conservés aussi si le déplacement SQLite échoue : une réponse
    // positive ultérieure doit solder le fait sous ses deux clés.
    account_aliases245: BTreeMap<String, String>,
    // Au plus 4096 instances ; aucune capacité payante ne traverse cette clé.
    by_instance: BTreeMap<(String, String), ProviderLimits>,
    routing_bindings: BTreeMap<String, RoutingQuotaBinding>,
    codex_credits: BTreeMap<String, (Option<bridget_transport::protocol::CodexCredits>, i64)>,
    /// Modèles rejetés au démarrage (`model_not_accepted`) par `(machine_id, agent_type, model)` -> `expires_at`.
    rejected_models: BTreeMap<(String, String, String), i64>,
}

/// Un premier refus peut être passager (liste réduite un instant par le fournisseur,
/// inc-20261222-6f7d8336) : écart court. S'il se répète ensuite, écart long.
const MODEL_FIRST_REFUSAL_TTL_SECS: i64 = 15 * 60;
const MODEL_NOT_ACCEPTED_TTL_SECS: i64 = 6 * 3600;
/// Durée pendant laquelle un écart échu reste connu, pour reconnaître une répétition.
const MODEL_REFUSAL_MEMORY_SECS: i64 = 6 * 3600;
const MAX_REJECTED_MODELS: usize = 256;

#[derive(Debug, Clone)]
struct RoutingQuotaBinding {
    agent_type: String,
    instance: String,
    definition_digest: String,
    connection_scope: String,
    coordinator_epoch: i64,
}

#[derive(Debug, Serialize)]
pub(crate) struct Quota {
    pub windows: Vec<serde_json::Value>,
    pub exhausted: bool,
    pub launch_blocked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits: Option<bridget_transport::protocol::CodexCredits>,
    pub limit_reached: bool,
    pub resets_at: Option<i64>,
    pub observed_at: i64,
}

impl ProviderLimits {
    /// Cache de disponibilité uniquement : aucun droit ni crédit. Les refus
    /// survivent au redémarrage ; un horaire inconnu reste inconnu.
    pub(crate) fn restore_routing244(db: &rusqlite::Connection, now: i64) -> Self {
        let mut limits = Self::default();
        let result = (|| -> rusqlite::Result<()> {
            db.execute_batch("CREATE TABLE IF NOT EXISTS provider_refusals244 (scope TEXT NOT NULL, window TEXT NOT NULL, fact TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(scope,window))")?;
            db.execute(
                "DELETE FROM provider_refusals244 WHERE expires_at <= ?1",
                [now],
            )?;
            let mut stmt =
                db.prepare("SELECT scope, fact FROM provider_refusals244 WHERE expires_at > ?1")?;
            let rows = stmt.query_map([now], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            for row in rows {
                let (scope, body) = row?;
                if scope.len() != 64 || body.len() > 4096 {
                    continue;
                }
                if let Ok(seen) = serde_json::from_str::<Seen>(&body)
                    && Self::shared_claude_window244(&seen.fact.window)
                    && seen.source == RateLimitSource::ClaudeStreamJson
                    && seen.fact.status == "rejected"
                    && seen.observed_at > 0
                    && seen.observed_at <= now
                    && Self::refusal_until244(&seen) > now
                {
                    limits
                        .account_refusals244
                        .entry(scope)
                        .or_default()
                        .insert(seen.fact.window.clone(), seen);
                }
            }
            // Lot 2 : restauration non invasive des tables additives si elles existent deja
            // (creation paresseuse a la premiere ecriture pour preserver l'invariant spec245).
            let has_table = |name: &str| -> rusqlite::Result<bool> {
                db.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
                    [name],
                    |r| r.get::<_, i64>(0),
                )
                .map(|c| c > 0)
            };
            if has_table("provider_rejected_models")? {
                db.execute(
                    "DELETE FROM provider_rejected_models WHERE expires_at <= ?1",
                    [now.saturating_sub(MODEL_REFUSAL_MEMORY_SECS)],
                )?;
                let mut stmt_rm = db.prepare(
                    "SELECT machine_id, agent_type, model, expires_at FROM provider_rejected_models WHERE expires_at > ?1 ORDER BY expires_at DESC LIMIT ?2",
                )?;
                let rm_rows = stmt_rm.query_map(
                    rusqlite::params![
                        now.saturating_sub(MODEL_REFUSAL_MEMORY_SECS),
                        MAX_REJECTED_MODELS as i64
                    ],
                    |r| {
                        Ok((
                            r.get::<_, String>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(3)?,
                        ))
                    },
                )?;
                for row in rm_rows {
                    let (m, a, mo, exp) = row?;
                    if !m.is_empty() && !a.is_empty() && !mo.is_empty() {
                        limits.rejected_models.insert((m, a, mo), exp);
                    }
                }
            }
            if has_table("provider_agent_refusals")? {
                db.execute(
                    "DELETE FROM provider_agent_refusals WHERE expires_at <= ?1",
                    [now],
                )?;
                let mut stmt_ar = db.prepare(
                    "SELECT agent_type, fact FROM provider_agent_refusals WHERE expires_at > ?1",
                )?;
                let ar_rows = stmt_ar.query_map([now], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                })?;
                for row in ar_rows {
                    let (agent_type, body) = row?;
                    if agent_type.is_empty() || body.len() > 4096 {
                        continue;
                    }
                    if let Ok(seen) = serde_json::from_str::<Seen>(&body)
                        && seen.observed_at > 0
                        && seen.observed_at <= now
                        && Self::refusal_until244(&seen) > now
                    {
                        limits
                            .by_agent_type
                            .entry(agent_type)
                            .or_default()
                            .insert(seen.fact.window.clone(), seen);
                    }
                }
            }
            Ok(())
        })();
        if result.is_err() {
            log::warn!("cache des refus fournisseur indisponible ; disponibilité inconnue");
        }
        limits
    }

    /// Changement de clé de cache uniquement : mêmes faits et mêmes dates.
    /// Le déplacement atomique empêche de ressusciter un ancien refus après
    /// une réponse positive reçue ensuite sous la clé canonique.
    pub(crate) fn migrate_account_scope245(
        &mut self,
        db: &rusqlite::Connection,
        old: &str,
        new: &str,
    ) -> rusqlite::Result<()> {
        if old == new {
            return Ok(());
        }
        let Some(previous) = self.account_refusals244.get(old).cloned() else {
            return Ok(());
        };
        self.account_aliases245.insert(old.into(), new.into());
        let mut merged = self
            .account_refusals244
            .get(new)
            .cloned()
            .unwrap_or_default();
        for (window, seen) in previous {
            if merged
                .get(&window)
                .is_none_or(|current| current.observed_at < seen.observed_at)
            {
                merged.insert(window, seen);
            }
        }
        // La mémoire garde le fait même si le cache disque est indisponible.
        self.account_refusals244.insert(new.into(), merged.clone());
        let tx = db.unchecked_transaction()?;
        for (window, seen) in merged {
            let body = serde_json::to_string(&seen).expect("fait de quota sérialisable");
            tx.execute("INSERT INTO provider_refusals244(scope,window,fact,expires_at) VALUES(?1,?2,?3,?4) ON CONFLICT(scope,window) DO UPDATE SET fact=excluded.fact,expires_at=excluded.expires_at",
                rusqlite::params![new,window,body,Self::refusal_until244(&seen)])?;
        }
        tx.execute("DELETE FROM provider_refusals244 WHERE scope=?1", [old])?;
        tx.commit()?;
        self.account_refusals244.remove(old);
        Ok(())
    }

    fn shared_claude_window244(window: &str) -> bool {
        // Les fenêtres spécifiques à Opus/Sonnet restent propres à la connexion.
        matches!(window, "unknown" | "five_hour" | "seven_day")
    }
    fn refusal_until244(seen: &Seen) -> i64 {
        seen.fact.resets_at.unwrap_or_else(|| {
            seen.observed_at
                .saturating_add(CLAUDE_UNKNOWN_REFUSAL_RETRY_SECS)
        })
    }
    pub(crate) fn record_account244(
        &mut self,
        db: &rusqlite::Connection,
        scope: &str,
        fact: &RateLimitFact,
        source: RateLimitSource,
        now: i64,
    ) {
        if source != RateLimitSource::ClaudeStreamJson
            || !Self::shared_claude_window244(&fact.window)
        {
            return;
        }
        let windows = self.account_refusals244.entry(scope.into()).or_default();
        if fact.status == "rejected" && fact.resets_at.is_none_or(|at| at > now) {
            let seen = Seen {
                fact: fact.clone(),
                source,
                observed_at: now,
            };
            if let Ok(body) = serde_json::to_string(&seen)
                && db.execute("INSERT INTO provider_refusals244(scope,window,fact,expires_at) VALUES(?1,?2,?3,?4) ON CONFLICT(scope,window) DO UPDATE SET fact=excluded.fact, expires_at=excluded.expires_at",
                    rusqlite::params![scope, fact.window, body, Self::refusal_until244(&seen)]).is_err() {
                    log::warn!("refus fournisseur conservé en mémoire ; cache durable indisponible");
                }
            windows.insert(fact.window.clone(), seen);
        } else if fact.status == "allowed" || fact.status == "available" {
            let aliases: Vec<_> = self
                .account_aliases245
                .iter()
                .filter(|(_, canonical)| canonical.as_str() == scope)
                .map(|(old, _)| old.clone())
                .collect();
            let cleared = (|| -> rusqlite::Result<()> {
                let tx = db.unchecked_transaction()?;
                for key in std::iter::once(scope).chain(aliases.iter().map(String::as_str)) {
                    tx.execute(
                        "DELETE FROM provider_refusals244 WHERE scope=?1 AND window=?2",
                        rusqlite::params![key, fact.window],
                    )?;
                }
                tx.commit()
            })();
            if cleared.is_ok() {
                windows.remove(&fact.window);
                for alias in aliases {
                    if let Some(old) = self.account_refusals244.get_mut(&alias) {
                        old.remove(&fact.window);
                    }
                }
            } else {
                log::warn!(
                    "réponse fournisseur positive observée ; effacement durable du refus indisponible"
                );
            }
        }
        if let Some(windows) = self.account_refusals244.get_mut(scope) {
            windows.retain(|_, seen| Self::refusal_until244(seen) > now);
        }
        let _ = db.execute(
            "DELETE FROM provider_refusals244 WHERE expires_at<=?1",
            [now],
        );
    }

    pub(crate) fn account_quota244(
        &self,
        quota: Option<Quota>,
        scope: Option<&str>,
        now: i64,
    ) -> Option<Quota> {
        let seen = scope
            .and_then(|scope| self.account_refusals244.get(scope))
            .into_iter()
            .flat_map(|windows| windows.values())
            .filter(|seen| seen.observed_at <= now && Self::refusal_until244(seen) > now)
            .max_by_key(|seen| seen.observed_at);
        let Some(seen) = seen else {
            return quota;
        };
        let mut quota = quota.unwrap_or(Quota {
            windows: Vec::new(),
            exhausted: false,
            launch_blocked: false,
            credits: None,
            limit_reached: false,
            resets_at: None,
            observed_at: seen.observed_at,
        });
        quota.launch_blocked = true;
        quota.limit_reached = true;
        quota.observed_at = quota.observed_at.max(seen.observed_at);
        quota.resets_at = quota.resets_at.max(seen.fact.resets_at);
        // Date d'observation propre au refus : une lecture plus récente de la même fenêtre
        // (sonde d'usage) l'emporte à la fusion au lieu d'hériter de la date du quota vivant
        // (inc. 13/12/2026 : refus 7j du 08/12 bloquait Opus avec 67 % disponibles).
        quota.windows.push(serde_json::json!({"window":seen.fact.window,"resets_at":seen.fact.resets_at,
            "exhausted":true,"scope":"same_claude_account","retry_after":Self::refusal_until244(seen),
            "observed_at":seen.observed_at}));
        Some(quota)
    }

    /// O(log p+B), p types du registre, B chaînes copiées ; au plus9 fenêtres
    /// parcourues : purge avant upsert, puis éviction du minimum (instant, clé).
    pub(crate) fn record(
        &mut self,
        agent_type: &str,
        fact: RateLimitFact,
        source: RateLimitSource,
        observed_at: i64,
    ) {
        if source == RateLimitSource::CodexAppServer {
            self.codex_credits
                .insert(agent_type.to_owned(), (fact.credits.clone(), observed_at));
            if fact.window == "account/credits" {
                return;
            }
        }
        let windows = self.by_agent_type.entry(agent_type.to_owned()).or_default();
        windows.retain(|_, seen| seen.fact.resets_at.is_none_or(|at| at > observed_at));
        if fact.resets_at.is_some_and(|at| at <= observed_at) {
            windows.remove(&fact.window);
            return;
        }
        windows.insert(
            fact.window.clone(),
            Seen {
                fact,
                source,
                observed_at,
            },
        );
        if windows.len() > 8 {
            let oldest = windows
                .iter()
                .min_by(|(left_key, left), (right_key, right)| {
                    left.observed_at
                        .cmp(&right.observed_at)
                        .then_with(|| left_key.cmp(right_key))
                })
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                windows.remove(&oldest);
            }
        }
    }

    /// O(log I + F), I<=4096, F<=8 ; éviction O(I) seulement à saturation.
    pub(crate) fn record_scoped(
        &mut self,
        agent_type: &str,
        instance: &str,
        fact: RateLimitFact,
        source: RateLimitSource,
        observed_at: i64,
    ) {
        self.record(agent_type, fact.clone(), source, observed_at);
        let key = (agent_type.to_owned(), instance.to_owned());
        if !self.by_instance.contains_key(&key) && self.by_instance.len() >= 4096 {
            let oldest = self
                .by_instance
                .iter()
                .min_by_key(|(_, limits)| {
                    limits
                        .by_agent_type
                        .values()
                        .flat_map(|w| w.values())
                        .map(|seen| seen.observed_at)
                        .chain(limits.codex_credits.values().map(|(_, at)| *at))
                        .max()
                        .unwrap_or(0)
                })
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                self.by_instance.remove(&key);
            }
        }
        self.by_instance
            .entry(key)
            .or_default()
            .record(agent_type, fact, source, observed_at);
    }

    /// Lie une observation existante à une seule connexion attestée.
    /// O(log C), C<=128 ; aucune fusion par type ni entre comptes.
    pub(crate) fn bind_routing_instance(
        &mut self,
        connection_id: &str,
        agent_type: &str,
        instance: &str,
        definition_digest: &str,
        coordinator_epoch: i64,
        connection_scope: &str,
    ) {
        if self.routing_bindings.len() >= 128 && !self.routing_bindings.contains_key(connection_id)
        {
            return;
        }
        self.routing_bindings.insert(
            connection_id.to_owned(),
            RoutingQuotaBinding {
                agent_type: agent_type.to_owned(),
                instance: instance.to_owned(),
                definition_digest: definition_digest.to_owned(),
                connection_scope: connection_scope.to_owned(),
                coordinator_epoch,
            },
        );
    }

    fn window_applies_to_model(window: &str, model: Option<&str>) -> bool {
        let w = window.to_ascii_lowercase();
        let is_fable_win =
            w == "seven_day_fable" || w == "seven_day_overage_included" || w.contains("fable");
        if is_fable_win {
            return model.is_some_and(|m| m.to_ascii_lowercase().contains("fable"));
        }
        if w == "seven_day_opus" {
            return model.is_some_and(|m| m.to_ascii_lowercase().contains("opus"));
        }
        if w == "seven_day_sonnet" {
            return model.is_some_and(|m| m.to_ascii_lowercase().contains("sonnet"));
        }
        true
    }

    /// O(log C + log I + F), F<=8. Un refus reste jusqu'au retour attesté
    /// ou à une réponse acceptée ; sans retour, réévaluation après cinq minutes.
    /// Les faits positifs gardent définition, présence et TTL ; aucune date inventée.
    #[allow(clippy::too_many_arguments, dead_code)]
    pub(crate) fn routing_quota(
        &self,
        connection_id: &str,
        definition_digest: &str,
        coordinator_epoch: i64,
        connection_scope: &str,
        live_instances: &std::collections::HashSet<String>,
        now: i64,
        max_age_secs: u64,
    ) -> Option<Quota> {
        self.routing_quota_for_model(
            connection_id,
            definition_digest,
            coordinator_epoch,
            connection_scope,
            live_instances,
            None,
            now,
            max_age_secs,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn routing_quota_for_model(
        &self,
        connection_id: &str,
        definition_digest: &str,
        coordinator_epoch: i64,
        connection_scope: &str,
        live_instances: &std::collections::HashSet<String>,
        model: Option<&str>,
        now: i64,
        max_age_secs: u64,
    ) -> Option<Quota> {
        let binding = self.routing_bindings.get(connection_id)?;
        if binding.coordinator_epoch != coordinator_epoch
            || connection_scope.is_empty()
            || binding.connection_scope != connection_scope
            || !(1..=300).contains(&max_age_secs)
        {
            return None;
        }
        let instance_live = live_instances.contains(&binding.instance);
        let same_definition = binding.definition_digest == definition_digest;
        let scoped = self
            .by_instance
            .get(&(binding.agent_type.clone(), binding.instance.clone()))?;
        let fresh = |at: i64| at > 0 && at <= now && now.saturating_sub(at) <= max_age_secs as i64;
        let scoped_credits_usable = scoped
            .codex_credits
            .get(&binding.agent_type)
            .and_then(|(credits, _)| credits.as_ref())
            .is_some_and(|credits| credits.usable());
        let mut filtered = ProviderLimits::default();
        for seen in scoped
            .by_agent_type
            .get(&binding.agent_type)
            .into_iter()
            .flat_map(|v| v.values())
        {
            if !Self::window_applies_to_model(&seen.fact.window, model) {
                continue;
            }
            let claude_rejection = seen.source == RateLimitSource::ClaudeStreamJson
                && seen.fact.status == "rejected"
                && seen.fact.resets_at.map_or_else(
                    || now.saturating_sub(seen.observed_at) <= CLAUDE_UNKNOWN_REFUSAL_RETRY_SECS,
                    |at| at > now,
                );
            let codex_exhausted_rejection = seen.source == RateLimitSource::CodexAppServer
                && !scoped_credits_usable
                && seen.fact.resets_at.is_some_and(|at| at > now)
                && (seen.fact.used_percent.is_some_and(|p| p >= 100)
                    || matches!(seen.fact.status.as_str(), "rejected" | "rate_limit_reached"));
            let rejection = claude_rejection || codex_exhausted_rejection;
            if seen.observed_at > 0
                && seen.observed_at <= now
                && (rejection || (same_definition && instance_live && fresh(seen.observed_at)))
            {
                filtered.record(
                    &binding.agent_type,
                    seen.fact.clone(),
                    seen.source,
                    seen.observed_at,
                );
            }
        }
        filtered.codex_credits.remove(&binding.agent_type);
        if let Some(credits) = scoped
            .codex_credits
            .get(&binding.agent_type)
            .filter(|(_, at)| same_definition && instance_live && fresh(*at))
        {
            filtered
                .codex_credits
                .insert(binding.agent_type.clone(), credits.clone());
        }
        let claude_rejected = filtered
            .by_agent_type
            .get(&binding.agent_type)
            .into_iter()
            .flat_map(|windows| windows.values())
            .any(|seen| {
                seen.source == RateLimitSource::ClaudeStreamJson
                    && seen.fact.status == "rejected"
                    && seen.fact.resets_at.is_none_or(|at| at > now)
            });
        let codex_rejected = !scoped_credits_usable
            && filtered
                .by_agent_type
                .get(&binding.agent_type)
                .into_iter()
                .flat_map(|windows| windows.values())
                .any(|seen| {
                    seen.source == RateLimitSource::CodexAppServer
                        && seen.fact.resets_at.is_some_and(|at| at > now)
                        && (seen.fact.used_percent.is_some_and(|p| p >= 100)
                            || matches!(
                                seen.fact.status.as_str(),
                                "rejected" | "rate_limit_reached"
                            ))
                });
        if !instance_live && !claude_rejected && !codex_rejected {
            return None;
        }
        let mut quota =
            filtered.quota_with_credits_for_model(&binding.agent_type, model, now, true)?;
        quota.limit_reached |= claude_rejected || codex_rejected;
        quota.launch_blocked |= claude_rejected || codex_rejected;
        Some(quota)
    }

    pub(crate) fn scoped_quota(&self, agent_type: &str, instance: &str, now: i64) -> Option<Quota> {
        self.by_instance
            .get(&(agent_type.to_owned(), instance.to_owned()))?
            .quota_with_credits(agent_type, now, true)
    }

    pub(crate) fn scoped_exhausted_since(
        &self,
        agent_type: &str,
        instance: &str,
        since: i64,
        now: i64,
        past_since: Option<i64>,
    ) -> Option<(i64, i64)> {
        self.by_instance
            .get(&(agent_type.to_owned(), instance.to_owned()))?
            .attested_exhausted_since(agent_type, since, now, past_since)
    }

    /// O(K log p + F), K octets de clé, p types, F au plus8 fenêtres ; espace O(1).
    /// Lecture160 : chaque fenêtre est filtrée avant les deux maxima indépendants.
    /// `past_since` est le début du hold résolu ; aucun fait ni état n'est créé.
    pub(crate) fn attested_exhausted_since(
        &self,
        agent_type: &str,
        since: i64,
        now: i64,
        past_since: Option<i64>,
    ) -> Option<(i64, i64)> {
        let windows = self.by_agent_type.get(agent_type)?;
        let mut resets_at: Option<i64> = None;
        let mut observed_at: Option<i64> = None;
        for seen in windows.values() {
            if seen.observed_at <= since
                || past_since.is_some_and(|at| seen.observed_at > at.saturating_add(5))
            {
                continue;
            }
            let Some(reset) = seen.fact.resets_at else {
                continue;
            };
            if reset <= now && past_since.is_none_or(|at| seen.observed_at < at) {
                continue;
            }
            // La fenêtre reste épuisée ; seuls les crédits attestés dans cette
            // même instance retirent le blocage effectif du hold160.
            let exhausted = (seen.source == RateLimitSource::ClaudeStreamJson
                && seen.fact.status == "rejected")
                || seen.fact.used_percent.is_some_and(|percent| percent >= 100);
            if !exhausted
                || (seen.source == RateLimitSource::CodexAppServer
                    && self
                        .codex_credits
                        .get(agent_type)
                        .and_then(|(credits, _)| credits.as_ref())
                        .is_some_and(|credits| credits.usable()))
            {
                continue;
            }
            resets_at = resets_at.max(Some(reset));
            observed_at = observed_at.max(Some(seen.observed_at));
        }
        resets_at.zip(observed_at)
    }

    /// O(log p+B), au plus8 fenêtres et B octets de projection ; lecture seule.
    /// Le statut Codex est global ; seul un retour futur atteste une fenêtre épuisée.
    pub(crate) fn quota(&self, agent_type: &str, now: i64) -> Option<Quota> {
        self.quota_with_credits_for_model(agent_type, None, now, false)
    }

    pub(crate) fn quota_for_model(
        &self,
        agent_type: &str,
        model: Option<&str>,
        now: i64,
    ) -> Option<Quota> {
        self.quota_with_credits_for_model(agent_type, model, now, false)
    }

    fn quota_with_credits(&self, agent_type: &str, now: i64, scoped: bool) -> Option<Quota> {
        self.quota_with_credits_for_model(agent_type, None, now, scoped)
    }

    fn quota_with_credits_for_model(
        &self,
        agent_type: &str,
        model: Option<&str>,
        now: i64,
        scoped: bool,
    ) -> Option<Quota> {
        let known = self.by_agent_type.get(agent_type);
        let current_credits = self.codex_credits.get(agent_type).filter(|_| scoped);
        let mut windows = Vec::new();
        let mut exhausted = false;
        let mut launch_blocked = current_credits
            .and_then(|(credits, _)| credits.as_ref())
            .is_some_and(|credits| credits.spend_control_reached);
        let mut limit_reached = false;
        let mut resets_at = None;
        let mut observed_at = current_credits.map(|(_, at)| *at);
        for seen in known.into_iter().flat_map(|windows| windows.values()) {
            let fact = &seen.fact;
            if !Self::window_applies_to_model(&fact.window, model) {
                continue;
            }
            if fact.resets_at.is_some_and(|at| at <= now) {
                continue;
            }
            let window_exhausted = fact.resets_at.is_some_and(|at| at > now)
                && ((seen.source == RateLimitSource::ClaudeStreamJson
                    && fact.status == "rejected")
                    || fact.used_percent.is_some_and(|percent| percent >= 100));
            exhausted |= window_exhausted;
            let credits = self
                .codex_credits
                .get(agent_type)
                .and_then(|(credits, _)| credits.as_ref())
                .filter(|_| scoped && seen.source == RateLimitSource::CodexAppServer);
            launch_blocked |= credits.is_some_and(|credit| credit.spend_control_reached)
                || (window_exhausted && !credits.is_some_and(|credit| credit.usable()));
            limit_reached |= window_exhausted
                || (seen.source == RateLimitSource::CodexAppServer && fact.status != "available");
            if window_exhausted {
                resets_at = resets_at.max(fact.resets_at);
            }
            observed_at = observed_at.max(Some(seen.observed_at));
            windows.push(serde_json::json!({
                "window": fact.window,
                "used_percent": fact.used_percent,
                "resets_at": fact.resets_at,
                "exhausted": window_exhausted,
            }));
        }
        Some(Quota {
            windows,
            exhausted,
            launch_blocked,
            credits: current_credits.and_then(|(credits, _)| credits.clone()),
            limit_reached,
            resets_at,
            observed_at: observed_at?,
        })
    }

    /// Persiste dans `bridget.db` un blocage ou un retablissement de quota multi-moteurs
    /// (`Codex`, `Antigravity`, `Cursor`, `GLM`, `Claude`) afin de survivre au redemarrage.
    pub(crate) fn persist_agent_rate_limit(
        &self,
        db: &rusqlite::Connection,
        agent_type: &str,
        fact: &RateLimitFact,
        source: RateLimitSource,
        now: i64,
    ) {
        let a = agent_type.trim();
        let w = fact.window.trim();
        if a.is_empty() || w.is_empty() || w == "account/credits" {
            return;
        }
        let is_blocked = matches!(fact.status.as_str(), "rejected" | "rate_limit_reached")
            || fact.used_percent.is_some_and(|p| p >= 100);
        if is_blocked && fact.resets_at.is_none_or(|at| at > now) {
            if db
                .execute_batch(
                    "CREATE TABLE IF NOT EXISTS provider_agent_refusals (
                        agent_type TEXT NOT NULL,
                        window TEXT NOT NULL,
                        fact TEXT NOT NULL,
                        expires_at INTEGER NOT NULL,
                        PRIMARY KEY(agent_type, window)
                    );",
                )
                .is_err()
            {
                return;
            }
            let seen = Seen {
                fact: fact.clone(),
                source,
                observed_at: now,
            };
            if let Ok(body) = serde_json::to_string(&seen) {
                let expires_at = Self::refusal_until244(&seen);
                if db
                    .execute(
                        "INSERT INTO provider_agent_refusals(agent_type,window,fact,expires_at) VALUES(?1,?2,?3,?4) ON CONFLICT(agent_type,window) DO UPDATE SET fact=excluded.fact, expires_at=excluded.expires_at",
                        rusqlite::params![a, w, body, expires_at],
                    )
                    .is_err()
                {
                    log::warn!("blocage quota conserve en memoire ; cache durable indisponible");
                }
            }
            let _ = db.execute(
                "DELETE FROM provider_agent_refusals WHERE expires_at <= ?1",
                [now],
            );
        } else if matches!(fact.status.as_str(), "allowed" | "available" | "idle")
            && fact.used_percent.is_none_or(|p| p < 100)
        {
            let _ = db.execute(
                "DELETE FROM provider_agent_refusals WHERE agent_type=?1 AND window=?2",
                rusqlite::params![a, w],
            );
            let _ = db.execute(
                "DELETE FROM provider_agent_refusals WHERE expires_at <= ?1",
                [now],
            );
        }
    }

    /// Mémorise en mémoire et persiste dans `bridget.db` un modèle refusé (`model_not_accepted`).
    pub(crate) fn record_model_not_accepted_persisted(
        &mut self,
        db: &rusqlite::Connection,
        machine_id: &str,
        agent_type: &str,
        model: &str,
        now: i64,
    ) {
        self.record_model_not_accepted(machine_id, agent_type, model, now);
        let m = machine_id.trim();
        let a = agent_type.trim();
        let mo = model.trim();
        if m.is_empty() || a.is_empty() || mo.is_empty() {
            return;
        }
        if db
            .execute_batch(
                "CREATE TABLE IF NOT EXISTS provider_rejected_models (
                    machine_id TEXT NOT NULL,
                    agent_type TEXT NOT NULL,
                    model TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    PRIMARY KEY(machine_id, agent_type, model)
                );",
            )
            .is_err()
        {
            return;
        }
        let Some(&expires_at) =
            self.rejected_models
                .get(&(m.to_string(), a.to_string(), mo.to_string()))
        else {
            return;
        };
        let _ = db.execute(
            "INSERT INTO provider_rejected_models(machine_id,agent_type,model,expires_at) VALUES(?1,?2,?3,?4) ON CONFLICT(machine_id,agent_type,model) DO UPDATE SET expires_at=excluded.expires_at",
            rusqlite::params![m, a, mo, expires_at],
        );
        let _ = db.execute(
            "DELETE FROM provider_rejected_models WHERE expires_at <= ?1",
            [now.saturating_sub(MODEL_REFUSAL_MEMORY_SECS)],
        );
    }

    /// Mémorise en mémoire qu'une connexion (`machine_id`, `agent_type`) a refusé un modèle
    /// au démarrage (`model_not_accepted`) pour éviter de le re-sélectionner automatiquement.
    pub(crate) fn record_model_not_accepted(
        &mut self,
        machine_id: &str,
        agent_type: &str,
        model: &str,
        now: i64,
    ) {
        let m = machine_id.trim();
        let a = agent_type.trim();
        let mo = model.trim();
        if m.is_empty() || a.is_empty() || mo.is_empty() {
            return;
        }
        self.rejected_models
            .retain(|_, exp| exp.saturating_add(MODEL_REFUSAL_MEMORY_SECS) > now);
        let key = (m.to_string(), a.to_string(), mo.to_string());
        let ttl = match self.rejected_models.get(&key) {
            // Même échec signalé deux fois, ou écart encore actif : rien à prolonger.
            Some(exp) if *exp > now => return,
            Some(_) => MODEL_NOT_ACCEPTED_TTL_SECS,
            None => MODEL_FIRST_REFUSAL_TTL_SECS,
        };
        if self.rejected_models.len() >= MAX_REJECTED_MODELS
            && let Some(oldest_key) = self
                .rejected_models
                .iter()
                .min_by_key(|(_, exp)| **exp)
                .map(|(k, _)| k.clone())
        {
            self.rejected_models.remove(&oldest_key);
        }
        self.rejected_models.insert(key, now.saturating_add(ttl));
    }

    pub(crate) fn active_model_refusals(
        &self,
        now: i64,
    ) -> impl Iterator<Item = (&str, &str, &str)> {
        self.rejected_models
            .iter()
            .filter(move |(_, expires)| **expires > now)
            .map(|((machine, profile, model), _)| {
                (machine.as_str(), profile.as_str(), model.as_str())
            })
    }

    pub(crate) fn is_model_rejected(
        &self,
        machine_id: &str,
        agent_type: &str,
        model: &str,
        now: i64,
    ) -> bool {
        self.rejected_models
            .get(&(
                machine_id.trim().to_string(),
                agent_type.trim().to_string(),
                model.trim().to_string(),
            ))
            .is_some_and(|exp| *exp > now)
    }
}

#[cfg(test)]
#[path = "provider_limits_tests.rs"]
mod tests;
