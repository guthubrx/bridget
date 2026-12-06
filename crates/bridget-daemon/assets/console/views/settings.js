function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function formatTs(ts) {
  if (!ts) return "Jamais";
  try {
    return new Date(ts * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
  } catch {
    return String(ts);
  }
}

export function renderSettingsView(ctx) {
  const {
    data,
    updatesData,
    maintenanceData,
    themePref,
    resolvedTheme,
    lang,
    onSetTheme,
    onSetLang,
    onSaveAutomanaged,
    onSyncFleet,
    onSaveMaintenance,
    onRunMaintenance,
    onRoutingPreview,
    onUpdatesGlobal,
    onUpdatesHostMode,
    onUpdatesCheck,
    onUpdatesInstall,
    kairnTestResult,
    onSaveKairn,
    onTestKairn,
    onUnlinkKairn,
  } = ctx;
  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");

  document.getElementById("viewTitle").textContent = "Paramètres Bridget";
  const pref = themePref || "system";
  const curLang = lang === "en" ? "en" : "fr";
  const resLbl = pref === "system" ? (resolvedTheme === "dark" ? "Système · Sombre actif" : "Système · Clair actif") : "";
  const appearanceHtml = `<section class="settings-card">
    <div class="machine-head">
      <div class="machine-title"><h2>${curLang === "en" ? "Appearance & Language" : "Apparence & langue de la console"}</h2><span class="machine-meta" id="themeResolved">${esc(resLbl)}</span></div>
      <div class="badges">
        <div class="theme-group" role="radiogroup" aria-label="Langue" style="grid-template-columns:repeat(2,1fr);min-width:140px">
          <button class="theme-opt" type="button" role="radio" data-lang-value="fr" aria-checked="${curLang === "fr"}">Français</button>
          <button class="theme-opt" type="button" role="radio" data-lang-value="en" aria-checked="${curLang === "en"}">English</button>
        </div>
        <div class="theme-group" role="radiogroup" aria-label="Apparence" style="min-width:250px">
          <button class="theme-opt" type="button" role="radio" data-theme-value="system" aria-checked="${pref === "system"}"><span>◐</span><span>${curLang === "en" ? "System" : "Système"}</span></button>
          <button class="theme-opt" type="button" role="radio" data-theme-value="light" aria-checked="${pref === "light"}"><span>☀</span><span>${curLang === "en" ? "Light" : "Clair"}</span></button>
          <button class="theme-opt" type="button" role="radio" data-theme-value="dark" aria-checked="${pref === "dark"}"><span>☾</span><span>${curLang === "en" ? "Dark" : "Sombre"}</span></button>
        </div>
      </div>
    </div>
  </section>`;
  const bindTheme = () => {
    for (const b of root.querySelectorAll("[data-theme-value]")) {
      b.onclick = () => onSetTheme && onSetTheme(b.getAttribute("data-theme-value"));
    }
    for (const b of root.querySelectorAll("[data-lang-value]")) {
      b.onclick = () => onSetLang && onSetLang(b.getAttribute("data-lang-value"));
    }
  };
  if (!data) {
    document.getElementById("viewSummary").textContent = "Chargement des réglages Bridget…";
    root.innerHTML = `${appearanceHtml}<div class="empty-box">Lecture de la configuration locale et du registre…</div>`;
    bindTheme();
    return;
  }

  document.getElementById("viewSummary").textContent =
    `Bridget v${data.bridget_version || "?"} (${data.bridget_build_id || "local"}) · hôte ${data.local_machine || "local"}`;

  const auto = data.automanaged || {};
  const cfg = auto.config || { cli_updates: true, model_sync: true, interval_secs: 21600 };
  const st = auto.state || {};
  const routing = data.routing || {};
  const rp = routing.routing_policy;
  const writable = Boolean(routing.writable);

  const freqOpts = [
    [1800, "Toutes les 30 minutes"],
    [3600, "Toutes les heures"],
    [21600, "Toutes les 6 heures (recommandé)"],
    [43200, "Toutes les 12 heures"],
    [86400, "Une fois par jour"],
  ];
  if (!freqOpts.some(([v]) => v === cfg.interval_secs)) {
    freqOpts.push([cfg.interval_secs, `${Math.round(cfg.interval_secs / 60)} minutes (actuel)`]);
  }

  const autoHtml = `<section class="settings-card">
    <div class="machine-head">
      <div class="machine-title">
        <h2>Automatismes de la flotte</h2>
        <span class="machine-meta">Dernière synchro : ${esc(formatTs(st.last_run_at))}</span>
      </div>
      <div class="badges">
        <button class="btn" type="button" id="syncFleetBtn">Synchroniser maintenant</button>
      </div>
    </div>
    <div class="settings-list">
      <label class="setting-row">
        <div>
          <div class="row-label">Mises à jour automatiques des clients CLI</div>
          <div class="row-sub">Met à jour Claude, Codex, Antigravity et Cursor via leurs commandes officielles sans couper les tâches.</div>
        </div>
        <input type="checkbox" id="optCliUpdates" ${cfg.cli_updates ? "checked" : ""} />
      </label>
      <label class="setting-row">
        <div>
          <div class="row-label">Synchronisation automatique des modèles</div>
          <div class="row-sub">Ajoute automatiquement les nouveaux modèles publiés dans les registres (strictement additif).</div>
        </div>
        <input type="checkbox" id="optModelSync" ${cfg.model_sync ? "checked" : ""} />
      </label>
      <div class="setting-row">
        <div>
          <div class="row-label">Fréquence de vérification</div>
          <div class="row-sub">Appliquée localement dans <code>automanaged.json</code> (droits 0600) et propagée aux machines joignables.</div>
        </div>
        <select id="optInterval" class="compact-select">
          ${freqOpts.map(([v, lbl]) => `<option value="${v}"${v === cfg.interval_secs ? " selected" : ""}>${esc(lbl)}</option>`).join("")}
        </select>
      </div>
    </div>
    <div class="settings-foot">
      <button class="btn primary" type="button" id="saveAutoBtn">Enregistrer et propager</button>
    </div>
  </section>`;

  let routingHtml = "";
  if (rp && typeof rp === "object") {
    const mPolicies = rp.machine_policies || {};
    const mRows = Object.entries(mPolicies).map(([mid, pol]) => {
      const enabled = pol.enabled !== false;
      const cap = Number(pol.compilation_capacity || 1);
      return `<div class="row">
        <div>
          <div class="row-label">${esc(mid)}</div>
          <div class="row-sub">${enabled ? "Machine active au routage" : "Machine en pause"}</div>
        </div>
        <div class="row-detail">Capacité de compilation : <strong>${cap}</strong></div>
        <div class="row-detail">${writable ? `<select class="compact-select" data-cap-m="${esc(mid)}">${[1, 2, 3, 4, 6, 8].map((n) => `<option value="${n}"${n === cap ? " selected" : ""}>${n} tâche(s)</option>`).join("")}</select>` : ""}</div>
        <div><span class="status-pill ${enabled ? "ok" : "muted"}"><span>${enabled ? "● Active" : "○ Pause"}</span></span></div>
        <div class="row-actions">
          ${writable ? `<button class="btn${enabled ? "" : " primary"}" type="button" data-toggle-m="${esc(mid)}" data-next="${enabled ? "false" : "true"}">${enabled ? "Mettre en pause" : "Activer"}</button>` : `<span class="row-sub">Lecture seule</span>`}
        </div>
      </div>`;
    }).join("");

    const cRows = (rp.connections || []).map((c) => {
      const enabled = c.enabled !== false;
      return `<div class="row">
        <div>
          <div class="row-label">${esc(c.display_name || c.connection_id)}</div>
          <div class="row-sub mono">${esc(c.connection_id)}</div>
        </div>
        <div class="row-detail">${esc(c.machine_id)} · ${esc(c.engine)}</div>
        <div class="row-detail mono">${esc(c.agent_type)}</div>
        <div><span class="status-pill ${enabled ? "ok" : "muted"}"><span>${enabled ? "● Activée" : "○ Désactivée"}</span></span></div>
        <div class="row-actions">
          ${writable ? `<button class="btn subtle" type="button" data-toggle-c="${esc(c.connection_id)}" data-next="${enabled ? "false" : "true"}">${enabled ? "Désactiver" : "Activer"}</button>` : `<span class="row-sub">Lecture seule</span>`}
        </div>
      </div>`;
    }).join("");

    const globalEnabled = rp.enabled !== false;
    routingHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title">
          <h2>Politique de routage (${esc(routing.owner_badge || "Registre")})</h2>
          <span class="machine-meta">Révision ${esc(rp.revision || 1)} · <code>${esc(routing.registry_path || "")}</code></span>
        </div>
        <div class="badges">
          <span class="badge${writable ? " guarded" : ""}">${writable ? "Modifiable avec aperçu" : "Lecture seule"}</span>
          ${writable ? `<button class="btn" type="button" id="toggleGlobalRouting">${globalEnabled ? "Mettre le routage en pause" : "Réactiver le routage"}</button>` : ""}
        </div>
      </div>
      <div class="table-card">${mRows}</div>
      <details class="tech-log" style="margin-top:12px">
        <summary>Connexions déclarées (${(rp.connections || []).length})</summary>
        <div class="table-card" style="margin:8px 0 0;border-left:0;padding-left:0">${cRows}</div>
      </details>
    </section>`;
  } else {
    routingHtml = `<div class="empty-box">Politique de routage non disponible sur ce registre local.</div>`;
  }

  const macHelpHtml = `<section class="settings-card">
    <div class="machine-head">
      <div class="machine-title">
        <h2>Machines macOS utilisées à distance</h2>
      </div>
    </div>
    <p style="margin:0;color:var(--muted);font-size:13px;line-height:1.5">
      Sur un Mac contrôlé en SSH (comme un MacBook fermé), macOS verrouille automatiquement le trousseau en veille, ce qui bloque les connexions <strong>Claude Code</strong> et <strong>Cursor CLI</strong> (Codex, Antigravity et Gemini ne sont pas concernés).
      L'onglet <strong>Machines &amp; CLI</strong> détecte automatiquement cet état et vous propose soit de désactiver le verrouillage auto en un clic, soit la commande SSH unique de déverrouillage.
    </p>
  </section>`;

  let fleetUpdatesHtml = "";
  if (updatesData && updatesData.hosts && typeof updatesData.hosts === "object") {
    const globalAuto = updatesData.automatic !== false;
    const hostEntries = Object.entries(updatesData.hosts).sort(([a], [b]) => a.localeCompare(b));
    let availVersion = null;
    for (const [, h] of hostEntries) {
      if (h && h.available) { availVersion = h.available; break; }
    }
    const uRows = hostEntries.map(([mid, h]) => {
      const stage = (h && h.stage) || "not_reported";
      const installed = (h && h.installed) || "—";
      const avail = (h && h.available) || null;
      const modeVal = h && h.update_mode_explicit
        ? (h.update_mode || "auto")
        : "default";
      const effectiveLabel = (h && h.update_mode === "manual") ? "Manuel" : "Automatique";
      const pillCls = stage === "up_to_date" || stage === "active"
        ? "ok"
        : (stage === "available" || stage === "waiting_idle" || stage === "downloading" || stage === "ready" ? "warn" : (stage === "error" || stage === "rolled_back" ? "err" : "muted"));
      const stageLabels = {
        up_to_date: "● À jour",
        active: "● Activée",
        available: "▲ Disponible",
        downloading: "◌ Téléchargement",
        ready: "◌ Prête",
        installing: "◌ Activation",
        waiting_idle: "◌ En attente de repos",
        disabled: "○ Manuel",
        rolled_back: "✕ Repli effectué",
        error: "✕ Erreur",
        stale: "◌ Rapport ancien",
        not_reported: "○ Non observée",
      };
      const stTxt = stageLabels[stage] || stage;
      const verDetail = avail ? `v${installed} → v${avail}` : `v${installed}`;
      return `<div class="row">
        <div>
          <div class="row-label">${esc(mid)}</div>
          <div class="row-sub">Effectif : ${esc(effectiveLabel)} · ${esc(formatTs(h && h.observed_at))}</div>
        </div>
        <div class="row-detail mono">${esc(verDetail)}</div>
        <div class="row-detail">${esc(h && h.report_freshness === "fresh" ? "Rapport récent" : (h && h.report_freshness === "stale" ? "Rapport ancien" : "Non observé"))}</div>
        <div><span class="status-pill ${pillCls}"><span>${esc(stTxt)}</span></span></div>
        <div class="row-actions">
          <select class="compact-select" data-upd-host="${esc(mid)}" aria-label="Mode de mise à jour pour ${esc(mid)}">
            <option value="auto"${modeVal === "auto" ? " selected" : ""}>Automatique</option>
            <option value="manual"${modeVal === "manual" ? " selected" : ""}>Manuel</option>
            <option value="default"${modeVal === "default" ? " selected" : ""}>Défaut (${globalAuto ? "auto" : "manuel"})</option>
          </select>
        </div>
      </div>`;
    }).join("");

    fleetUpdatesHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title">
          <h2>Mises à jour Bridget de la flotte</h2>
          <span class="machine-meta">Source : GitHub Releases · vérification gén. ${esc(updatesData.check_generation || 0)}</span>
        </div>
        <div class="badges">
          ${availVersion ? `<button class="btn primary" type="button" id="updatesInstallBtn" data-ver="${esc(availVersion)}">Installer v${esc(availVersion)}</button>` : ""}
          <button class="btn" type="button" id="updatesCheckBtn">Vérifier maintenant</button>
        </div>
      </div>
      <div class="settings-list">
        <label class="setting-row">
          <div>
            <div class="row-label">Mode par défaut de la flotte : automatique</div>
            <div class="row-sub">Les serveurs sans réglage propre téléchargent, vérifient (SHA-256 + compatibilité) et redémarrent leurs services Bridget (avec repli automatique en cas d'échec).</div>
          </div>
          <input type="checkbox" id="optFleetAutoDefault" ${globalAuto ? "checked" : ""} />
        </label>
      </div>
      <div class="table-card">${uRows}</div>
    </section>`;
  } else {
    fleetUpdatesHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Mises à jour Bridget de la flotte</h2></div>
        <div class="badges"><button class="btn" type="button" id="updatesCheckBtn">Actualiser</button></div>
      </div>
      <div class="row-sub">Statut de mise à jour fédéré non disponible pour l'instant (vérifiez la connexion au daemon Bridget).</div>
    </section>`;
  }

  const fmtBytes = (b) => {
    const n = Number(b || 0);
    if (n >= 1073741824) return `${(n / 1073741824).toFixed(1)} Go`;
    if (n >= 1048576) return `${(n / 1048576).toFixed(0)} Mo`;
    return `${Math.round(n / 1024)} Ko`;
  };
  let maintHtml = "";
  if (maintenanceData && maintenanceData.config) {
    const mc = maintenanceData.config;
    const ms = maintenanceData.state || {};
    const fp = maintenanceData.footprint || {};
    const pct = Number(fp.disk_used_pct || 0);
    const pillCls = pct >= 90 ? "err" : (pct >= 80 ? "warn" : "ok");
    maintHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title">
          <h2>Auto-maintenance disque &amp; base de données</h2>
          <span class="machine-meta">Dernière purge base : ${esc(formatTs(ms.last_run_at))}${ms.last_rows_deleted ? ` (${esc(ms.last_rows_deleted)} lignes)` : ""}</span>
        </div>
        <div class="badges">
          <span class="status-pill ${pillCls}"><span>${esc(fmtBytes(fp.disk_free_bytes))} libres (${pct} %)</span></span>
          <button class="btn" type="button" id="runDiskMaintBtn">Purger &amp; compacter</button>
        </div>
      </div>
      <div class="row-sub" style="margin:0 0 10px">
        Projets : <strong>${esc(fmtBytes(fp.projects_bytes))}</strong> · Base <code>bridget.db</code> : <strong>${esc(fmtBytes(fp.bridget_db_bytes))}</strong> · Sauvegardes (${esc(fp.db_backups_count || 0)}) : <strong>${esc(fmtBytes(fp.db_backups_bytes))}</strong> · Store worker : <strong>${esc(fmtBytes(fp.worker_store_bytes))}</strong> · Archives : <strong>${esc(fmtBytes(fp.maintenance_bytes))}</strong>
      </div>
      <div class="settings-list">
        <label class="setting-row"><div><div class="row-label">Auto-maintenance disque activée (0 jeton IA)</div><div class="row-sub">Purge auto des vues de lecture, worktrees propres, sauvetage <code>refs/bridget-salvage</code> des worktrees non commités, purge <code>bridget.db</code> + <code>VACUUM</code>.</div></div><input type="checkbox" id="optDiskEnabled" ${mc.enabled ? "checked" : ""} /></label>
        <div class="setting-row"><div><div class="row-label">Vues lecture / worktrees propres / sauvetage sales (heures)</div><div class="row-sub">Délais avant retrait disque : vues lecture, worktrees propres, puis sauvetage Git sans perte des worktrees sales.</div></div><div style="display:flex;gap:6px"><input id="optCvHrs" type="number" min="1" max="720" value="${esc(mc.commit_view_retention_hours)}" style="width:62px" title="Vues commit_view (h)" /><input id="optWtHrs" type="number" min="1" max="720" value="${esc(mc.clean_worktree_retention_hours)}" style="width:62px" title="Worktrees propres (h)" /><input id="optDirtyHrs" type="number" min="1" max="720" value="${esc(mc.dirty_worktree_salvage_hours)}" style="width:62px" title="Sauvetage worktrees sales (h)" /></div></div>
        <div class="setting-row"><div><div class="row-label">Rétention sauvetages Git (j) / base <code>bridget.db</code> (j) / sauvegardes max</div><div class="row-sub">Expiration des références <code>refs/bridget-salvage/*</code>, rétention des lignes expirées SQLite et nombre de sauvegardes compressées.</div></div><div style="display:flex;gap:6px"><input id="optSalvDays" type="number" min="1" max="365" value="${esc(mc.salvage_ref_retention_days)}" style="width:62px" title="Références salvage (j)" /><input id="optDbDays" type="number" min="3" max="365" value="${esc(mc.db_retention_days)}" style="width:62px" title="Rétention bridget.db (j)" /><input id="optKeepBak" type="number" min="1" max="10" value="${esc(mc.keep_db_backups)}" style="width:54px" title="Sauvegardes max" /></div></div>
      </div>
      <div class="settings-foot"><button class="btn primary" type="button" id="saveDiskMaintBtn">Enregistrer l'auto-maintenance</button></div>
    </section>`;
  }

  let kairnHtml = "";
  const kb = data.kairn_bridge || { configured: false, presence_state: "disabled", taxonomy_status: "disabled" };
  {
    const isCfg = Boolean(kb.configured);
    const pState = kb.presence_state || "disabled";
    const pillCls = !isCfg ? "muted" : (pState === "circuit_open" ? "warn" : "ok");
    const pillTxt = !isCfg ? "○ Non relié" : (pState === "circuit_open" ? "▲ Pause coupe-circuit" : "● Relié");
    const srcLabels = {
      saved_config: "Enregistré sur le serveur Bridget (0600)",
      env: "Configuré par variable d'environnement",
      client_json: "Configuré via client.json",
      unlinked: "Délié depuis la console",
      none: "Facultatif · activable sans SSH",
    };
    const srcLabel = srcLabels[kb.config_source] || (isCfg ? "Pont actif" : "Facultatif · activable sans SSH");
    const taxoMap = {
      ready: `Prête (${Number(kb.taxonomy_families_count || 0)} familles)`,
      stale: `Cache conservé (${Number(kb.taxonomy_families_count || 0)} familles)`,
      unavailable: "En attente de premier chargement",
      disabled: "Désactivée",
    };
    const taxoLabel = taxoMap[kb.taxonomy_status] || String(kb.taxonomy_status || "Désactivée");
    const sent = Number(kb.presence_sent_count || 0);
    const errs = Number(kb.presence_error_count || 0);
    const lastSentTxt = kb.presence_last_sent_at ? formatTs(kb.presence_last_sent_at) : "Aucun envoi pour l'instant";
    const lastErrHtml = kb.presence_last_error
      ? `<div class="kairn-err-text">Dernière erreur (${esc(formatTs(kb.presence_last_error_at))}) : ${esc(kb.presence_last_error)}</div>`
      : "";
    const safeUrl = (kb.base_url && /^https?:\/\//i.test(kb.base_url)) ? kb.base_url : "";
    const statusRowsHtml = isCfg
      ? `<div class="settings-list">
          <div class="setting-row">
            <div><div class="row-label">Serveur Kairn</div><div class="row-sub">Jeton API enregistré sur le serveur (jamais réaffiché en clair).</div></div>
            <div class="row-detail mono">${safeUrl ? `<a class="kairn-link-url" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(safeUrl)}</a>` : esc(kb.base_url || "")}</div>
          </div>
          <div class="setting-row">
            <div><div class="row-label">Présence et mini-graphe sortants</div><div class="row-sub">Dernier envoi réussi : ${esc(lastSentTxt)}</div>${lastErrHtml}</div>
            <div class="row-detail mono">${sent > 0 ? `${sent} envoyé(s)` : "Prêt"}${errs > 0 ? ` · ${errs} erreur(s)` : ""}</div>
          </div>
          <div class="setting-row">
            <div><div class="row-label">Taxonomie canonique</div><div class="row-sub">Dernière synchro : ${esc(formatTs(kb.taxonomy_fetched_at))}</div></div>
            <div class="row-detail">${esc(taxoLabel)}</div>
          </div>
        </div>`
      : "";
    const testBannerHtml = kairnTestResult && kairnTestResult.message
      ? `<div class="kairn-test-banner ${kairnTestResult.ok ? "ok" : "err"}" role="status">${kairnTestResult.ok ? "✓ " : "✕ "}${esc(kairnTestResult.message)}</div>`
      : "";
    const defaultUrl = kb.base_url || "https://roadmap.cartae.app";
    const tokenPlaceholder = isCfg ? "Laisser vide pour conserver le jeton enregistré" : "rdm_...";
    kairnHtml = `<section class="settings-card" id="kairnLinkCard">
      <div class="machine-head">
        <div class="machine-title">
          <h2>Relier à Kairn</h2>
          <span class="machine-meta">${esc(srcLabel)}</span>
        </div>
        <div class="badges"><span class="status-pill ${pillCls}"><span>${esc(pillTxt)}</span></span></div>
      </div>
      <p class="kairn-help">
        Affiche l'activité et le mini-graphe Bridget en direct sur vos fiches Kairn. Créez un jeton d'API (<code>rdm_...</code>) dans Kairn (Paramètres -&gt; Bridget) puis enregistrez-le ici : le pont se recharge à chaud sans SSH.
      </p>
      ${statusRowsHtml}
      <div class="kairn-link-form">
        <div class="kairn-field">
          <label for="kairnUrlInput">Adresse Kairn</label>
          <input id="kairnUrlInput" class="kairn-input mono" type="url" value="${esc(defaultUrl)}" placeholder="https://roadmap.cartae.app" autocomplete="off" />
        </div>
        <div class="kairn-field">
          <label for="kairnTokenInput">Jeton API Kairn</label>
          <input id="kairnTokenInput" class="kairn-input mono" type="password" value="" placeholder="${esc(tokenPlaceholder)}" autocomplete="new-password" />
        </div>
      </div>
      ${testBannerHtml}
      <div class="settings-foot kairn-foot">
        ${isCfg ? `<button class="btn danger" type="button" id="kairnUnlinkBtn">Délier</button>` : `<span></span>`}
        <div class="kairn-foot-right">
          <button class="btn" type="button" id="kairnTestBtn">Tester la connexion</button>
          <button class="btn" type="button" id="kairnSaveBtn">${isCfg ? "Mettre à jour la liaison" : "Relier à Kairn"}</button>
        </div>
      </div>
    </section>`;
  }

  root.innerHTML = appearanceHtml + fleetUpdatesHtml + autoHtml + kairnHtml + maintHtml + routingHtml + macHelpHtml;
  bindTheme();

  const saveDiskBtn = document.getElementById("saveDiskMaintBtn");
  if (saveDiskBtn && onSaveMaintenance) {
    saveDiskBtn.onclick = () => onSaveMaintenance({
      ...(maintenanceData && maintenanceData.config ? maintenanceData.config : {}),
      enabled: document.getElementById("optDiskEnabled").checked,
      commit_view_retention_hours: Number(document.getElementById("optCvHrs").value) || 2,
      clean_worktree_retention_hours: Number(document.getElementById("optWtHrs").value) || 4,
      dirty_worktree_salvage_hours: Number(document.getElementById("optDirtyHrs").value) || 48,
      salvage_ref_retention_days: Number(document.getElementById("optSalvDays").value) || 30,
      db_retention_days: Number(document.getElementById("optDbDays").value) || 30,
      keep_db_backups: Number(document.getElementById("optKeepBak").value) || 3,
    });
  }
  const runDiskBtn = document.getElementById("runDiskMaintBtn");
  if (runDiskBtn && onRunMaintenance) runDiskBtn.onclick = () => onRunMaintenance();

  const fleetDefaultCb = document.getElementById("optFleetAutoDefault");
  if (fleetDefaultCb) {
    fleetDefaultCb.onchange = () => onUpdatesGlobal(fleetDefaultCb.checked);
  }
  const updCheckBtn = document.getElementById("updatesCheckBtn");
  if (updCheckBtn) updCheckBtn.onclick = () => onUpdatesCheck();
  const updInstBtn = document.getElementById("updatesInstallBtn");
  if (updInstBtn) updInstBtn.onclick = () => onUpdatesInstall(updInstBtn.getAttribute("data-ver"));
  for (const sel of root.querySelectorAll("[data-upd-host]")) {
    sel.onchange = () => onUpdatesHostMode(sel.getAttribute("data-upd-host"), sel.value);
  }

  document.getElementById("saveAutoBtn").onclick = () => {
    onSaveAutomanaged({
      cli_updates: document.getElementById("optCliUpdates").checked,
      model_sync: document.getElementById("optModelSync").checked,
      interval_secs: Number(document.getElementById("optInterval").value),
      propagate_remotes: true,
    });
  };
  document.getElementById("syncFleetBtn").onclick = () => onSyncFleet();

  const kairnSaveBtn = document.getElementById("kairnSaveBtn");
  if (kairnSaveBtn && onSaveKairn) {
    kairnSaveBtn.onclick = () => {
      const base_url = (document.getElementById("kairnUrlInput").value || "").trim();
      const rawTok = (document.getElementById("kairnTokenInput").value || "").trim();
      onSaveKairn({ base_url, token: rawTok || null });
    };
  }
  const kairnTestBtn = document.getElementById("kairnTestBtn");
  if (kairnTestBtn && onTestKairn) {
    kairnTestBtn.onclick = () => {
      const base_url = (document.getElementById("kairnUrlInput").value || "").trim();
      const rawTok = (document.getElementById("kairnTokenInput").value || "").trim();
      onTestKairn({ base_url: base_url || null, token: rawTok || null });
    };
  }
  const kairnUnlinkBtn = document.getElementById("kairnUnlinkBtn");
  if (kairnUnlinkBtn && onUnlinkKairn) {
    kairnUnlinkBtn.onclick = () => onUnlinkKairn();
  }

  const globalBtn = document.getElementById("toggleGlobalRouting");
  if (globalBtn && rp) {
    globalBtn.onclick = () => onRoutingPreview({ kind: "set_global_enabled", enabled: !(rp.enabled !== false) });
  }
  for (const b of root.querySelectorAll("[data-toggle-m]")) {
    b.onclick = () => onRoutingPreview({
      kind: "set_machine_enabled",
      machine_id: b.getAttribute("data-toggle-m"),
      enabled: b.getAttribute("data-next") === "true",
    });
  }
  for (const sel of root.querySelectorAll("[data-cap-m]")) {
    sel.onchange = () => onRoutingPreview({
      kind: "set_machine_capacity",
      machine_id: sel.getAttribute("data-cap-m"),
      capacity: Number(sel.value),
    });
  }
  for (const b of root.querySelectorAll("[data-toggle-c]")) {
    b.onclick = () => onRoutingPreview({
      kind: "set_connection_enabled",
      connection_id: b.getAttribute("data-toggle-c"),
      enabled: b.getAttribute("data-next") === "true",
    });
  }
}
