import { vendorLogoSvg } from "../logos.js";

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function statusMeta(conn) {
  const isDetected = String(conn.connection_id || "").startsWith("detected-");
  if (conn.auth_state === "machine_unreachable") return { cls: "err", icon: "✕", text: "Machine injoignable" };
  if (conn.auth_state === "authenticated" && !conn.enabled && !isDetected) return { cls: "muted", icon: "○", text: "Désactivé" };
  if (conn.auth_state === "authenticated") return { cls: "ok", icon: "●", text: "Connecté" };
  if (conn.auth_state === "keychain_locked") return { cls: "warn", icon: "▲", text: "Trousseau verrouillé" };
  if (conn.auth_state === "unauthenticated") return { cls: "warn", icon: "▲", text: "À connecter" };
  if (conn.auth_state === "binary_missing") return { cls: "err", icon: "✕", text: "Programme absent" };
  return { cls: "muted", icon: "◌", text: "Non vérifié" };
}

function needsAttention(conn) {
  return conn.auth_state === "unauthenticated" || conn.auth_state === "keychain_locked" || conn.auth_state === "binary_missing" || conn.auth_state === "machine_unreachable";
}

// Sélection multiple conservée entre deux rendus (clé : machine::connexion).
const selectedKeys = new Set();

function selKey(conn) {
  return `${conn.machine_id}::${conn.connection_id}`;
}

function isSelectable(conn) {
  return conn.auth_state === "unauthenticated" || conn.auth_state === "authenticated";
}

const ENGINE_LABELS = { antigravity: "Antigravity", claude: "Claude", codex: "Codex", cursor: "Cursor", gemini: "Gemini" };

function engineLabel(conn) {
  if ((conn.account_label || "").toLowerCase().startsWith("glm")) return "GLM";
  return ENGINE_LABELS[conn.engine] || conn.engine;
}

// Vue centrale : quel compte est connecté sur quelles machines, par fournisseur.
function renderIdentitySummary(conns, localMachine) {
  const groups = new Map();
  for (const c of conns) {
    if (c.auth_state === "machine_unreachable" || c.auth_state === "binary_missing") continue;
    const provider = engineLabel(c);
    const email = c.account_email || (c.auth_state === "authenticated" ? "compte non identifié" : "à connecter");
    const key = `${provider}::${email}`;
    if (!groups.has(key)) groups.set(key, { provider, email, logo: (c.account_label || "").toLowerCase().startsWith("glm") ? "glm" : c.engine, machines: [] });
    const g = groups.get(key);
    if (!g.machines.some((m) => m.id === c.machine_id)) {
      g.machines.push({ id: c.machine_id, ok: c.auth_state === "authenticated", detail: c.detail || "" });
    }
  }
  if (!groups.size) return "";
  const rows = [...groups.values()]
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.email.localeCompare(b.email))
    .map((g) => {
      const chips = g.machines
        .sort((a, b) => (a.id === localMachine ? -1 : b.id === localMachine ? 1 : a.id.localeCompare(b.id)))
        .map((m) => `<span class="id-chip ${m.ok ? "ok" : "warn"}" title="${esc(m.detail)}">${esc(m.id)}</span>`)
        .join("");
      const unknown = !g.email.includes("@");
      return `<div class="id-row">
        <div class="row-label v-label-inline">${vendorLogoSvg(g.logo, 16)}<span>${esc(g.provider)}</span></div>
        <div class="id-email${unknown ? " muted" : ""}">${esc(g.email)}</div>
        <div class="id-chips">${chips}</div>
      </div>`;
    })
    .join("");
  return `<section class="id-summary">
    <div class="id-head"><h2>Comptes connectés</h2><span class="machine-meta">un compte par ligne, avec les machines où il est actif</span></div>
    <div class="id-table">${rows}</div>
  </section>`;
}

