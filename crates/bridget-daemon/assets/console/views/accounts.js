import {
  humaniserTexteVisible,
  pastilleEtatHtml,
  shortHumanId,
} from "../grammaire.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const ENGINE_LABELS = { antigravity: "Antigravity", claude: "Claude", codex: "Codex", cursor: "Cursor", gemini: "Gemini", glm: "GLM" };

function fmtGb(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "-";
  return n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} Go` : `${(n / 1048576).toFixed(0)} Mo`;
}

export function computeActionItems(statusData, machinesData, snoozes, lang) {
  const en = lang === "en";
  const now = Math.floor(Date.now() / 1000);
  const snoozeMap = snoozes || {};
  const items = [];
  const conns = (statusData && statusData.connections) || [];
  const seenKeychainMachines = new Set();

  for (const c of conns) {
    const provider = ENGINE_LABELS[c.engine] || c.engine;
    const key = `conn:${c.machine_id}:${c.connection_id}:${c.auth_state}`;
    if (c.auth_state === "keychain_locked") {
      const mk = `keychain:${c.machine_id}`;
      if (seenKeychainMachines.has(mk)) continue;
      seenKeychainMachines.add(mk);
      items.push({
        key: mk,
        severity: "warn",
        machineId: c.machine_id,
        title: en ? `Unlock macOS keychain on ${c.machine_id}` : `Déverrouiller le trousseau macOS sur ${c.machine_id}`,
        body: en
          ? `macOS locks the keychain of ${c.machine_id} for each remote connection. Claude Code and Cursor CLI cannot read their token until Bridget can unlock it.`
          : `macOS verrouille le trousseau de ${c.machine_id} à chaque connexion à distance. Claude Code et Cursor CLI ne peuvent pas lire leur session tant que Bridget ne peut pas l'ouvrir.`,
        primaryLabel: en ? "Unlock in Terminal" : "Déverrouiller dans Terminal",
        actionKind: "keychain",
        conn: c,
        tech: `machine=${c.machine_id} · state=keychain_locked · ${c.detail || ""}`,
      });
    } else if (c.auth_state === "unauthenticated") {
      items.push({
        key,
        severity: "warn",
        machineId: c.machine_id,
        title: en ? `Sign in ${provider} on ${c.machine_id}` : `Reconnecter ${provider} sur ${c.machine_id}`,
        body: en
          ? `The ${provider} session (${c.account_label || c.connection_id}) on ${c.machine_id} is expired or signed out. Bridget cannot send ${provider} tasks to this machine until you sign in again.`
          : `La session ${provider} (${c.account_label || c.connection_id}) sur ${c.machine_id} est expirée ou déconnectée. Bridget ne peut pas y déléguer de tâches ${provider} avant reconnexion.`,
        primaryLabel: en ? "Sign in now" : "Reconnecter maintenant",
        actionKind: "login",
        conn: c,
        tech: `machine=${c.machine_id} · conn=${c.connection_id} · ${c.detail || c.cli_hint || ""}`,
      });
    } else if (c.auth_state === "unknown" && (c.engine === "claude" || c.engine === "codex")) {
      items.push({
        key,
        severity: "warn",
        machineId: c.machine_id,
        title: en ? `Check ${provider} on ${c.machine_id}` : `Vérifier ${provider} sur ${c.machine_id}`,
        body: en
          ? `Bridget did not understand the sign-in status of ${provider} (${c.account_label || c.connection_id}) on ${c.machine_id}. The account may still work.`
          : `Bridget n'a pas compris l'état de connexion de ${provider} (${c.account_label || c.connection_id}) sur ${c.machine_id}. Le compte fonctionne peut-être encore.`,
        primaryLabel: en ? "Sign in again" : "Se reconnecter",
        actionKind: "login",
        conn: c,
        tech: `machine=${c.machine_id} · conn=${c.connection_id} · state=unknown · ${c.detail || ""}`,
      });
    } else if (c.auth_state === "binary_missing") {
      items.push({
        key,
        severity: "err",
        machineId: c.machine_id,
        title: en ? `Install ${provider} CLI on ${c.machine_id}` : `Installer le programme ${provider} sur ${c.machine_id}`,
        body: en
          ? `The ${provider} command-line tool is missing on ${c.machine_id}. Install it directly from the Fleet & Servers view.`
          : `L'outil en ligne de commande ${provider} est absent sur ${c.machine_id}. Vous pouvez l'installer directement depuis Flotte & Serveurs.`,
        primaryLabel: en ? "Open in Fleet" : "Installer dans Flotte",
        actionKind: "open_fleet",
        conn: c,
        tech: `machine=${c.machine_id} · conn=${c.connection_id} · state=binary_missing`,
      });
    } else if (c.auth_state === "machine_unreachable") {
      const uk = `offline:${c.machine_id}`;
      if (items.some((x) => x.key === uk)) continue;
      items.push({
        key: uk,
        severity: "err",
        machineId: c.machine_id,
        title: en ? `${c.machine_id} is unreachable over SSH` : `${c.machine_id} ne répond pas en SSH`,
        body: en
          ? `Bridget could not reach ${c.machine_id}. The computer may be asleep, powered off, or its SSH address changed.`
          : `Bridget n'a pas pu joindre ${c.machine_id}. La machine est peut-être en veille, éteinte, ou son adresse SSH a changé.`,
        primaryLabel: en ? "Check SSH settings" : "Vérifier SSH",
        actionKind: "open_fleet",
        conn: c,
        tech: `machine=${c.machine_id} · state=machine_unreachable`,
      });
    }
  }

  const machines = (machinesData && machinesData.machines) || [];
  for (const m of machines) {
    if (m.reachable && m.disk && m.disk.low_disk) {
      items.push({
        key: `disk:${m.machine_id}`,
        severity: "err",
        machineId: m.machine_id,
        title: en ? `Low disk space on ${m.machine_id} (${m.disk.free_pct} % free)` : `Espace disque faible sur ${m.machine_id} (${m.disk.free_pct} % libres)`,
        body: en
          ? `Only ${fmtGb(m.disk.free_bytes)} remaining out of ${fmtGb(m.disk.total_bytes)}. Run maintenance or clean temporary builds to prevent task failures.`
          : `Il ne reste que ${fmtGb(m.disk.free_bytes)} libres sur ${fmtGb(m.disk.total_bytes)}. Lancez une purge ou nettoyez les caches pour éviter un blocage.`,
        primaryLabel: m.is_master ? (en ? "Purge & compact now" : "Purger & compacter") : (en ? "Inspect in Fleet" : "Inspecter le disque"),
        actionKind: m.is_master ? "maintenance" : "open_fleet_disk",
        machine: m,
        tech: `machine=${m.machine_id} · free_bytes=${m.disk.free_bytes} · total_bytes=${m.disk.total_bytes}`,
      });
    }
  }

  const active = [];
  const snoozed = [];
  for (const it of items) {
    const until = Number(snoozeMap[it.key] || 0);
    if (until > now) snoozed.push({ ...it, snoozedUntil: until });
    else active.push(it);
  }
  return { active, snoozed };
}

