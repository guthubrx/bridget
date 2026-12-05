import { vendorLogoSvg } from "../logos.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function formatDateTime(epochSecs, lang) {
  try { return new Date(epochSecs * 1000).toLocaleString(lang === "en" ? "en-US" : "fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
}
function formatShortDate(epochSecs, lang) {
  try { return new Date(epochSecs * 1000).toLocaleDateString(lang === "en" ? "en-US" : "fr-FR", { day: "numeric", month: "short", year: "numeric" }); } catch { return ""; }
}
function formatDurShort(secs) {
  const s = Math.max(0, Math.round(secs || 0));
  const hours = Math.floor(s / 3600), mins = Math.floor((s % 3600) / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}j ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${Math.max(1, mins)} min`;
}
function isFiveHourWindow(w) {
  const key = `${w && w.window || ""} ${w && w.label || ""}`.toLowerCase();
  return key.includes("5h") || key.includes("five");
}
function windowDurationSecs(w, forcedLabel) {
  const key = `${w && w.window || ""} ${w && w.label || ""} ${forcedLabel || ""}`.toLowerCase();
  if (key.includes("5h") || key.includes("five")) return 5 * 3600;
  if (key.includes("7j") || key.includes("7d") || key.includes("week")) return 7 * 86400;
  return 0;
}
const toneForRem = (rem, status) => (status === "rejected" || rem <= 10 ? "err" : (rem <= 30 ? "warn" : "ok"));

function renderPacingGauge(label, w, now, idleText, lang) {
  if (!w) {
    return `<div class="u-gauge"><div class="u-gtop"><span class="u-muted">${esc(label)}</span><span class="u-muted u-nw">-</span></div><div class="u-track"></div><div class="u-gsub"><span>${esc(idleText || "-")}</span></div></div>`;
  }
  const isReset = w.status === "reset_elapsed";
  const hasPct = typeof w.remaining_percent === "number";
  const rem = hasPct ? Math.max(0, Math.min(100, w.remaining_percent)) : (isReset ? 100 : null);
  const tone = isReset ? "ok" : (rem !== null ? toneForRem(rem, w.status) : "ok");
  const dur = windowDurationSecs(w, label);

  if (w.status === "idle" || isReset || !w.resets_at || !dur || rem === null) {
    const pctHtml = rem !== null ? `<span class="u-${tone} u-nw">${rem} %</span>` : `<span class="u-ok u-nw">${lang === "en" ? "Available" : "Disponible"}</span>`;
    const sub = w.status === "idle" ? (lang === "en" ? "idle" : "inactif") : (isReset ? (lang === "en" ? "reset" : "réinitialisé") : (idleText || (rem === 100 ? (lang === "en" ? "available" : "disponible") : "")));
    const fillCls = (w.status === "idle" || (rem === 100 && !w.resets_at)) ? "idle" : (rem !== null ? tone : "neutral");
    return `<div class="u-gauge">
      <div class="u-gtop"><span class="u-muted">${esc(label)}</span>${pctHtml}</div>
      <div class="u-track"><div class="u-fill ${fillCls}" style="width:${rem !== null ? rem : 100}%"></div></div>
      <div class="u-gsub"><span>${esc(sub)}</span></div>
    </div>`;
  }

  const endAt = w.resets_at;
  const startAt = endAt - dur;
  const elapsedSecs = Math.max(0, Math.min(dur, now - startAt));
  const leftSecs = Math.max(0, endAt - now);
  const timeElapsed = Math.max(0, Math.min(100, Math.round((elapsedSecs / dur) * 100)));
  const used = Math.max(0, Math.min(100, 100 - rem));
  const base = Math.min(used, timeElapsed);
  const delta = used - timeElapsed;
  let deltaHtml = "";
  if (delta <= -2) deltaHtml = `<div class="u-plag" style="left:${used}%;width:${timeElapsed - used}%"></div>`;
  else if (delta >= 2) deltaHtml = `<div class="u-pahead" style="left:${timeElapsed}%;width:${used - timeElapsed}%"></div>`;

  let midTxt = leftSecs <= 0 ? (lang === "en" ? "reset" : "réinitialisé") : `${lang === "en" ? "left" : "reste"} ${formatDurShort(leftSecs)}`;
  let midCls = "u-muted";
  if (rem === 0 || w.status === "rejected") {
    midTxt = lang === "en" ? "exhausted" : "épuisé";
    midCls = "u-err";
  } else if (leftSecs > 0 && used >= 3 && timeElapsed >= 5) {
    if (delta >= 4) {
      const estLeft = Math.round((rem / used) * elapsedSecs);
      const early = leftSecs - estLeft;
      if (early >= 600) { midTxt = `${lang === "en" ? "empty ~" : "à sec ~"}${formatDurShort(early)} ${lang === "en" ? "early" : "avant"}`; midCls = "u-warn"; }
    } else if (delta <= -4) {
      const projUnused = Math.max(1, Math.min(99, Math.round(100 - (used / timeElapsed) * 100)));
      midTxt = `~${projUnused} % ${lang === "en" ? "unused" : "perdus"}`;
      midCls = "u-lag";
    } else {
      midCls = "u-ok";
    }
  }
  const tip = `${formatDateTime(startAt, lang)} -> ${formatDateTime(endAt, lang)} · ${timeElapsed} % / ${used} % (${rem} % restant)`;
  return `<div class="u-gauge" title="${esc(tip)}">
    <div class="u-gtop"><span class="u-muted">${esc(label)}</span><span class="u-${tone} u-nw">${rem} %</span></div>
    <div class="u-track u-pace">
      <div class="u-pbase${deltaHtml ? "" : " round"}" style="width:${base}%"></div>
      ${deltaHtml}
      <div class="u-pnow" style="left:calc(${timeElapsed}% - 1px)"></div>
    </div>
    <div class="u-gsub">
      <span class="u-nw">${esc(formatDateTime(startAt, lang))}</span>
      <span class="u-gsub-mid ${midCls}">${esc(midTxt)}</span>
      <span class="u-gsub-end">${esc(formatDateTime(endAt, lang))}</span>
    </div>
  </div>`;
}

function vendorSubs(subs, engine) {
  const all = subs.filter((s) => s.engine === engine);
  const active = all.filter((s) =>
    ["live_probe", "observed", "connected_no_quota", "stale_reset", "inactive_cached"].includes(s.source_state)
    || (s.source_state === "disconnected" && (s.connection_ids || []).some((c) => String(c).startsWith("account-")))
  );
  return active.length ? active : all;
}

function findYieldAccount(data, arbitrageData, sub) {
  const recs = (arbitrageData && arbitrageData.recommendations) || (data && data.arbitrage) || [];
  const key = sub.account_email || sub.account_id || sub.id;
  for (const r of recs) {
    if (r.engine !== sub.engine) continue;
    const hit = (r.ranking || []).find((a) => a.account_key === key || a.account_label === sub.account_label);
    if (hit) return hit;
  }
  return null;
}

function renderHeadroomCard(data, lang, refreshing) {
  const hr = data && data.headroom;
  const verdict = (hr && hr.verdict) || "caution";
  const batchAllowed = hr ? Boolean(hr.batch_allowed) : true;
  const steerOnDeplete = hr ? Boolean(hr.steer_on_deplete) : true;
  const pillCls = verdict === "go" ? "ok" : (verdict === "slow_down" ? "err" : "warn");
  const statusTxt = verdict === "go"
    ? (lang === "en" ? "Green light" : "Feu vert")
    : (verdict === "slow_down" ? (lang === "en" ? "Slow down" : "Freiner") : (lang === "en" ? "Balanced" : "Équilibré"));
  const summary = hr ? (lang === "en" ? hr.summary_en : hr.summary_fr) : (lang === "en" ? "Waiting for live quota probe." : "En attente de la sonde quotas.");
  const topOpp = hr && hr.opportunities && hr.opportunities[0];
  const oppPill = topOpp && topOpp.lag_points > 0
    ? `<span class="pill lag">+${topOpp.lag_points} pts · ${esc(topOpp.engine)}</span>`
    : "";

  return `<section class="headroom-card">
    <div class="headroom-top">
      <div>
        <div class="headroom-title">
          <span class="pill ${pillCls}">${esc(statusTxt)}</span>
          <span>${esc(lang === "en" ? "Quota headroom & background jobs" : "Marge disponible & tâches de fond")}</span>
          ${oppPill}
        </div>
        <div class="headroom-sub">${esc(summary)}</div>
      </div>
      <div class="badges">
        <button class="btn sm" type="button" id="simulateSteerBtn">${lang === "en" ? "Simulate steer alert" : "Simuler un avis steer"}</button>
        <button class="btn primary sm" type="button" id="usageForceRefreshBtn" ${refreshing ? "disabled" : ""}>${refreshing ? '<span class="spinner"></span>' : "↻"} ${lang === "en" ? "Refresh (0 token)" : "Actualiser (0 jeton)"}</button>
      </div>
    </div>
    <div class="headroom-switches">
      <label class="switch-row">
        <div>
          <strong>${lang === "en" ? "Allow heavy background jobs on surplus" : "Autoriser les tâches de fond sur marge"}</strong>
          <small>${lang === "en" ? "Read automatically by agents via bridget_usage (0 LLM token)." : "Lu automatiquement par vos agents via bridget_usage (0 jeton LLM)."}</small>
        </div>
        <input type="checkbox" id="optAllowBgSurplus" ${batchAllowed ? "checked" : ""} />
      </label>
      <label class="switch-row">
        <div>
          <strong>${lang === "en" ? "Send steer alert when surplus drops" : "Avertir en mode steer en fin de marge"}</strong>
          <small>${lang === "en" ? "Notifies running agents immediately so they finish the round and pause." : "Prévient immédiatement les agents en cours pour finir le tour et se mettre en pause."}</small>
        </div>
        <input type="checkbox" id="optSteerOnDrop" ${steerOnDeplete ? "checked" : ""} />
      </label>
    </div>
  </section>`;
}

function renderVendorModeControls(engine, arbitrageData, list, lang) {
  const policies = (arbitrageData && arbitrageData.policies) || {};
  const recs = ((arbitrageData && arbitrageData.recommendations) || []).filter((r) => r.engine === engine);
  const pol = policies[engine] || (recs[0] ? { mode: recs[0].mode } : { mode: "auto" });
  const mode = pol.mode || "auto";
  const canSwitch = list.length >= 2 || recs.length > 0;
  if (!canSwitch) return "";
  return `<div class="arb-seg" role="group" aria-label="Mode ${esc(engine)}">
    <button type="button" class="${mode === "auto" ? "active" : ""}" data-en-mode="${esc(engine)}" data-mode-val="auto">${lang === "en" ? "Auto · Zero waste" : "Auto · Zéro gâchis"}</button>
    <button type="button" class="${mode === "relay" ? "active" : ""}" data-en-mode="${esc(engine)}" data-mode-val="relay">${lang === "en" ? "Relay" : "Relais"}</button>
    <button type="button" class="${mode === "manual" ? "active" : ""}" data-en-mode="${esc(engine)}" data-mode-val="manual">${lang === "en" ? "Manual" : "Manuel"}</button>
  </div>`;
}

function renderMachineCell(machineId, engine, cell, lang) {
  if (!cell) return `<td class="u-muted">-</td>`;
  if (cell.status === "offline") return `<td class="u-muted">${lang === "en" ? "Offline" : "Hors ligne"}</td>`;
  const dotCls = cell.tone === "danger" ? "err" : (cell.tone === "warn" ? "warn" : (cell.tone === "ok" ? "ok" : "off"));
  const line = cell.account ? esc(cell.account) : `<span class="u-muted">${esc(cell.summary || (lang === "en" ? "Not signed in" : "Non connecté"))}</span>`;
  const subParts = [];
  if (cell.account && cell.summary) subParts.push(esc(cell.summary));
  if (cell.extra) subParts.push(esc(cell.extra));
  const subHtml = subParts.length ? `<div class="u-csub">${subParts.join(" · ")}</div>` : "";
  const clickAttr = cell.connection_id ? ` class="u-mcell" data-mcell-machine="${esc(machineId)}" data-mcell-engine="${esc(engine)}" title="${lang === "en" ? "Click to connect or switch" : "Cliquer pour connecter ou changer le compte"}"` : "";
  return `<td${clickAttr}><div class="u-cell"><div class="u-cline"><span class="dot ${dotCls}"></span>${line}</div>${subHtml}</div></td>`;
}

export function renderUsageView(ctx) {
  const {
    data, arbitrageData, statusData, filter, refreshing, refreshingId, lang,
    onFilter, onRefresh, onManageAccount, onManageCell, onEditProfile,
    onModelTierChange, onTriggerReset, onAccountsSwitch, onPrepareFleet,
    onSaveHeadroomPolicy, onSimulateSteer,
  } = ctx;
  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");

  if (!data) {
    root.innerHTML = `<div class="empty-box">${lang === "en" ? "Reading live subscriptions, quotas and routing arbitrage..." : "Lecture des abonnements, quotas et arbitrages en cours..."}</div>`;
    return;
  }

  const now = data.generated_at || Math.floor(Date.now() / 1000);
  const subs = data.subscriptions || [];
  const activeFilter = filter || "all";
  const subById = new Map(subs.map((s) => [s.id, s]));

  const filters = [
    ["all", lang === "en" ? "All" : "Tous"],
    ["antigravity", "Antigravity"],
    ["codex", "Codex"],
    ["claude", "Claude"],
    ["other", lang === "en" ? "Other" : "Autres"],
  ];

  const toolbar = `<div class="quota-toolbar">
    <div class="filter-pills" role="tablist">
      ${filters.map(([id, lbl]) => {
        const ico = (id !== "all" && id !== "other") ? vendorLogoSvg(id, 14) : "";
        return `<button class="filter-pill${activeFilter === id ? " active" : ""}" type="button" data-usage-filter="${id}">${ico}<span>${esc(lbl)}</span></button>`;
      }).join("")}
    </div>
    <div class="badges">
      <button class="btn sm" type="button" id="energyAddAccountBtn">+ ${lang === "en" ? "Add isolated account" : "Ajouter un compte"}</button>
    </div>
  </div>`;

  const paceLegend = `<div class="u-pace-legend">
    <span class="u-pl-item"><span class="u-pl-now"></span>${lang === "en" ? "Now" : "Maintenant"}</span>
    <span class="u-pl-item"><span class="u-pl-lag"></span>${lang === "en" ? "Under-consumed (available headroom)" : "En retard sur le calendrier (marge disponible)"}</span>
    <span class="u-pl-item"><span class="u-pl-ahead"></span>${lang === "en" ? "Over-consumed (ahead of schedule)" : "En avance sur le calendrier"}</span>
  </div>`;

  const renderPlanBtn = (s) => {
    const ya = findYieldAccount(data, arbitrageData, s);
    const lbl = (ya && ya.plan_label) || s.plan_type || "";
    const price = ya && typeof ya.monthly_price === "number" ? `${ya.monthly_price} ${ya.currency || "$"}/mois` : "";
    const txt = lbl && price ? `${lbl} · ${price}` : (lbl || price || (lang === "en" ? "Plan ?" : "Forfait ?"));
    const key = s.account_email || s.account_id || s.id;
    return `<button type="button" class="arb-plan-btn" style="margin-left:6px" data-usage-plan-eng="${esc(s.engine)}" data-usage-plan-key="${esc(key)}">${esc(txt)} ✎</button>`;
  };

  const renderResets = (s) => {
    if ((s.engine !== "codex" && s.engine !== "claude") || typeof s.manual_resets_available !== "number") {
      return `<div class="u-resets"><span class="u-muted">-</span></div>`;
    }
    const n = s.manual_resets_available;
    const exps = (s.manual_reset_expirations || []).filter((t) => t > now).sort((a, b) => a - b);
    const expTxt = n > 0 && exps.length ? exps.slice(0, 2).map((t) => `exp. ${formatShortDate(t, lang)}`).join("<br/>") : "-";
    const triggerBtn = n > 0 && s.logged_in !== false ? `<div style="margin-top:4px"><button type="button" class="u-btn" data-usage-reset="${esc(s.id)}">${lang === "en" ? "Activate" : "Activer"}</button></div>` : "";
    return `<div class="u-resets"><div><strong>${n}</strong> reset${n > 1 ? "s" : ""}</div><div class="u-rsub">${expTxt}</div>${triggerBtn}</div>`;
  };

  const renderRow = (s, withRefresh, engineMode) => {
    const ya = findYieldAccount(data, arbitrageData, s);
    const isRec = Boolean(ya && ya.is_recommended);
    const isActive = isRec && s.logged_in !== false;
    const badge = s.logged_in === false
      ? `<span class="arb-state">${lang === "en" ? "Offline" : "Hors session"}</span>`
      : (isActive
          ? `<span class="arb-state active">● ${lang === "en" ? "Active (primary)" : "Actif (prioritaire)"}</span>`
          : `<span class="arb-state">${lang === "en" ? "Standby" : "En réserve"}</span>`);
    const hosts = (s.machines && s.machines.length) ? s.machines : (s.machine_id ? [s.machine_id] : []);
    const chipTitle = s.source_state === "disconnected"
      ? (lang === "en" ? "Isolated profile ready, waiting for sign-in" : "Profil prêt, en attente de connexion")
      : (isActive
          ? (lang === "en" ? "Primary active account on this machine" : "Compte actif en priorité sur cette machine")
          : (lang === "en" ? "Connected in standby on this machine" : "Compte connecté en réserve sur cette machine"));
    const chips = `<div class="u-chips">${hosts.map((m) => `<span class="u-chip${isActive ? " active" : ""}" title="${esc(chipTitle)}">${isActive ? "● " : ""}${esc(m)}</span>`).join("")}</div>`;

    let gauges = `<div class="u-muted">${esc(s.source_label || "-")}</div>`;
    const wins = s.windows || [];
    if (s.engine === "glm" || s.engine === "cursor") {
      const stCls = s.logged_in === true ? "u-ok" : (s.logged_in === false ? "u-warn" : "u-muted");
      gauges = `<div class="${stCls}">${esc(s.logged_in === true ? (lang === "en" ? "Connected" : "Connecté") : (s.logged_in === false ? (lang === "en" ? "Not connected" : "Non connecté") : s.source_label))}</div>`;
    } else if (s.source_state === "disconnected" && !wins.length) {
      gauges = `<div class="u-warn">${esc(lang === "en" ? "Not connected · click Sign in" : "Non connecté · cliquez sur Connecter")}</div>`;
    } else if (wins.length || s.engine === "claude" || s.engine === "codex") {
      const w5List = wins.filter((w) => isFiveHourWindow(w));
      const w7List = wins.filter((w) => !isFiveHourWindow(w));
      const col5 = w5List.length ? w5List.map((w) => renderPacingGauge(w.label || "5h", w, now, "", lang)).join("") : (s.engine === "claude" ? renderPacingGauge("5h", null, now, "via StatusLine", lang) : "");
      const col7 = w7List.length ? w7List.map((w) => renderPacingGauge(w.label || "7j", w, now, "", lang)).join("") : (s.engine === "claude" ? renderPacingGauge("7j", null, now, "via StatusLine", lang) : "");
      gauges = `<div class="u-gauges-2"><div class="u-gcol">${col5}</div><div class="u-gcol">${col7}</div></div>`;
    }

    const isBusy = refreshing && refreshingId === s.id;
    const refBtn = withRefresh && s.source_state !== "inactive_cached"
      ? `<button class="u-btn" type="button" title="${lang === "en" ? "Refresh" : "Actualiser"}" data-refresh-sub="${esc(s.id)}" ${refreshing ? "disabled" : ""}>${isBusy ? '<span class="spinner"></span>' : "↻"}</button>`
      : "";
    const pinBtn = engineMode === "manual" && s.logged_in !== false
      ? `<button class="u-btn" type="button" data-pin-eng="${esc(s.engine)}" data-pin-key="${esc(s.account_email || s.account_id || s.id)}">${lang === "en" ? "Use" : "Choisir"}</button>`
      : "";
    const manageTitle = s.logged_in === false
      ? (lang === "en" ? "Sign in on one or more machines" : "Connecter sur une ou plusieurs machines")
      : (lang === "en" ? "Switch OAuth account on one or all machines" : "Changer le compte connecté sur une ou plusieurs machines d'un coup");
    const manageBtn = `<button class="u-btn${s.logged_in === false ? " warn-b" : ""}" type="button" title="${esc(manageTitle)}" data-manage-sub="${esc(s.id)}">${s.logged_in === false ? (lang === "en" ? "Sign in" : "Connecter") : (lang === "en" ? "Switch" : "Changer")}</button>`;

    return `<div class="u-row${isActive ? " is-active" : ""}">
      <div class="u-who">
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><span class="u-email">${esc(s.account_label)}</span>${badge}${renderPlanBtn(s)}</div>
        ${chips}
      </div>
      ${gauges}
      ${renderResets(s)}
      <div class="u-acts">${pinBtn}${refBtn}${manageBtn}</div>
    </div>`;
  };

  const sections = [];
  const vendorDefs = [
    ["antigravity", "Antigravity", true],
    ["codex", "Codex", true],
    ["claude", "Claude", true],
  ];
  for (const [eng, title, canRefresh] of vendorDefs) {
    if (activeFilter !== "all" && activeFilter !== eng) continue;
    const list = vendorSubs(subs, eng);
    if (!list.length) continue;
    const policies = (arbitrageData && arbitrageData.policies) || {};
    const engRecs = ((arbitrageData && arbitrageData.recommendations) || (data.arbitrage || [])).filter((r) => r.engine === eng);
    const engMode = (policies[eng] && policies[eng].mode) || (engRecs[0] && engRecs[0].mode) || "auto";
    const tot = (data.provider_totals || []).find((t) => t.engine === eng);
    const pendingCount = list.filter((s) => s.source_state === "disconnected").length;
    const connectedCount = list.length - pendingCount;
    const accWord = (n) => lang === "en" ? (n > 1 ? "accounts" : "account") : (n > 1 ? "comptes" : "compte");
    const countTxt = pendingCount > 0
      ? `${connectedCount} ${accWord(connectedCount)} · ${pendingCount} ${lang === "en" ? "to sign in" : "à connecter"}`
      : `${list.length} ${accWord(list.length)}`;
    const meta = tot ? `<span class="u-${tot.remaining_sum === 0 ? "err" : "ok"}">${tot.remaining_sum} %</span> / ${tot.capacity_max} % · ${countTxt}` : countTxt;
    const recNote = engRecs.length
      ? `<div class="u-arb-bar"><span>${engRecs.map((r) => `${r.pool !== "default" ? `${esc(r.pool_label)} : ` : ""}<strong>${esc(r.recommended_label || "-")}</strong> · ${esc(r.reason)}`).join(" | ")}</span></div>`
      : "";
    sections.push(`<section class="u-vendor">
      <div class="u-vhead">
        <div class="u-vhead-l"><span class="u-vname">${vendorLogoSvg(eng, 16)}<span>${esc(title)}</span></span><span class="u-vmeta">${meta}</span></div>
        ${renderVendorModeControls(eng, arbitrageData, list, lang)}
      </div>
      ${list.map((s) => renderRow(s, canRefresh, engMode)).join("")}
      ${recNote}
    </section>`);
  }

  if (activeFilter === "all" || activeFilter === "other") {
    const others = subs.filter((s) => s.engine === "glm" || s.engine === "cursor");
    if (others.length) {
      sections.push(`<section class="u-vendor">
        <div class="u-vhead"><div class="u-vhead-l"><span class="u-vname">${lang === "en" ? "Other tools" : "Autres outils"}</span><span class="u-vmeta">${others.length}</span></div></div>
        ${others.map((s) => renderRow(s, false, "auto")).join("")}
      </section>`);
    }
  }

  const machines = activeFilter === "all" ? (data.machines || []) : [];
  if (machines.length) {
    const tbody = machines.map((m) => `<tr${m.online ? "" : ' class="u-off"'}>
      <td class="u-m">${esc(m.machine_id)}</td>
      ${renderMachineCell(m.machine_id, "antigravity", m.antigravity, lang)}
      ${renderMachineCell(m.machine_id, "codex", m.codex, lang)}
      ${renderMachineCell(m.machine_id, "claude", m.claude, lang)}
      ${renderMachineCell(m.machine_id, "cursor", m.cursor, lang)}
    </tr>`).join("");
    sections.push(`<section class="u-vendor">
      <div class="u-vhead"><span class="u-vname">${lang === "en" ? "Accounts by machine (click a cell to sign in or switch)" : "Comptes par machine (cliquez sur une case pour connecter ou changer)"}</span></div>
      <table class="u-table"><thead><tr><th>Machine</th><th>${vendorLogoSvg("antigravity", 13)} Antigravity</th><th>${vendorLogoSvg("codex", 13)} Codex</th><th>${vendorLogoSvg("claude", 13)} Claude</th><th>${vendorLogoSvg("cursor", 13)} Cursor</th></tr></thead><tbody>${tbody}</tbody></table>
    </section>`);
  }

  const allTiers = (arbitrageData && arbitrageData.model_tiers) || [];
  const filteredTiers = allTiers.filter((t) => activeFilter === "all" || (activeFilter === "other" ? (t.engine === "cursor" || t.engine === "glm") : t.engine === activeFilter));
  if (filteredTiers.length) {
    const tierRows = filteredTiers.map((t) => {
      const fp = typeof t.first_pass_rate_pct === "number" ? `${t.first_pass_rate_pct} %` : "-";
      const it = typeof t.avg_iterations_tenths === "number" ? `${(t.avg_iterations_tenths / 10).toFixed(1)}` : "-";
      const guardBadge = t.drain_blocked ? `<span class="arb-pill warn" title="${esc(t.suggestion || "")}">${lang === "en" ? "Drain paused" : "Vidage suspendu"}</span>` : `<span class="arb-pill ok">OK</span>`;
      const tierVal = t.tier === "tier1" ? 1 : (t.tier === "tier3" ? 3 : 2);
      return `<tr>
        <td class="mono">${esc(t.model)}</td>
        <td>${esc(t.engine)}</td>
        <td><select class="arb-tier-select" data-usage-tier-model="${esc(t.model)}">
          <option value="1" ${tierVal === 1 ? "selected" : ""}>${lang === "en" ? "Tier 1 · Elite" : "Palier 1 · Élite"}</option>
          <option value="2" ${tierVal === 2 ? "selected" : ""}>${lang === "en" ? "Tier 2 · Standard" : "Palier 2 · Courant"}</option>
          <option value="3" ${tierVal === 3 ? "selected" : ""}>${lang === "en" ? "Tier 3 · Eco" : "Palier 3 · Éco"}</option>
        </select></td>
        <td>${esc(fp)} <span class="row-sub">(${t.samples})</span></td>
        <td>${esc(it)}</td>
        <td>${guardBadge}</td>
      </tr>`;
    }).join("");
    sections.push(`<details class="arb-tiers">
      <summary><span>${lang === "en" ? "Model quality tiers & guardrail (30 days)" : "Paliers de qualité des modèles & garde-fou (30 jours)"}</span><span class="row-sub">${filteredTiers.length} ${lang === "en" ? "models · 1-click override" : "modèles · ajustable en 1 clic"}</span></summary>
      <table class="arb-tier-table">
        <thead><tr><th>${lang === "en" ? "Model" : "Modèle"}</th><th>${lang === "en" ? "Provider" : "Fournisseur"}</th><th>${lang === "en" ? "Tier" : "Palier"}</th><th>1er coup (n)</th><th>It./tâche</th><th>${lang === "en" ? "Guardrail" : "Garde-fou"}</th></tr></thead>
        <tbody>${tierRows}</tbody>
      </table>
    </details>`);
  }

  root.innerHTML = renderHeadroomCard(data, lang, refreshing) + toolbar + paceLegend + `<div class="u-wrap">${sections.length ? sections.join("") : `<div class="empty-box">${lang === "en" ? "No subscriptions for this filter." : "Aucun abonnement pour ce filtre."}</div>`}</div>`;

  const savePol = () => {
    if (!onSaveHeadroomPolicy) return;
    onSaveHeadroomPolicy({
      batch_allowed: Boolean(document.getElementById("optAllowBgSurplus")?.checked),
      steer_on_deplete: Boolean(document.getElementById("optSteerOnDrop")?.checked),
    });
  };
  const cbBg = document.getElementById("optAllowBgSurplus");
  if (cbBg) cbBg.onchange = savePol;
  const cbSt = document.getElementById("optSteerOnDrop");
  if (cbSt) cbSt.onchange = savePol;
  const simBtn = document.getElementById("simulateSteerBtn");
  if (simBtn && onSimulateSteer) simBtn.onclick = () => onSimulateSteer();

  for (const b of root.querySelectorAll("[data-usage-filter]")) b.onclick = () => onFilter(b.getAttribute("data-usage-filter"));
  const forceBtn = document.getElementById("usageForceRefreshBtn");
  if (forceBtn) forceBtn.onclick = () => onRefresh(true, null);
  const addAccBtn = document.getElementById("energyAddAccountBtn");
  if (addAccBtn && onPrepareFleet) addAccBtn.onclick = () => onPrepareFleet(activeFilter !== "all" && activeFilter !== "other" ? activeFilter : "antigravity");
  for (const rb of root.querySelectorAll("[data-refresh-sub]")) rb.onclick = () => onRefresh(true, rb.getAttribute("data-refresh-sub"));
  for (const mb of root.querySelectorAll("[data-manage-sub]")) mb.onclick = () => { const s = subById.get(mb.getAttribute("data-manage-sub")); if (s && onManageAccount) onManageAccount(s); };
  const byMachine = new Map(machines.map((m) => [m.machine_id, m]));
  for (const td of root.querySelectorAll("[data-mcell-machine]")) {
    td.onclick = () => { const mid = td.getAttribute("data-mcell-machine"), eng = td.getAttribute("data-mcell-engine"), row = byMachine.get(mid); if (row && row[eng] && onManageCell) onManageCell(mid, eng, row[eng]); };
  }
  const allMachines = (arbitrageData && arbitrageData.machines) || (statusData && (statusData.known_machines || statusData.machines)) || [];
  for (const mb of root.querySelectorAll("[data-en-mode]")) {
    mb.onclick = () => {
      const eng = mb.getAttribute("data-en-mode"), mode = mb.getAttribute("data-mode-val");
      const list = vendorSubs(subs, eng);
      const firstKey = (list[0] && (list[0].account_email || list[0].account_id || list[0].id)) || null;
      if (onAccountsSwitch) onAccountsSwitch({ engine: eng, mode, pinned_account: mode === "manual" ? firstKey : null, machines: allMachines });
    };
  }
  for (const pb of root.querySelectorAll("[data-pin-eng]")) {
    pb.onclick = () => {
      if (onAccountsSwitch) onAccountsSwitch({ engine: pb.getAttribute("data-pin-eng"), mode: "manual", pinned_account: pb.getAttribute("data-pin-key"), machines: allMachines });
    };
  }
  for (const sel of root.querySelectorAll("[data-usage-tier-model]")) sel.onchange = () => onModelTierChange && onModelTierChange(sel.getAttribute("data-usage-tier-model"), Number(sel.value));
  for (const pb of root.querySelectorAll("[data-usage-plan-eng]")) {
    pb.onclick = () => {
      const eng = pb.getAttribute("data-usage-plan-eng"), key = pb.getAttribute("data-usage-plan-key");
      const sub = subs.find((s) => s.engine === eng && (s.account_email === key || s.account_id === key || s.id === key));
      const ya = sub ? findYieldAccount(data, arbitrageData, sub) : null;
      if (onEditProfile) onEditProfile(eng, key, ya || { account_label: sub ? sub.account_label : key, plan_label: sub ? sub.plan_type : "" });
    };
  }
  for (const rb of root.querySelectorAll("[data-usage-reset]")) {
    rb.onclick = () => {
      const sub = subById.get(rb.getAttribute("data-usage-reset"));
      if (!sub || !onTriggerReset) return;
      const ya = findYieldAccount(data, arbitrageData, sub);
      onTriggerReset({ engine: sub.engine, subscriptionId: sub.id, account: ya || { account_key: sub.account_email || sub.account_id || sub.id, account_label: sub.account_label, plan_label: sub.plan_type, manual_resets_available: sub.manual_resets_available, manual_reset_expirations: sub.manual_reset_expirations } });
    };
  }
}