function renderSelectionBar(conns) {
  const engines = [...new Set(conns.filter(isSelectable).map((c) => c.engine))].sort();
  const chips = engines
    .map((e) => `<button class="btn subtle" type="button" data-sel-engine="${esc(e)}">${esc(ENGINE_LABELS[e] || e)} partout</button>`)
    .join("");
  return `<div class="sel-bar" id="selBar">
    <span class="sel-hint">Connexion groupée : cochez des lignes ou</span>${chips}
    <span class="sel-spacer"></span>
    <span class="sel-count" id="selCount"></span>
    <button class="btn subtle" type="button" id="selClear">Vider</button>
    <button class="btn primary" type="button" id="selRun">Connecter la sélection</button>
  </div>`;
}

function machineDot(rows, reachable) {
  if (!reachable || rows.some((c) => c.auth_state === "machine_unreachable")) return "off";
  if (rows.some((c) => needsAttention(c))) return "warn";
  return rows.length > 0 ? "ok" : "off";
}

// État local léger du panneau de pilotage multi-comptes (Spec 321).
const arbUiState = {}; // engine -> { mode, selectedAccount, machines: Set<string> }

function formatDateTimeFr(epochSecs) {
  if (!epochSecs) return "";
  try {
    return new Date(epochSecs * 1000).toLocaleString("fr-FR", {
      day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
    });
  } catch { return ""; }
}

function formatDateOnlyFr(epochSecs) {
  if (!epochSecs) return "";
  try {
    return new Date(epochSecs * 1000).toLocaleDateString("fr-FR", {
      day: "numeric", month: "short", year: "numeric",
    });
  } catch { return ""; }
}

function formatResetCompact(resetsAt, now) {
  if (!resetsAt || resetsAt <= now) return "";
  const dt = formatDateTimeFr(resetsAt);
  const h = Math.floor((resetsAt - now) / 3600);
  const dur = h >= 48 ? `${Math.floor(h / 24)}j ${h % 24}h` : (h >= 1 ? `${h}h` : `${Math.max(1, Math.floor((resetsAt - now) / 60))}m`);
  return dt ? `reset ${dt} (${dur})` : `reset ${dur}`;
}

function formatPlanChip(acct) {
  const lbl = acct.plan_label || "";
  const price = acct.monthly_price ? `${acct.monthly_price} ${acct.currency || "$"}/mois` : "";
  if (lbl && price) return `${lbl} · ${price}`;
  if (lbl) return lbl;
  if (price) return price;
  return "Forfait ?";
}