export function renderAccountsView(ctx) {
  const { data, machinesData, incidentsData, snoozes, lang, onLogin, onRepairKeychain, onOpenFleet, onRunMaintenance, onSnooze, onRefresh, onToggleIncidentsPause, onIncidentAction } = ctx;
  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");
  const en = lang === "en";

  if (!data) {
    root.innerHTML = `<div class="empty-box">${en ? "Checking fleet health and sessions..." : "Vérification de la flotte et des sessions en cours..."}</div>`;
    return;
  }

  const { active, snoozed } = computeActionItems(data, machinesData, snoozes, lang);
  let hasPrimaryOnScreen = false;
  const takePrimaryCls = () => {
    if (hasPrimaryOnScreen) return "";
    hasPrimaryOnScreen = true;
    return " primary";
  };

  const renderIncidentsPanel = () => {
    const inc = incidentsData;
    if (!inc) return "";
    const paused = Boolean(inc.paused);
    const hosts = Array.isArray(inc.live_session_hosts) ? inc.live_session_hosts : [];
    const list = (Array.isArray(inc.incidents) ? inc.incidents : []).filter((x) => x.status !== "resolved" && x.status !== "dismissed");
    const counts = inc.counts || {};
    const statusLabel = (s) => ({ open: en ? "Open" : "Ouvert", in_progress: en ? "In progress" : "En cours", fixed_on_main: en ? "Fixed on main" : "Corrigé sur main" }[s] || s);
    const incidentStatut = (it) => {
      if (it.status === "in_progress") return "pris_en_charge";
      if (it.status === "fixed_on_main") return "revue";
      return it.severity === "urgent" ? "incident_bloquant" : "attention";
    };
    const hostBadges = hosts.length
      ? hosts.map((h) => pastilleEtatHtml({ statut: "connecte", libelleOverride: `${h.host_id} (${h.kind})` })).join(" ")
      : `<span class="pill">${en ? "Headless fallback only" : "Repli headless natif uniquement"}</span>`;
    const rowsHtml = list.length
      ? list.map((it) => {
          const cleanTitle = humaniserTexteVisible(it.title || it.signature);
          const cleanSummary = humaniserTexteVisible(it.summary || "");
          const ownerLabel = it.owner_agent ? shortHumanId(it.owner_agent) : "";
          const incPill = pastilleEtatHtml({
            statut: incidentStatut(it),
            libelleOverride: statusLabel(it.status),
            faits: {
              motif: cleanTitle || "Incident signalé sur la flotte.",
              actionDeblocage: "Corriger la cause ou clore le signalement après vérification.",
            },
          });
          return `
          <div class="inc-item-row">
            <div class="u-minw-0">
              <div class="u-flex-row-wrap-6">
                ${incPill}
                <strong>${esc(cleanTitle)}</strong>
                <span class="row-sub">(${esc(shortHumanId(it.incident_id))} · ${it.occurrences || 1}x)</span>
              </div>
              <div class="row-sub u-mt-3">${esc(cleanSummary)}${it.owner_agent ? ` · ${en ? "Owner" : "Pris en charge"}: <span title="${esc(it.owner_agent)}">${esc(ownerLabel)}</span>` : ""}${it.fix_commit ? ` · main: ${esc(String(it.fix_commit).slice(0, 8))}` : ""}</div>
            </div>
            <div class="u-flex-row-6-noshrink">
              <button class="btn sm" type="button" data-inc-act="resolve" data-inc-id="${esc(it.incident_id)}">${en ? "Resolve" : "Clore"}</button>
              <button class="btn sm" type="button" data-inc-act="dismiss" data-inc-id="${esc(it.incident_id)}">${en ? "Dismiss" : "Faux positif"}</button>
            </div>
          </div>`;
        }).join("")
      : `<div class="row-sub u-mt-8">${en ? "No active Bridget incident." : "Aucun incident Bridget actif."}</div>`;
    const maintPill = pastilleEtatHtml({
      statut: paused ? "suspendu" : "en_ligne",
      libelleOverride: paused
        ? (en ? "Auto-maintenance paused" : "Auto-maintenance en pause")
        : (en ? "Auto-maintenance active" : "Auto-maintenance active"),
      faits: paused ? { motif: "Coupe-circuit d'auto-maintenance activé manuellement." } : undefined,
    });
    const pausePrimary = paused ? takePrimaryCls() : "";
    return `<article class="verify-card u-mb-14">
      <div class="verify-head">
        <div class="verify-title">
          ${maintPill}
          <span>${en ? "Bridget Incidents & Circuit Breaker" : "Incidents Bridget & Coupe-circuits"}</span>
        </div>
        <button class="btn sm${pausePrimary}" type="button" id="incidentsPauseToggleBtn">${paused ? (en ? "Resume" : "Reprendre") : (en ? "Pause" : "Mettre en pause")}</button>
      </div>
      <div class="row-sub u-flex-wrap-12-my6">
        <span>${en ? "Autostarts (1h)" : "Démarrages auto (1 h)"} : <strong>${Number(inc.autostart_last_hour || 0)} / ${Number(inc.max_autostart_per_hour || 2)}</strong></span>
        <span>${en ? "Open" : "Ouverts"} : <strong>${Number(counts.open || 0)}</strong></span>
        <span>${en ? "In progress" : "En cours"} : <strong>${Number(counts.in_progress || 0)}</strong></span>
        <span>${en ? "Waiting rollout" : "Sur main"} : <strong>${Number(counts.fixed_on_main || 0)}</strong></span>
      </div>
      <div class="row-sub u-mb-6">${en ? "Interactive session hosts" : "Hébergeurs de session actifs"} : ${hostBadges}</div>
      ${rowsHtml}
    </article>`;
  };

  const renderCard = (it, isSnoozed) => {
    const isErr = it.severity === "err";
    const pillTxt = isErr ? (en ? "Action needed" : "À corriger") : (en ? "Attention" : "À contrôler");
    const statePill = pastilleEtatHtml({
      statut: isSnoozed ? "reporte" : (isErr ? "incident_bloquant" : "attention"),
      libelleOverride: pillTxt,
      faits: {
        motif: humaniserTexteVisible(it.title),
        actionDeblocage: humaniserTexteVisible(it.primaryLabel),
      },
    });
    const primaryCls = !isSnoozed ? takePrimaryCls() : "";
    const snoozeBtn = isSnoozed
      ? `<button class="btn sm" type="button" data-unsnooze="${esc(it.key)}">${en ? "Restore" : "Réactiver"}</button>`
      : `<button class="btn sm" type="button" data-snooze="${esc(it.key)}">${en ? "Snooze 24 h" : "Ignorer 24 h"}</button>`;
    return `<article class="verify-card">
      <div class="verify-head">
        <div class="verify-title">
          ${statePill}
          <span>${esc(humaniserTexteVisible(it.title))}</span>
        </div>
        <span class="pill">${esc(it.machineId)}</span>
      </div>
      <p class="verify-body">${esc(humaniserTexteVisible(it.body))}</p>
      <div class="verify-actions">
        <button class="btn${primaryCls} sm" type="button" data-act-key="${esc(it.key)}">${esc(it.primaryLabel)}</button>
        <button class="btn sm" type="button" data-recheck="1">${en ? "Re-check" : "Revérifier"}</button>
        ${snoozeBtn}
      </div>
      <details class="tech-log"><summary>${en ? "Technical details" : "Détails techniques"}</summary><div class="log-pre">${esc(humaniserTexteVisible(it.tech))}</div></details>
    </article>`;
  };

  const mainHtml = active.length
    ? active.map((it) => renderCard(it, false)).join("")
    : `<div class="empty-box">${en ? "Everything looks healthy. No action required across the fleet." : "Tout est en ordre sur la flotte. Aucune vérification requise pour le moment."}</div>`;

  const snoozedHtml = snoozed.length
    ? `<details class="arb-tiers">
        <summary><span>${en ? `Snoozed alerts (${snoozed.length})` : `Alertes mises en sourdine (${snoozed.length})`}</span><span class="row-sub">${en ? "Hidden for 24 h" : "Masquées temporairement"}</span></summary>
        <div class="u-flex-col-10-mt10">${snoozed.map((it) => renderCard(it, true)).join("")}</div>
      </details>`
    : "";

  root.innerHTML = renderIncidentsPanel() + mainHtml + snoozedHtml;

  const pauseBtn = root.querySelector("#incidentsPauseToggleBtn");
  if (pauseBtn && onToggleIncidentsPause && incidentsData) {
    pauseBtn.onclick = () => onToggleIncidentsPause(!incidentsData.paused);
  }
  for (const b of root.querySelectorAll("[data-inc-act]")) {
    b.onclick = () => onIncidentAction && onIncidentAction(b.getAttribute("data-inc-id"), b.getAttribute("data-inc-act"));
  }

  const byKey = new Map([...active, ...snoozed].map((it) => [it.key, it]));
  for (const b of root.querySelectorAll("[data-act-key]")) {
    b.onclick = () => {
      const it = byKey.get(b.getAttribute("data-act-key"));
      if (!it) return;
      if (it.actionKind === "login" && onLogin) onLogin(it.conn, false, false);
      else if (it.actionKind === "keychain" && onRepairKeychain) onRepairKeychain(it.machineId);
      else if (it.actionKind === "maintenance" && onRunMaintenance) onRunMaintenance();
      else if (it.actionKind === "open_fleet_disk" && onOpenFleet) onOpenFleet(it.machineId, "disk");
      else if (onOpenFleet) onOpenFleet(it.machineId, "health");
    };
  }
  for (const b of root.querySelectorAll("[data-recheck]")) b.onclick = () => onRefresh && onRefresh();
  for (const b of root.querySelectorAll("[data-snooze]")) b.onclick = () => onSnooze && onSnooze(b.getAttribute("data-snooze"), 24, false);
  for (const b of root.querySelectorAll("[data-unsnooze]")) b.onclick = () => onSnooze && onSnooze(b.getAttribute("data-unsnooze"), 0, true);
}