function renderArbitragePanel(arbitrageData, conns) {
  if (!arbitrageData) return "";
  const recs = arbitrageData.recommendations || [];
  const policies = arbitrageData.policies || {};
  const allConns = arbitrageData.connections || [];
  const now = arbitrageData.generated_at || Math.floor(Date.now() / 1000);
  const engines = ["antigravity", "claude", "codex", "cursor"].filter((eng) =>
    recs.some((r) => r.engine === eng) || conns.some((c) => c.engine === eng)
  );
  if (!engines.length) return "";

  const cards = engines.map((eng) => {
    const engRecs = recs.filter((r) => r.engine === eng);
    const primaryRec = engRecs[0] || { mode: "auto", ranking: [], reason: "", disconnected_note: null };
    const pol = policies[eng] || { mode: primaryRec.mode || "auto", pinned_account: null };
    const fromReg = [...new Set(allConns.filter((c) => c.engine === eng).map((c) => c.machine_id))];
    const fromStatus = [...new Set(conns.filter((c) => c.engine === eng && c.auth_state !== "machine_unreachable").map((c) => c.machine_id))];
    const availMachines = (fromReg.length ? fromReg : fromStatus).sort();

    if (!arbUiState[eng]) {
      arbUiState[eng] = {
        mode: pol.mode || "auto",
        selectedAccount: pol.pinned_account || (primaryRec.ranking[0] && primaryRec.ranking[0].account_key) || "",
        machines: new Set(availMachines),
      };
    } else {
      for (const m of [...arbUiState[eng].machines]) {
        if (!availMachines.includes(m)) arbUiState[eng].machines.delete(m);
      }
      if (!arbUiState[eng].machines.size) availMachines.forEach((m) => arbUiState[eng].machines.add(m));
    }
    const st = arbUiState[eng];
    const ranking = primaryRec.ranking || [];
    const accountsHtml = ranking.length
      ? ranking.map((a) => {
          const isSel = st.selectedAccount === a.account_key;
          const remTxt = typeof a.remaining_7d_percent === "number" ? `${a.remaining_7d_percent} %` : "—";
          const rstTxt = formatResetCompact(a.next_reset_7d_at, now);
          const remCls = !a.eligible ? "err" : (a.remaining_7d_percent !== null && a.remaining_7d_percent <= 20 ? "warn" : "ok");
          const stateBadge = !a.logged_in
            ? `<span class="arb-state off" title="Compte mémorisé, non connecté sur une session active">Hors session</span>`
            : (a.is_recommended
                ? `<span class="arb-state active" title="Compte actuellement privilégié par le routeur">Actif</span>`
                : `<span class="arb-state" title="Compte connecté et prêt à prendre le relais">En réserve</span>`);
          const planBtn = `<button type="button" class="arb-plan-btn" data-arb-plan="${esc(eng)}" data-arb-key="${esc(a.account_key)}" title="Modifier le nom du forfait et son prix mensuel">${esc(formatPlanChip(a))} ✎</button>`;
          const exps = (a.manual_reset_expirations || []).filter((t) => t > now);
          const expTxt = exps.length
            ? `exp. ${exps.slice(0, 2).map((t) => `${formatDateOnlyFr(t)} (${Math.max(1, Math.round((t - now) / 86400))}j)`).join(", ")}`
            : "";
          const banked = a.manual_resets_available > 0
            ? `<span class="arb-pill ${a.banked_reset_ready ? "warn" : ""}">${a.manual_resets_available} reset${a.manual_resets_available > 1 ? "s" : ""} en banque${expTxt ? ` · ${esc(expTxt)}` : ""}</span>`
            : "";
          const resetBtn = a.logged_in && a.manual_resets_available > 0 && a.reset_url
            ? `<button type="button" class="arb-plan-btn" data-arb-reset="${esc(eng)}" data-arb-key="${esc(a.account_key)}">Activer un reset</button>`
            : "";
          const hostsTxt = a.machines && a.machines.length ? a.machines.join(", ") : (a.logged_in ? "" : "non connecté sur les serveurs");
          const radio = st.mode === "manual"
            ? `<input type="radio" name="arb-acct-${esc(eng)}" value="${esc(a.account_key)}" ${isSel ? "checked" : ""} ${!a.logged_in ? "disabled" : ""} />`
            : `<span class="dot ${!a.logged_in ? "off" : (a.eligible ? "ok" : "err")}"></span>`;
          const cls = `arb-acct${st.mode === "manual" && isSel ? " selected" : ""}${a.is_recommended ? " is-active" : ""}${!a.logged_in ? " is-off" : ""}`;
          return `<div class="${cls}" data-arb-pick="${esc(eng)}" data-arb-key="${esc(a.account_key)}" data-arb-logged="${a.logged_in ? "1" : "0"}">
            <div class="arb-acct-top">
              <div class="arb-acct-main">
                ${radio}
                <span class="arb-acct-name" title="${esc(a.account_label)}">${esc(a.account_label)}</span>
                ${stateBadge}
                ${planBtn}
              </div>
              <div class="arb-acct-meta">
                <span class="arb-pill ${remCls}">${esc(remTxt)}</span>
                ${rstTxt ? `<span>${esc(rstTxt)}</span>` : ""}
              </div>
            </div>
            <div class="arb-acct-sub">
              <span>${esc(hostsTxt)}</span>
              <span style="display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap">${banked}${resetBtn}</span>
            </div>
          </div>`;
        }).join("")
      : `<div class="row-sub">Un seul compte ou aucun quota relevé pour l'instant.</div>`;

    const machineChecks = availMachines.map((m) =>
      `<label><input type="checkbox" data-arb-mach="${esc(eng)}" value="${esc(m)}" ${st.machines.has(m) ? "checked" : ""} />${esc(m)}</label>`
    ).join("");

    const recLines = engRecs.map((r) => {
      const poolLbl = r.pool !== "default" ? `${esc(r.pool_label)} : ` : "";
      const win = r.recommended_label ? `<strong>${esc(r.recommended_label)}</strong>` : "aucun";
      return `<div>${poolLbl}${win} · ${esc(r.reason)}</div>`;
    }).join("");

    const disNote = engRecs.map((r) => r.disconnected_note).find(Boolean);
    const canPrepare = eng === "antigravity" || eng === "claude" || eng === "codex";
    const noteHtml = disNote
      ? `<div class="arb-note"><span>${esc(disNote)}</span>${canPrepare ? `<button type="button" class="btn subtle" data-arb-add="${esc(eng)}">Connecter en profil isolé</button>` : ""}</div>`
      : "";

    const addBtn = canPrepare
      ? `<button class="btn subtle" type="button" data-arb-add="${esc(eng)}">+ Ajouter un compte</button>`
      : "";
    const applyLabel = st.mode === "manual" ? "Basculer maintenant" : "Appliquer le mode";

    return `<div class="arb-card" data-arb-card="${esc(eng)}">
      <div class="arb-card-top">
        <div class="arb-title">${vendorLogoSvg(eng, 16)}<span>${esc(ENGINE_LABELS[eng] || eng)}</span></div>
        <div class="arb-seg" role="group" aria-label="Mode ${esc(eng)}">
          <button type="button" class="${st.mode === "auto" ? "active" : ""}" data-arb-mode="${esc(eng)}" data-mode-val="auto">Auto · Zéro gâchis</button>
          <button type="button" class="${st.mode === "relay" ? "active" : ""}" data-arb-mode="${esc(eng)}" data-mode-val="relay">Relais</button>
          <button type="button" class="${st.mode === "manual" ? "active" : ""}" data-arb-mode="${esc(eng)}" data-mode-val="manual">Manuel</button>
        </div>
      </div>
      <div class="arb-acct-list">${accountsHtml}</div>
      ${recLines ? `<div class="arb-rec">${recLines}</div>` : ""}
      ${noteHtml}
      <div class="arb-scope">
        <div class="arb-machines"><span>Serveurs :</span>${machineChecks}</div>
        <div style="display:flex;gap:6px;align-items:center">
          ${addBtn}
          <button class="btn primary" type="button" data-arb-apply="${esc(eng)}">${applyLabel}</button>
        </div>
      </div>
    </div>`;
  }).join("");

  const tiers = arbitrageData.model_tiers || [];
  const tierRows = tiers.map((t) => {
    const fp = typeof t.first_pass_rate_pct === "number" ? `${t.first_pass_rate_pct} %` : "—";
    const it = typeof t.avg_iterations_tenths === "number" ? `${(t.avg_iterations_tenths / 10).toFixed(1)}` : "—";
    const guardBadge = t.drain_blocked
      ? `<span class="arb-pill warn" title="${esc(t.suggestion || "")}">Vidage suspendu</span>`
      : `<span class="arb-pill ok">OK</span>`;
    const tierVal = t.tier === "tier1" ? 1 : (t.tier === "tier3" ? 3 : 2);
    return `<tr>
      <td class="mono">${esc(t.model)}</td>
      <td>${esc(ENGINE_LABELS[t.engine] || t.engine)}</td>
      <td>
        <select class="arb-tier-select" data-tier-model="${esc(t.model)}">
          <option value="1" ${tierVal === 1 ? "selected" : ""}>Palier 1 · Élite</option>
          <option value="2" ${tierVal === 2 ? "selected" : ""}>Palier 2 · Courant</option>
          <option value="3" ${tierVal === 3 ? "selected" : ""}>Palier 3 · Éco</option>
        </select>
      </td>
      <td>${esc(fp)} <span class="row-sub">(${t.samples})</span></td>
      <td>${esc(it)}</td>
      <td>${guardBadge}</td>
    </tr>`;
  }).join("");

  const tiersBlock = tiers.length
    ? `<details class="arb-tiers">
        <summary><span>Paliers de modèles & garde-fou qualité (30 derniers jours)</span><span class="row-sub">${tiers.length} modèles · protège le Palier 1 du vidage de quota</span></summary>
        <table class="arb-tier-table">
          <thead><tr><th>Modèle</th><th>Fournisseur</th><th>Palier</th><th>1er coup (n)</th><th>It./tâche</th><th>Garde-fou</th></tr></thead>
          <tbody>${tierRows}</tbody>
        </table>
      </details>`
    : "";

  return `<section class="arb-section">
    <div class="arb-head">
      <h2>Pilotage multi-comptes & Switch instantané</h2>
      <span class="machine-meta">bascule sans OAuth sur tout ou partie des serveurs · arbitrage automatique sur resets et banked resets</span>
    </div>
    <div class="arb-grid">${cards}</div>
    ${tiersBlock}
  </section>`;
}

export function renderAccountsView(ctx) {
  const { data, arbitrageData, activeView, onSelectView, onLogin, onBatchLogin, onTogglePreview, onShowCli, onAccountsSwitch, onPrepareFleet, onModelTierChange, onEditProfile, onTriggerReset } = ctx;
  const conns = data.connections || [];
  const known = data.known_machines || data.machines || [];
  const byMachine = new Map();
  for (const m of known) byMachine.set(m, []);
  for (const c of conns) {
    if (!byMachine.has(c.machine_id)) byMachine.set(c.machine_id, []);
    byMachine.get(c.machine_id).push(c);
  }

  const actionsList = conns.filter(needsAttention);
  document.getElementById("countAll").textContent = String(conns.length);
  const actEl = document.getElementById("countActions");
  actEl.textContent = String(actionsList.length);
  actEl.classList.toggle("warn", actionsList.length > 0);

  const navRoot = document.getElementById("machineNav");
  navRoot.innerHTML = Array.from(byMachine.entries()).map(([m, rows]) => {
    const okCount = rows.filter((r) => r.auth_state === "authenticated").length;
    const offline = rows.length === 0 || rows.every((r) => r.auth_state === "machine_unreachable");
    const right = offline && rows.length === 0
      ? "Aucun compte"
      : (offline ? "Hors ligne" : `${okCount}/${rows.length}`);
    const dot = machineDot(rows, !offline);
    const localTag = m === data.local_machine ? " (local)" : "";
    const active = activeView === `machine:${m}` ? " active" : "";
    return `<button class="nav-item${active}" type="button" data-view="machine:${esc(m)}">
      <span>${esc(m)}${esc(localTag)}</span>
      <span class="nav-right"><span>${esc(right)}</span><span class="dot ${dot}" aria-hidden="true"></span></span>
    </button>`;
  }).join("");

  for (const btn of document.querySelectorAll(".sidebar [data-view]")) {
    const view = btn.getAttribute("data-view");
    btn.classList.toggle("active", view === activeView);
    btn.onclick = () => onSelectView(view);
  }

  const authCount = conns.filter((c) => c.auth_state === "authenticated").length;
  const unauthCount = conns.filter((c) => c.auth_state === "unauthenticated").length;
  const offlineCount = conns.filter((c) => c.auth_state === "machine_unreachable").length;
  const titleEl = document.getElementById("viewTitle");
  if (activeView === "actions") titleEl.textContent = "Actions requises";
  else if (activeView.startsWith("machine:")) titleEl.textContent = activeView.slice(8);
  else titleEl.textContent = "Tous les comptes";
  document.getElementById("viewSummary").textContent =
    `${authCount} connectés · ${unauthCount} à connecter · ${offlineCount} hors ligne`;

  const banner = document.getElementById("alertBanner");
  if (unauthCount > 0 && activeView !== "actions") {
    const hosts = [...new Set(conns.filter((c) => c.auth_state === "unauthenticated").map((c) => c.machine_id))];
    banner.innerHTML = `<span><strong>▲ ${unauthCount} compte(s) nécessitent une connexion</strong> (${esc(hosts.join(", "))})</span>
      <button class="btn subtle" type="button" id="bannerFilterBtn">Voir</button>`;
    banner.classList.remove("hidden");
    const b = document.getElementById("bannerFilterBtn");
    if (b) b.onclick = () => onSelectView("actions");
  } else {
    banner.classList.add("hidden");
  }

  let machineKeys = Array.from(byMachine.keys());
  if (activeView.startsWith("machine:")) {
    const target = activeView.slice(8);
    machineKeys = machineKeys.filter((m) => m === target);
  }

  const root = document.getElementById("accountsRoot");
  const blocks = [];
  for (const m of machineKeys) {
    let rows = byMachine.get(m) || [];
    if (activeView === "actions") {
      rows = rows.filter(needsAttention);
      if (rows.length === 0) continue;
    }
    const okCount = rows.filter((r) => r.auth_state === "authenticated").length;
    const offline = rows.length === 0 || rows.every((r) => r.auth_state === "machine_unreachable");
    const mDot = machineDot(rows, !offline);
    const ownerBadges = [...new Set(rows.map((r) => r.owner_badge).filter(Boolean))];
    const writableAny = rows.some((r) => r.writable);
    const badgeHtml = (ownerBadges.length ? ownerBadges : ["Propriétaire indéterminé · Lecture seule"])
      .map((b) => `<span class="badge${writableAny ? " guarded" : ""}">${esc(b)}</span>`)
      .join("");
    const riskBadge = writableAny ? `<span class="badge guarded">Registre gardé</span>` : "";

    const rowsHtml = rows.length === 0
      ? `<div class="empty-box">Machine connue, aucun compte remonté ou machine injoignable.</div>`
      : `<div class="table-card">${rows.map((c, idx) => {
          const st = statusMeta(c);
          const extra = c.covered_connections && c.covered_connections.length > 1
            ? ` (+${c.covered_connections.length - 1})` : "";
          const key = `${m}::${c.connection_id}::${idx}`;
          const actions = [];
          if (c.auth_state === "unauthenticated") {
            actions.push(`<button class="btn primary" type="button" data-login="${esc(key)}">Connecter</button>`);
          } else if (c.auth_state === "keychain_locked") {
            actions.push(`<button class="btn primary" type="button" data-login="${esc(key)}">Déverrouiller</button>`);
          } else if (c.auth_state === "authenticated") {
            actions.push(`<button class="btn subtle" type="button" data-relogin="${esc(key)}">Changer</button>`);
            if (c.writable && c.managed) {
              actions.push(`<button class="btn${c.enabled ? "" : " primary"}" type="button" data-toggle="${esc(key)}">${c.enabled ? "Désactiver" : "Activer"}</button>`);
            }
          } else {
            actions.push(`<button class="btn subtle" type="button" data-cli="${esc(key)}">Commande CLI</button>`);
          }
          const btnHtml = actions.join("");
          const isDetected = String(c.connection_id || "").startsWith("detected-");
          const subLabel = c.managed
            ? "Compte dédié (isolé)"
            : (isDetected ? "CLI installé (hors registre)" : "Compte principal");
          const logoEngine = (c.account_label || "").toLowerCase().startsWith("glm") ? "glm" : c.engine;
          const checkbox = isSelectable(c)
            ? `<input type="checkbox" class="sel-check" data-sel="${esc(selKey(c))}" aria-label="Sélectionner ${esc(c.connection_id)}"${selectedKeys.has(selKey(c)) ? " checked" : ""} />`
            : `<span class="sel-check-placeholder"></span>`;
          const email = c.account_email || "";
          const detailHtml = email
            ? `<div class="row-email" title="${esc(email)}">${esc(email)}</div>${c.detail && !c.detail.includes(email) ? `<div class="row-sub row-detail" title="${esc(c.detail)}">${esc(c.detail)}</div>` : ""}`
            : `<div class="row-detail" title="${esc(c.detail)}">${esc(c.detail)}</div>`;
          return `<div class="row">
            <div class="row-first">
              ${checkbox}
              <div>
                <div class="row-label v-label-inline">${vendorLogoSvg(logoEngine, 16)}<span>${esc(c.account_label || c.engine)}</span></div>
                <div class="row-sub">${subLabel}</div>
              </div>
            </div>
            <div class="row-conn mono" title="${esc(c.connection_id)}">${esc(c.connection_id)}${esc(extra)}</div>
            <div class="row-detail-cell">${detailHtml}</div>
            <div class="status-pill ${st.cls}"><span aria-hidden="true">${st.icon}</span><span>${esc(st.text)}</span></div>
            <div class="row-actions">${btnHtml}</div>
          </div>`;
        }).join("")}</div>`;

    blocks.push(`<section class="machine-block">
      <div class="machine-head">
        <div class="machine-title">
          <span class="dot ${mDot}" aria-hidden="true"></span>
          <h2>${esc(m)}</h2>
          <span class="machine-meta">${rows.length ? `${okCount}/${rows.length} connectés` : "0 compte"}${m === data.local_machine ? " · hôte console" : ""}</span>
        </div>
        <div class="badges">${riskBadge}${badgeHtml}</div>
      </div>
      ${rowsHtml}
    </section>`);
  }

  // Ne garder sélectionnées que les lignes encore présentes et connectables.
  const selectableByKey = new Map(conns.filter(isSelectable).map((c) => [selKey(c), c]));
  for (const k of [...selectedKeys]) if (!selectableByKey.has(k)) selectedKeys.delete(k);

  const arbHtml = activeView === "all" ? renderArbitragePanel(arbitrageData, conns) : "";
  const summaryHtml = activeView === "all" ? renderIdentitySummary(conns, data.local_machine) : "";
  const selBarHtml = selectableByKey.size > 1 ? renderSelectionBar(conns) : "";
  root.innerHTML = arbHtml + summaryHtml + selBarHtml + (blocks.length
    ? blocks.join("")
    : `<div class="empty-box">Aucune action requise pour le moment.</div>`);

  // Interactions du panneau multi-comptes & paliers (Spec 321).
  for (const b of root.querySelectorAll("[data-arb-mode]")) {
    b.onclick = () => {
      const eng = b.getAttribute("data-arb-mode");
      const val = b.getAttribute("data-mode-val");
      if (arbUiState[eng]) {
        arbUiState[eng].mode = val;
        renderAccountsView(ctx);
      }
    };
  }
  for (const row of root.querySelectorAll("[data-arb-pick]")) {
    row.onclick = (ev) => {
      if (ev.target && ev.target.closest("button")) return;
      const eng = row.getAttribute("data-arb-pick");
      const key = row.getAttribute("data-arb-key");
      const logged = row.getAttribute("data-arb-logged") === "1";
      if (arbUiState[eng] && arbUiState[eng].mode === "manual" && logged) {
        arbUiState[eng].selectedAccount = key;
        renderAccountsView(ctx);
      }
    };
  }
  const findAcct = (eng, key) => {
    const recs = (arbitrageData && arbitrageData.recommendations || []).filter((r) => r.engine === eng);
    for (const r of recs) {
      const hit = (r.ranking || []).find((a) => a.account_key === key);
      if (hit) return hit;
    }
    return null;
  };
  for (const pb of root.querySelectorAll("[data-arb-plan]")) {
    pb.onclick = (ev) => {
      ev.stopPropagation();
      const eng = pb.getAttribute("data-arb-plan");
      const key = pb.getAttribute("data-arb-key");
      const acct = findAcct(eng, key);
      if (onEditProfile) onEditProfile(eng, key, acct || {});
    };
  }
  for (const rb of root.querySelectorAll("[data-arb-reset]")) {
    rb.onclick = (ev) => {
      ev.stopPropagation();
      const eng = rb.getAttribute("data-arb-reset");
      const key = rb.getAttribute("data-arb-key");
      const acct = findAcct(eng, key);
      if (onTriggerReset && acct) onTriggerReset({ engine: eng, account: acct });
    };
  }
  for (const cb of root.querySelectorAll("[data-arb-mach]")) {
    cb.onchange = () => {
      const eng = cb.getAttribute("data-arb-mach");
      if (!arbUiState[eng]) return;
      if (cb.checked) arbUiState[eng].machines.add(cb.value);
      else arbUiState[eng].machines.delete(cb.value);
    };
  }
  for (const b of root.querySelectorAll("[data-arb-apply]")) {
    b.onclick = () => {
      const eng = b.getAttribute("data-arb-apply");
      const st = arbUiState[eng];
      if (!st || !onAccountsSwitch) return;
      const recs = (arbitrageData && arbitrageData.recommendations || []).filter((r) => r.engine === eng);
      const ranking = (recs[0] && recs[0].ranking) || [];
      const chosen = ranking.find((r) => r.account_key === st.selectedAccount);
      const targetCids = chosen ? (chosen.connection_ids || []) : [];
      const relayOrder = ranking.map((r) => r.account_key);
      onAccountsSwitch({
        engine: eng,
        mode: st.mode,
        machines: [...st.machines],
        pinned_account: st.mode === "manual" ? (st.selectedAccount || null) : null,
        target_connection_ids: st.mode === "manual" ? targetCids : [],
        relay_order: st.mode === "relay" ? relayOrder : [],
      });
    };
  }
  for (const b of root.querySelectorAll("[data-arb-add]")) {
    b.onclick = () => {
      const eng = b.getAttribute("data-arb-add");
      if (onPrepareFleet) onPrepareFleet(eng);
    };
  }
  for (const sel of root.querySelectorAll("[data-tier-model]")) {
    sel.onchange = () => {
      const model = sel.getAttribute("data-tier-model");
      const tier = Number(sel.value);
      if (onModelTierChange && model && tier) onModelTierChange(model, tier);
    };
  }

  const refreshSelection = () => {
    const n = selectedKeys.size;
    const countEl = document.getElementById("selCount");
    const runBtn = document.getElementById("selRun");
    const clearBtn = document.getElementById("selClear");
    if (countEl) countEl.textContent = n ? `${n} sélectionné${n > 1 ? "s" : ""}` : "";
    if (runBtn) { runBtn.disabled = n === 0; runBtn.textContent = n ? `Connecter la sélection (${n})` : "Connecter la sélection"; }
    if (clearBtn) clearBtn.classList.toggle("hidden", n === 0);
    for (const cb of root.querySelectorAll("[data-sel]")) cb.checked = selectedKeys.has(cb.getAttribute("data-sel"));
  };
  for (const cb of root.querySelectorAll("[data-sel]")) {
    cb.onchange = () => {
      const k = cb.getAttribute("data-sel");
      if (cb.checked) selectedKeys.add(k); else selectedKeys.delete(k);
      refreshSelection();
    };
  }
  for (const b of root.querySelectorAll("[data-sel-engine]")) {
    b.onclick = () => {
      const eng = b.getAttribute("data-sel-engine");
      for (const [k, c] of selectableByKey) if (c.engine === eng) selectedKeys.add(k);
      refreshSelection();
    };
  }
  const clearBtn = document.getElementById("selClear");
  if (clearBtn) clearBtn.onclick = () => { selectedKeys.clear(); refreshSelection(); };
  const runBtn = document.getElementById("selRun");
  if (runBtn) {
    runBtn.onclick = () => {
      const items = [...selectedKeys].map((k) => selectableByKey.get(k)).filter(Boolean);
      if (items.length && onBatchLogin) onBatchLogin(items);
    };
  }
  refreshSelection();

  const rowLookup = new Map();
  for (const m of machineKeys) {
    let rows = byMachine.get(m) || [];
    if (activeView === "actions") rows = rows.filter(needsAttention);
    rows.forEach((c, idx) => rowLookup.set(`${m}::${c.connection_id}::${idx}`, c));
  }
  for (const b of root.querySelectorAll("[data-login]")) {
    b.onclick = () => {
      const conn = rowLookup.get(b.getAttribute("data-login"));
      if (conn) onLogin(conn, false, false);
    };
  }
  for (const b of root.querySelectorAll("[data-relogin]")) {
    b.onclick = () => {
      const conn = rowLookup.get(b.getAttribute("data-relogin"));
      if (conn) onLogin(conn, true, false);
    };
  }
  for (const b of root.querySelectorAll("[data-toggle]")) {
    b.onclick = () => {
      const conn = rowLookup.get(b.getAttribute("data-toggle"));
      if (conn) onTogglePreview(conn);
    };
  }
  for (const b of root.querySelectorAll("[data-cli]")) {
    b.onclick = () => {
      const conn = rowLookup.get(b.getAttribute("data-cli"));
      if (conn) onShowCli(conn);
    };
  }
}
