import { vendorLogoSvg } from "../logos.js";
import { bandeauBlocageHtml, pastilleEtatHtml, pctLeftCls, pctWidthCls } from "../grammaire.js";
import { renderClassBadge, renderEntityBadge } from "./project_identity.js";
import {
  renderUsageAnalyticsPanel,
  renderUsageModeBar,
  wireUsageAnalyticsHandlers,
  wireUsageModeBarHandlers,
} from "./usage_analytics.js";
import {
  renderEfficiencyCockpitPanel,
  wireEfficiencyCockpitHandlers,
} from "./efficiency_cockpit.js";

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
  if (key.includes("30j") || key.includes("30d") || key.includes("month")) return 30 * 86400;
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
  const blocked = !isReset && (rem === 0 || w.status === "rejected" || w.status === "rate_limit_reached");
  const dur = windowDurationSecs(w, label);

  if (w.status === "idle" || isReset || !w.resets_at || !dur || rem === null) {
    const pctHtml = rem !== null ? `<span class="u-${tone} u-nw">${rem} %</span>` : `<span class="u-ok u-nw">${lang === "en" ? "Available" : "Disponible"}</span>`;
    const sub = blocked ? (lang === "en" ? "exhausted" : "épuisé") : w.status === "idle" ? (lang === "en" ? "idle" : "inactif") : (isReset ? (lang === "en" ? "Cycle ended" : "Cycle terminé") : (idleText || (rem === 100 ? (lang === "en" ? "available" : "disponible") : "")));
    const fillCls = (w.status === "idle" || (rem === 100 && !w.resets_at)) ? "idle" : (rem !== null ? tone : "neutral");
    return `<div class="u-gauge">
      <div class="u-gtop"><span class="u-muted">${esc(label)}</span>${pctHtml}</div>
      <div class="u-track"><div class="u-fill ${fillCls} ${pctWidthCls(rem !== null ? rem : 100)}"></div></div>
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
  if (delta <= -2) deltaHtml = `<div class="u-plag ${pctLeftCls(used)} ${pctWidthCls(timeElapsed - used)}"></div>`;
  else if (delta >= 2) deltaHtml = `<div class="u-pahead ${pctLeftCls(timeElapsed)} ${pctWidthCls(used - timeElapsed)}"></div>`;

  let midTxt = leftSecs <= 0 ? (lang === "en" ? "Cycle ended" : "Cycle terminé") : `${lang === "en" ? "left" : "reste"} ${formatDurShort(leftSecs)}`;
  let midCls = "u-muted";
  if (blocked) {
    midTxt = lang === "en" ? "exhausted" : "épuisé";
    midCls = "u-err";
  } else if (leftSecs > 0 && rem <= 15 && isFiveHourWindow(w)) {
    midTxt = lang === "en" ? "low quota" : "quota faible";
    midCls = "u-warn";
  } else if (w.delta_1h >= 20) {
    // La hausse observée ne permet pas de déduire la cause.
    midTxt = lang === "en" ? `+${w.delta_1h} pts in 1h` : `+${w.delta_1h} pts en 1 h`;
    midCls = "u-ok";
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
      <div class="u-pbase${deltaHtml ? "" : " round"} ${pctWidthCls(base)}"></div>
      ${deltaHtml}
      <div class="u-pnow ${pctLeftCls(timeElapsed)}"></div>
    </div>
    <div class="u-gsub">
      <span class="u-nw">${esc(formatDateTime(startAt, lang))}</span>
      <span class="u-gsub-mid ${midCls}">${esc(midTxt)}</span>
      <span class="u-gsub-end">${esc(formatDateTime(endAt, lang))}</span>
    </div>
  </div>`;
}

/** Abonnements réellement affichés pour un fournisseur (sans doublon déconnecté). */
export function vendorSubs(subs, engine) {
  const all = subs.filter((s) => s.engine === engine);
  const active = all.filter((s) =>
    ["live_probe", "observed", "connected_no_quota", "stale_reset", "inactive_cached"].includes(s.source_state)
    || (s.source_state === "disconnected" && (s.connection_ids || []).some((c) => String(c).startsWith("account-")))
  );
  return active.length ? active : all;
}

export function findYieldAccount(data, arbitrageData, sub) {
  const recs = (arbitrageData && arbitrageData.recommendations) || (data && data.arbitrage) || [];
  const key = sub.account_email || sub.account_id || sub.id;
  const rows = recs.filter((r) => r.engine === sub.engine).flatMap((r) => r.ranking || []);
  // Plusieurs groupes de quotas peuvent référencer la même clé.
  const exact = rows.find((a) => key && a.account_key === key);
  if (exact) return exact;
  const normalized = (sub.account_email || "").toLowerCase();
  const canonical = rows.find((a) => normalized && a.account_key === normalized);
  if (canonical) return canonical;
  // Anciennes données dépourvues de clé : le nom doit être unique des deux côtés.
  const label = sub.account_label;
  if (!label || (data?.subscriptions || []).filter((s) => s.engine === sub.engine && s.account_label === label).length > 1) return null;
  const matches = rows.filter((a) => (!key || !a.account_key) && a.account_label === label);
  return matches.length === 1 ? matches[0] : null;
}

function renderHeadroomCard(data, lang, refreshing) {
  const hr = data && data.headroom;
  const verdict = hr && hr.verdict;
  const policyKnown = hr && typeof hr.batch_allowed === "boolean" && typeof hr.steer_on_deplete === "boolean";
  const toggle = (enabled) => !policyKnown ? "disabled" : (enabled ? "checked" : "");
  const pillCls = verdict === "go" ? "ok" : (verdict === "slow_down" ? "err" : "warn");
  const statusTxt = verdict === "go"
    ? (lang === "en" ? "Green light" : "Feu vert")
    : (verdict === "slow_down" ? (lang === "en" ? "Slow down" : "Freiner") : verdict === "caution"
        ? (lang === "en" ? "Balanced" : "Équilibré")
        : (lang === "en" ? "Awaiting data" : "En attente de mesure"));
  const summary = hr ? (lang === "en" ? hr.summary_en : hr.summary_fr) : (lang === "en" ? "Waiting for live quota probe." : "En attente de la sonde quotas.");
  const topOpp = hr && hr.opportunities && hr.opportunities[0];
  const oppPill = topOpp && topOpp.lag_points > 0
    ? `<span class="pill lag">+${topOpp.lag_points} pts · ${esc(providerTitle(topOpp.engine))}</span>`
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
        <button class="btn sm" type="button" id="simulateSteerBtn">${lang === "en" ? "Simulate steer alert" : "Simuler une alerte"}</button>
        <button class="btn sm" type="button" id="usageForceRefreshBtn" ${refreshing ? "disabled" : ""}>${refreshing ? '<span class="spinner"></span>' : "↻"} ${lang === "en" ? "Refresh (0 token)" : "Actualiser (0 jeton)"}</button>
      </div>
    </div>
    <div class="headroom-switches">
      <label class="switch-row">
        <div>
          <strong>${lang === "en" ? "Allow heavy background jobs on surplus" : "Autoriser les tâches de fond sur marge"}</strong>
          <small>${lang === "en" ? "Read automatically by agents via bridget_usage (0 LLM token)." : "Les agents consultent ce réglage sans consommer de jetons."}</small>
        </div>
        <input type="checkbox" id="optAllowBgSurplus" ${toggle(hr?.batch_allowed)} />
      </label>
      <label class="switch-row">
        <div>
          <strong>${lang === "en" ? "Send steer alert when surplus drops" : "Avertir les agents en fin de marge"}</strong>
          <small>${lang === "en" ? "Notifies running agents immediately so they finish the round and pause." : "Prévient immédiatement les agents en cours pour finir le tour et se mettre en pause."}</small>
        </div>
        <input type="checkbox" id="optSteerOnDrop" ${toggle(hr?.steer_on_deplete)} />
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

function isAccountExhausted(s) {
  if (!s || s.logged_in === false) return false;
  const longWins = (s.windows || []).filter((w) => !isFiveHourWindow(w) && (typeof w.remaining_percent === "number" || w.status === "rejected" || w.status === "rate_limit_reached"));
  return longWins.length > 0 && longWins.every((w) => w.status === "rejected" || w.status === "rate_limit_reached" || w.remaining_percent === 0);
}

function renderEnergyAlertsBanner(subs, trajsBySub, now, lang) {
  const shortLimits = [], risks = [], exhausted = [], disconnected = [];
  const en = lang === "en";
  for (const s of subs) {
    if (s.source_state === "inactive_cached") continue;
    const tag = `${s.provider_label || s.engine} (${s.account_label})`;
    if (s.logged_in === false) { disconnected.push(tag); continue; }
    const short = (s.windows || []).find((w) =>
      isFiveHourWindow(w)
      && w.status !== "reset_elapsed"
      && (w.status === "rejected" || w.status === "rate_limit_reached"
        || (typeof w.remaining_percent === "number" && w.remaining_percent <= 15)));
    if (short) {
      const blocked = short.status === "rejected" || short.status === "rate_limit_reached" || short.remaining_percent === 0;
      const status = blocked ? (en ? "exhausted" : "épuisé") : `${Math.round(short.remaining_percent)} % ${en ? "left" : "restants"}`;
      const next = blocked && short.resets_at > now ? ` (${en ? "next cycle" : "prochain cycle"} ${formatDateTime(short.resets_at, lang)})` : "";
      shortLimits.push(`${s.account_label} : ${status}${next}`);
    }
    if (isAccountExhausted(s)) { exhausted.push(tag); continue; }
    const lowWin = (s.windows || []).find((w) => !isFiveHourWindow(w) && typeof w.remaining_percent === "number" && w.remaining_percent > 0 && w.remaining_percent <= 15);
    const riskT = (trajsBySub.get(s.id) || []).find((t) => t.wall_status === "risk" && typeof t.remaining_percent === "number" && t.remaining_percent <= 35);
    if (lowWin) {
      risks.push(`${tag} : ${Math.round(lowWin.remaining_percent)} %`);
    } else if (riskT) {
      risks.push(`${tag} : ${Math.round(riskT.remaining_percent)} %`);
    }
  }
  const parts = [];
  if (shortLimits.length) parts.push(`${en ? "5-hour quota" : "Quota de 5 h"} : ${shortLimits.join(", ")}`);
  if (risks.length) parts.push(`${lang === "en" ? "Wall risk" : "Risque de mur"} : ${risks.join(", ")}`);
  if (exhausted.length) parts.push(`${exhausted.length} ${lang === "en" ? "exhausted (auto-paused)" : (exhausted.length > 1 ? "comptes épuisés en pause auto" : "compte épuisé en pause auto")} (${exhausted.join(", ")})`);
  if (disconnected.length) parts.push(`${disconnected.length} ${lang === "en" ? "to sign in" : "à connecter"} (${disconnected.join(", ")})`);
  if (!parts.length) return "";
  return `<div class="u-alert-band">${bandeauBlocageHtml({
    titre: lang === "en" ? "To watch right now" : "À surveiller maintenant",
    motif: parts.join(" · "),
    bloquant: false,
  })}</div>`;
}

function renderMachineCell(machineId, engine, cell, lang) {
  if (!cell) return `<td class="u-muted">-</td>`;
  if (cell.status === "offline") return `<td class="u-muted">${lang === "en" ? "Waiting" : "En attente"}</td>`;
  const clickAttr = cell.connection_id ? ` class="u-mcell" data-mcell-machine="${esc(machineId)}" data-mcell-engine="${esc(engine)}" title="${lang === "en" ? "Click to connect or switch" : "Cliquer pour connecter ou changer le compte"}"` : "";
  if (!cell.account) {
    const lbl = cell.connection_id ? (lang === "en" ? "+ Connect" : "+ Connecter") : (cell.summary || "-");
    return `<td${clickAttr}><span class="${cell.connection_id ? "u-madd" : "u-muted"}">${esc(lbl)}</span></td>`;
  }
  const toneCls = cell.tone === "danger" ? "is-err" : (cell.tone === "warn" ? "is-warn" : (cell.tone === "ok" ? "is-ok" : "is-mut"));
  const subParts = [];
  if (cell.summary) subParts.push(esc(cell.summary));
  if (cell.extra) subParts.push(esc(cell.extra));
  const subHtml = subParts.length ? `<div class="u-csub">${subParts.join(" · ")}</div>` : "";
  return `<td${clickAttr}><div class="u-cell"><span class="u-mpill ${toneCls}"><span class="dot ${toneCls === "is-err" ? "err" : (toneCls === "is-warn" ? "warn" : (toneCls === "is-ok" ? "ok" : "off"))}"></span><span>${esc(cell.account)}</span></span>${subHtml}</div></td>`;
}

function loadPinnedProviders() {
  try {
    const raw = localStorage.getItem("bridget_usage_pinned_providers");
    if (!raw) return null;
    const arr = JSON.parse(raw);
    if (Array.isArray(arr)) return new Set(arr.map(String));
  } catch {}
  return null;
}

function savePinnedProviders(set) {
  try {
    localStorage.setItem("bridget_usage_pinned_providers", JSON.stringify(Array.from(set)));
  } catch {}
}

const trajState = {
  win: "7j",
  showIdeal: true,
  collapsed: (() => {
    try { return localStorage.getItem("bridget_usage_traj_collapsed") === "1"; } catch { return false; }
  })(),
  pinMode: (() => {
    try { return localStorage.getItem("bridget_usage_pin_mode") === "all" ? "all" : "pinned"; } catch { return "pinned"; }
  })(),
  pinnedProviders: loadPinnedProviders(),
  agPool: (() => {
    try { return localStorage.getItem("bridget_usage_ag_pool") === "gemini" ? "gemini" : "3p"; } catch { return "3p"; }
  })(),
  // Par fournisseur : "all" ou Set<trajectoryKey>
  selectedByProvider: {},
};

function isProviderPinned(eng, allProviderIds) {
  if (trajState.pinnedProviders === null) return true;
  return trajState.pinnedProviders.has(eng);
}

function toggleProviderPin(eng, allProviderIds) {
  if (trajState.pinnedProviders === null) {
    trajState.pinnedProviders = new Set(allProviderIds);
  }
  if (trajState.pinnedProviders.has(eng)) {
    trajState.pinnedProviders.delete(eng);
  } else {
    trajState.pinnedProviders.add(eng);
  }
  savePinnedProviders(trajState.pinnedProviders);
}

function pinIconSvg() {
  return `<svg class="utraj-pin-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>`;
}

function renderPinButton(eng, pinned, lang, withLabel) {
  const title = pinned
    ? (lang === "en" ? "Unpin provider chart" : "Désépingler ce fournisseur")
    : (lang === "en" ? "Pin provider chart" : "Épingler ce fournisseur");
  const label = withLabel
    ? `<span>${pinned ? (lang === "en" ? "Pinned" : "Épinglé") : (lang === "en" ? "Pin" : "Épingler")}</span>`
    : "";
  return `<button class="utraj-pin-btn${pinned ? " pinned" : ""}" type="button" data-pin-prov="${esc(eng)}" aria-pressed="${pinned ? "true" : "false"}" aria-label="${esc(title)}" title="${esc(title)}">${pinIconSvg()}${label}</button>`;
}

function isLightTheme() {
  return document.documentElement.getAttribute("data-theme") === "light";
}

function fmtRate(v, lang) {
  const s = (Math.round((v || 0) * 10) / 10).toFixed(1);
  return lang === "en" ? s : s.replace(".", ",");
}

function fmtShortTime(epochSecs, lang) {
  try {
    return new Date(epochSecs * 1000).toLocaleString(lang === "en" ? "en-US" : "fr-FR", {
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function fmtDayLabel(epochSecs, is24, lang) {
  try {
    const d = new Date(epochSecs * 1000);
    if (is24) {
      return d.toLocaleTimeString(lang === "en" ? "en-US" : "fr-FR", { hour: "2-digit", minute: "2-digit" });
    }
    return d.toLocaleDateString(lang === "en" ? "en-US" : "fr-FR", { weekday: "short", day: "numeric" });
  } catch {
    return "";
  }
}

function trajColor(t, idx, light) {
  const darkPal = {
    claude: ["#d88d73", "#e2a78e"],
    codex_hit: ["#d87878", "#e49393"],
    codex: ["#59ad8a", "#7aa2d4", "#64b5b0"],
    ag_3p: ["#6c9be8", "#9c7ee8", "#80a8ee"],
    ag_gem: ["#d4ad5a", "#64b5b0", "#c9964e"],
    other: ["#9aa3b2", "#7aa2d4"],
  };
  const lightPal = {
    claude: ["#b65e40", "#9c4d32"],
    codex_hit: ["#a83c3c", "#8f2e2e"],
    codex: ["#267355", "#426da6", "#257d78"],
    ag_3p: ["#3655b3", "#6d48b8", "#2d68a8"],
    ag_gem: ["#9f6d14", "#257d78", "#8f5f12"],
    other: ["#5b6575", "#426da6"],
  };
  const pal = light ? lightPal : darkPal;
  if (t.engine === "claude") return pal.claude[idx % pal.claude.length];
  if (t.engine === "codex") {
    if (t.wall_status === "hit") return pal.codex_hit[idx % pal.codex_hit.length];
    return pal.codex[idx % pal.codex.length];
  }
  if (t.engine === "antigravity") {
    const wKey = `${t.window || ""} ${t.pool || ""} ${t.window_label || ""}`.toLowerCase();
    if (wKey.includes("gemini")) return pal.ag_gem[idx % pal.ag_gem.length];
    return pal.ag_3p[idx % pal.ag_3p.length];
  }
  return pal.other[idx % pal.other.length];
}

const SWATCH_CLS_BY_COLOR = Object.freeze({
  "#d88d73": "utraj-sw-claude-0", "#b65e40": "utraj-sw-claude-0",
  "#e2a78e": "utraj-sw-claude-1", "#9c4d32": "utraj-sw-claude-1",
  "#d87878": "utraj-sw-codex-hit-0", "#a83c3c": "utraj-sw-codex-hit-0",
  "#e49393": "utraj-sw-codex-hit-1", "#8f2e2e": "utraj-sw-codex-hit-1",
  "#59ad8a": "utraj-sw-codex-0", "#267355": "utraj-sw-codex-0",
  "#7aa2d4": "utraj-sw-codex-1", "#426da6": "utraj-sw-codex-1",
  "#64b5b0": "utraj-sw-codex-2", "#257d78": "utraj-sw-codex-2",
  "#6c9be8": "utraj-sw-ag3p-0", "#3655b3": "utraj-sw-ag3p-0",
  "#9c7ee8": "utraj-sw-ag3p-1", "#6d48b8": "utraj-sw-ag3p-1",
  "#80a8ee": "utraj-sw-ag3p-2", "#2d68a8": "utraj-sw-ag3p-2",
  "#d4ad5a": "utraj-sw-aggem-0", "#9f6d14": "utraj-sw-aggem-0",
  "#c9964e": "utraj-sw-aggem-2", "#8f5f12": "utraj-sw-aggem-2",
  "#9aa3b2": "utraj-sw-other-0", "#5b6575": "utraj-sw-other-0",
});

function swatchClassForColor(col) {
  return SWATCH_CLS_BY_COLOR[String(col || "").toLowerCase()] || "utraj-sw-accent";
}

function shortAccountHandle(label) {
  const s = String(label || "").trim();
  const at = s.indexOf("@");
  if (at > 0 && s.length > 22) {
    return `${s.slice(0, Math.min(at, 12))}@${s.slice(at + 1, at + 7)}`;
  }
  return s.length > 24 ? `${s.slice(0, 22)}...` : s;
}

function trajDisplayName(t) {
  const wLow = `${t.window || ""} ${t.pool || ""}`.toLowerCase();
  const eng = t.engine === "antigravity"
    ? (wLow.includes("gemini") ? "Gemini" : "AG Claude/GPT")
    : (t.engine === "claude" ? (wLow.includes("fable") || wLow.includes("overage_included") ? "Claude Fable" : "Claude") : (t.engine === "codex" ? "Codex" : t.engine));
  return `${eng} · ${shortAccountHandle(t.account_label)}`;
}

function trajPoolTag(t) {
  const w = `${t.window || ""} ${t.pool || ""} ${t.window_label || ""}`.toLowerCase();
  if (t.engine === "claude") return (w.includes("fable") || w.includes("overage_included")) ? "Fable (50 %)" : "Global 7j";
  if (t.engine !== "antigravity") return "";
  if (w.includes("gemini")) return "Gemini";
  if (w.includes("3p") || w.includes("claude") || w.includes("gpt")) return "Claude/GPT";
  if (String(t.window || "").toLowerCase() === "unknown" || String(t.window_label || "").toLowerCase() === "unknown") return "Limite (type non précisé)";
  return t.window_label || "";
}

function formatAccelBadge(t, lang) {
  if (t.wall_status === "hit") {
    return { text: lang === "en" ? "Wall hit" : "Mur atteint", tone: "err" };
  }
  if (typeof t.accel_ratio === "number") {
    if (t.accel_ratio >= 1.35) {
      const r = t.accel_ratio > 9.9 ? ">10" : fmtRate(t.accel_ratio, lang);
      return { text: `↗ x${r}`, tone: t.wall_status === "risk" ? "err" : "warn" };
    }
    if (t.accel_ratio <= 0.15) {
      return { text: lang === "en" ? "↘ paused" : "↘ en pause", tone: "ok" };
    }
    if (t.accel_ratio <= 0.75) {
      const pct = Math.max(1, Math.min(95, Math.round((1 - t.accel_ratio) * 100)));
      return { text: `↘ -${pct} %`, tone: "ok" };
    }
    return { text: lang === "en" ? "→ steady" : "→ stable", tone: t.wall_status === "risk" ? "warn" : "ok" };
  }
  if (typeof t.rate_recent_pct_per_h === "number") {
    if (t.rate_recent_pct_per_h >= 0.1) {
      const tone = t.wall_status === "risk" ? "err" : (t.wall_status === "warn" ? "warn" : "ok");
      return { text: `${fmtRate(t.rate_recent_pct_per_h, lang)} %/h`, tone };
    }
    return { text: lang === "en" ? "→ calm" : "→ calme", tone: "ok" };
  }
  return { text: lang === "en" ? "Collecting" : "En collecte", tone: "muted" };
}

function formatWallLine(t, now, lang) {
  if (t.wall_status === "hit") {
    if (t.resets_at && t.resets_at > now) {
      return `${lang === "en" ? "Next cycle" : "Prochain cycle"} ${fmtShortTime(t.resets_at, lang)}`;
    }
    return lang === "en" ? "100 % reached" : "Plafond 100 %";
  }
  if ((t.wall_status === "risk" || t.wall_status === "warn") && t.wall_eta_at) {
    const before = t.wall_before_reset_secs ? ` (-${formatDurShort(t.wall_before_reset_secs)})` : "";
    return `${lang === "en" ? "Wall" : "Mur"} ${fmtShortTime(t.wall_eta_at, lang)}${before}`;
  }
  if (typeof t.projected_at_reset_pct === "number") {
    return lang === "en"
      ? `Safe · ~${t.projected_at_reset_pct} % at cycle end`
      : `Sûr · ~${t.projected_at_reset_pct} % en fin de cycle`;
  }
  return `${t.used_percent} % ${lang === "en" ? "used" : "utilisé"}`;
}

function renderInlineSparklineSvg(t, color, now) {
  const W = 92, H = 28, padX = 3, padY = 4;
  const nowX = 64;
  const yOf = (p) => padY + (H - padY * 2) * (1 - Math.max(0, Math.min(100, p)) / 100);
  const dur = t.window_duration_secs || (7 * 86400);
  const pastStart = now - dur;
  const pts = (t.points || []).filter((p) => p[0] >= pastStart && p[0] <= now + 60);
  const mapped = pts.map(([ts, u]) => {
    const frac = Math.max(0, Math.min(1, (ts - pastStart) / dur));
    return [padX + frac * (nowX - padX), yOf(u)];
  });
  const curY = yOf(t.used_percent);
  if (!mapped.length) mapped.push([nowX, curY]);
  const d = mapped.length >= 2
    ? mapped.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")
    : "";
  // Pont discret entre debut de cycle et premier point reel si historique partiel
  let bridge = "";
  if (t.cycle_start_at && pts.length && pts[0][0] > t.cycle_start_at + 3600) {
    const bx = padX + Math.max(0, Math.min(1, (t.cycle_start_at - pastStart) / dur)) * (nowX - padX);
    bridge = `<line x1="${bx.toFixed(1)}" y1="${yOf(0).toFixed(1)}" x2="${mapped[0][0].toFixed(1)}" y2="${mapped[0][1].toFixed(1)}" stroke="${color}" stroke-width="1.2" stroke-dasharray="2 2" opacity="0.35"/>`;
  }
  // Projection jusqu'au bord droit
  let endX = W - padX;
  let endY = curY;
  let hitDot = "";
  if (t.wall_status === "hit") {
    endY = yOf(100);
    hitDot = `<circle cx="${nowX}" cy="${yOf(100)}" r="2.8" fill="var(--err-solid)"/>`;
  } else if ((t.wall_status === "risk" || t.wall_status === "warn") && t.wall_eta_at) {
    const hWall = Math.max(0.5, (t.wall_eta_at - now) / 3600);
    const hMax = Math.max(24, t.resets_at ? Math.min(72, (t.resets_at - now) / 3600) : 48);
    endX = nowX + Math.max(0.18, Math.min(1, hWall / hMax)) * (W - padX - nowX);
    endY = yOf(100);
    hitDot = `<circle cx="${endX.toFixed(1)}" cy="${yOf(100).toFixed(1)}" r="2.8" fill="${t.wall_status === "risk" ? "var(--err-solid)" : "var(--warn-solid)"}"/>`;
  } else if (typeof t.projected_at_reset_pct === "number") {
    endY = yOf(t.projected_at_reset_pct);
  }
  return `<svg class="u-spark-svg" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    <line x1="${padX}" y1="${yOf(100)}" x2="${W - padX}" y2="${yOf(100)}" stroke="${t.wall_status === "safe" ? "var(--grid-line)" : "var(--err-border)"}" stroke-dasharray="3 2"/>
    <line x1="${nowX}" y1="${padY}" x2="${nowX}" y2="${H - padY}" stroke="var(--grid-line)"/>
    ${bridge}
    ${d ? `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>` : ""}
    <line x1="${nowX}" y1="${curY.toFixed(1)}" x2="${endX.toFixed(1)}" y2="${endY.toFixed(1)}" stroke="${color}" stroke-width="1.5" stroke-dasharray="3 2" opacity="0.85"/>
    <circle cx="${nowX}" cy="${curY.toFixed(1)}" r="2.4" fill="${color}"/>
    ${hitDot}
  </svg>`;
}

function providerTitle(eng) {
  if (eng === "claude") return "Claude";
  if (eng === "codex") return "Codex";
  if (eng === "antigravity") return "Antigravity";
  if (eng === "cursor") return "Cursor";
  if (eng === "glm") return "GLM";
  return eng ? eng.charAt(0).toUpperCase() + eng.slice(1) : "Fournisseur";
}

function isGeminiTrajectory(t) {
  const k = `${t.window || ""} ${t.pool || ""} ${t.window_label || ""}`.toLowerCase();
  return k.includes("gemini");
}

function shortChipAccount(t, siblings) {
  const raw = String(t.account_label || t.subscription_id || "").trim();
  const at = raw.indexOf("@");
  if (at > 0) {
    const local = raw.slice(0, at);
    const dom = raw.slice(at + 1).split(".")[0] || "";
    const dupLocal = siblings.filter((o) => String(o.account_label || "").startsWith(`${local}@`)).length > 1;
    if (dupLocal && dom) return dom.slice(0, 12);
    return local.slice(0, 14);
  }
  return raw.slice(0, 14);
}

function renderCardVelocityBars(t) {
  const slots = t.vel_24h || [];
  const W = 146, H = 26, pL = 2, pR = 2, pT = 3, pB = 2;
  const sus = typeof t.sustainable_rate_pct_per_h === "number" ? t.sustainable_rate_pct_per_h : 0;
  const vals = slots.map((v) => (typeof v === "number" ? v : 0));
  const maxV = Math.max(sus * 1.35, ...vals, 0.5);
  const yV = (v) => pT + (H - pT - pB) * (1 - Math.min(maxV, v) / maxV);
  const bw = (W - pL - pR) / Math.max(1, slots.length);
  const bars = slots.map((v, i) => {
    const x = pL + i * bw + 1.5;
    const w = Math.max(3, bw - 3);
    if (v === null || v === undefined) {
      return `<rect x="${x.toFixed(1)}" y="${(H - pB - 2).toFixed(1)}" width="${w.toFixed(1)}" height="2" rx="1" fill="var(--border)"/>`;
    }
    const y = yV(v);
    const h = Math.max(2, H - pB - y);
    const fill = sus > 0 && v > sus * 1.4
      ? "var(--err-solid)"
      : (sus > 0 && v > sus ? "var(--warn-solid)" : "var(--ok-solid)");
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="1.5" fill="${fill}" opacity="0.9"/>`;
  }).join("");
  const susLine = sus > 0
    ? `<line x1="${pL}" y1="${yV(sus).toFixed(1)}" x2="${W - pR}" y2="${yV(sus).toFixed(1)}" stroke="var(--warn)" stroke-width="1.2" stroke-dasharray="3 2"/>`
    : "";
  return `<svg class="utraj-vel-svg" viewBox="0 0 ${W} ${H}" aria-hidden="true">${bars}${susLine}</svg>`;
}

function buildProviderGroups(trajs, providerTotals) {
  const byEng = new Map();
  for (const t of trajs) {
    const arr = byEng.get(t.engine) || [];
    arr.push(t);
    byEng.set(t.engine, arr);
  }
  const order = ["claude", "codex", "antigravity", "cursor", "glm"];
  const engines = Array.from(byEng.keys()).sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });
  return engines.map((eng) => {
    const allForEng = byEng.get(eng) || [];
    const hasAgPools = eng === "antigravity"
      && allForEng.some((t) => isGeminiTrajectory(t))
      && allForEng.some((t) => !isGeminiTrajectory(t));
    const poolItems = hasAgPools
      ? allForEng.filter((t) => (trajState.agPool === "gemini" ? isGeminiTrajectory(t) : !isGeminiTrajectory(t)))
      : allForEng;
    const tot = (providerTotals || []).find((pt) => pt.engine === eng);
    const capTxt = tot ? `${tot.remaining_sum} % / ${tot.capacity_max} %` : `${poolItems.length}`;
    return { engine: eng, title: providerTitle(eng), hasAgPools, allForEng, items: poolItems, capTxt };
  });
}

function activeItemsForProvider(group) {
  const sel = trajState.selectedByProvider[group.engine];
  if (!sel || sel === "all") return group.items;
  const hit = group.items.filter((t) => sel.has(t.key));
  return hit.length ? hit : group.items;
}

function isProviderAllSelected(group) {
  const sel = trajState.selectedByProvider[group.engine];
  if (!sel || sel === "all") return true;
  return group.items.every((t) => sel.has(t.key));
}

function toggleProviderAccount(engine, key, items) {
  if (items.length <= 1) return;
  const cur = trajState.selectedByProvider[engine];
  if (!cur || cur === "all") {
    trajState.selectedByProvider[engine] = new Set([key]);
  } else {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    if (next.size === 0 || next.size >= items.length) {
      trajState.selectedByProvider[engine] = "all";
    } else {
      trajState.selectedByProvider[engine] = next;
    }
  }
}

function renderSingleProviderCard(group, allProviderIds, colorByKey, now, lang) {
  const items = group.items;
  const activeList = activeItemsForProvider(group);
  const single = activeList.length === 1 ? activeList[0] : null;
  const allOn = isProviderAllSelected(group);
  const pinned = isProviderPinned(group.engine, allProviderIds);

  const hasRisk = activeList.some((t) => t.wall_status === "risk");
  const hasWarn = activeList.some((t) => t.wall_status === "warn");
  const hasHit = activeList.some((t) => t.wall_status === "hit");
  const toneCls = hasRisk ? "tone-err" : (hasWarn || hasHit ? "tone-warn" : "");

  const poolSwitch = group.hasAgPools
    ? `<div class="utraj-pool-seg" role="group" aria-label="Pool Antigravity">
        <button type="button" class="utraj-pool-btn${trajState.agPool === "3p" ? " active" : ""}" data-traj-ag-pool="3p">Claude/GPT</button>
        <button type="button" class="utraj-pool-btn${trajState.agPool === "gemini" ? " active" : ""}" data-traj-ag-pool="gemini">Gemini</button>
      </div>`
    : `<span class="utraj-pc-cap">${esc(group.capTxt)}</span>`;

  const accBar = items.length > 1
    ? `<div class="utraj-acc-bar" role="toolbar" aria-label="${esc(group.title)}">
        <button type="button" class="utraj-acc-chip all-chip${allOn ? " active" : ""}" data-prov-all="${esc(group.engine)}">${lang === "en" ? "All" : "Tous"} (${items.length})</button>
        ${(() => {
          const seenLbl = new Map();
          return items.map((t) => {
            const on = !allOn && trajState.selectedByProvider[group.engine] instanceof Set && trajState.selectedByProvider[group.engine].has(t.key);
            const swCls = swatchClassForColor(colorByKey.get(t.key));
            const baseName = shortChipAccount(t, items);
            const sameName = items.filter((x) => shortChipAccount(x, items) === baseName).length > 1;
            const pTag = sameName ? trajPoolTag(t) : "";
            let lbl = `${baseName}${pTag ? ` · ${pTag}` : ""} (${t.used_percent} %)`;
            const n = (seenLbl.get(lbl) || 0) + 1;
            seenLbl.set(lbl, n);
            if (n > 1) lbl = `${baseName}${pTag ? ` · ${pTag}` : ""} #${n} (${t.used_percent} %)`;
            return `<button type="button" class="utraj-acc-chip${on ? " active" : ""}" data-prov-acc="${esc(group.engine)}|${esc(t.key)}"><span class="utraj-swatch ${swCls}"></span><span>${esc(lbl)}</span></button>`;
          }).join("");
        })()}
      </div>`
    : `<div class="utraj-acc-bar">
        <span class="utraj-acc-static"><span class="utraj-swatch ${swatchClassForColor(colorByKey.get(items[0].key))}"></span><span>${esc(items[0].account_label)} (${items[0].used_percent} %)</span></span>
      </div>`;

  // SVG par fournisseur (380x158, etiquette Maintenant en haut pour zero chevauchement)
  const W = 380, H = 158, pL = 34, pR = 12, pT = 18, pB = 22;
  const plotW = W - pL - pR;
  const plotH = H - pT - pB;
  const is24 = trajState.win === "24h";
  let pastSecs = is24 ? 24 * 3600 : 7 * 86400;
  let pastStart = now - pastSecs;
  let horizonHours = is24 ? 12 : 36;
  let rightIsReset = false;
  let isShortCycle = false;
  let nowFrac = 0.62;

  const hasValidCycle = Boolean(
    single && single.cycle_start_at && single.resets_at
    && single.resets_at > now && single.cycle_start_at < now
  );
  if (hasValidCycle) {
    const cycleDur = single.resets_at - single.cycle_start_at;
    const hrsToReset = (single.resets_at - now) / 3600;
    isShortCycle = cycleDur <= 24 * 3600;
    if (!is24 && cycleDur <= 8 * 86400) {
      // Cycle complet (ex. 7j ou 5h) : axe X exactement cale de cycle_start_at a resets_at.
      pastStart = single.cycle_start_at;
      pastSecs = Math.max(60, now - pastStart);
      horizonHours = Math.max(0.25, hrsToReset);
      rightIsReset = true;
      nowFrac = Math.max(0.14, Math.min(0.86, (now - pastStart) / cycleDur));
    } else if (is24 && isShortCycle) {
      pastStart = single.cycle_start_at;
      pastSecs = Math.max(60, now - pastStart);
      horizonHours = Math.max(0.25, hrsToReset);
      rightIsReset = true;
      nowFrac = Math.max(0.14, Math.min(0.86, (now - pastStart) / cycleDur));
    } else {
      // Cycle long (ex. Cursor 30j) ou fenetre 24h sur cycle 7j : bornes honnetes sans decalage.
      const maxPast = is24 ? 24 * 3600 : 7 * 86400;
      pastStart = Math.max(single.cycle_start_at, now - maxPast);
      pastSecs = Math.max(60, now - pastStart);
      const maxFutH = is24 ? 24 : 168;
      horizonHours = Math.max(1, Math.min(maxFutH, hrsToReset));
      rightIsReset = hrsToReset <= maxFutH + 0.5;
      nowFrac = Math.max(0.32, Math.min(0.68, pastSecs / (pastSecs + horizonHours * 3600)));
    }
  } else {
    const resets = activeList.filter((t) => t.resets_at && t.resets_at > now).map((t) => (t.resets_at - now) / 3600);
    if (resets.length) {
      const capH = is24 ? 24 : 72;
      horizonHours = Math.max(6, Math.min(capH, Math.ceil(Math.min(...resets))));
    }
    nowFrac = Math.max(0.45, Math.min(0.68, pastSecs / (pastSecs + horizonHours * 3600)));
  }
  const nowX = pL + plotW * nowFrac;
  const futW = pL + plotW - nowX;
  const endX = pL + plotW;
  const yOf = (p) => pT + plotH * (1 - Math.max(0, Math.min(100, p)) / 100);
  const xPastTs = (ts) => pL + Math.max(0, Math.min(1, (ts - pastStart) / pastSecs)) * (nowX - pL);
  const xFutHrs = (hrs) => nowX + Math.max(0, Math.min(1, hrs / horizonHours)) * futW;

  let svg = `<rect x="${nowX.toFixed(1)}" y="${pT}" width="${futW.toFixed(1)}" height="${plotH}" fill="var(--future-shade)"/>`;
  svg += `<rect x="${pL}" y="${yOf(100)}" width="${plotW}" height="${yOf(92) - yOf(100)}" fill="var(--wall-band)"/>`;
  svg += `<line x1="${pL}" y1="${yOf(100)}" x2="${endX}" y2="${yOf(100)}" stroke="${hasRisk || hasWarn || hasHit ? "var(--err-solid)" : "var(--grid-line)"}" stroke-dasharray="4 3"/>`;
  svg += `<line x1="${pL}" y1="${yOf(50)}" x2="${endX}" y2="${yOf(50)}" stroke="var(--grid-line)"/>`;
  svg += `<line x1="${pL}" y1="${yOf(0)}" x2="${endX}" y2="${yOf(0)}" stroke="var(--grid-line)"/>`;

  if (trajState.showIdeal) {
    let x0 = pL, y0 = yOf(0), x1 = endX, y1 = yOf(100);
    if (single && single.cycle_start_at && single.resets_at && single.resets_at > single.cycle_start_at) {
      const cs = single.cycle_start_at, rst = single.resets_at, dur = rst - cs;
      if (cs < pastStart) {
        x0 = pL;
        y0 = yOf(((pastStart - cs) / dur) * 100);
      } else {
        x0 = xPastTs(cs);
        y0 = yOf(0);
      }
      const hrsR = (rst - now) / 3600;
      if (hrsR <= horizonHours) {
        x1 = xFutHrs(hrsR);
        y1 = yOf(100);
      } else {
        x1 = endX;
        y1 = yOf(((now + horizonHours * 3600 - cs) / dur) * 100);
      }
    }
    svg += `<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" stroke="var(--muted)" stroke-width="1.15" stroke-dasharray="3 4" opacity="0.65"/>`;
  }
  svg += `<line x1="${nowX.toFixed(1)}" y1="${pT - 2}" x2="${nowX.toFixed(1)}" y2="${pT + plotH}" stroke="var(--text)" opacity="0.6"/>`;

  activeList.forEach((t) => {
    const col = colorByKey.get(t.key) || "var(--accent)";
    const visPts = (t.points || []).filter(([ts]) => ts >= pastStart && ts <= now + 60);
    const mapped = visPts.map(([ts, u]) => [xPastTs(ts), yOf(u)]);
    const curY = yOf(t.used_percent);
    if (!mapped.length) mapped.push([nowX, curY]);

    // Pont discret entre debut de cycle et premier point reel si historique partiel
    if (t.cycle_start_at && visPts.length && visPts[0][0] > Math.max(pastStart, t.cycle_start_at) + 3600) {
      const bx = xPastTs(Math.max(pastStart, t.cycle_start_at));
      const by = t.cycle_start_at >= pastStart ? yOf(0) : yOf(Math.max(0, t.used_percent * 0.25));
      svg += `<line x1="${bx.toFixed(1)}" y1="${by.toFixed(1)}" x2="${mapped[0][0].toFixed(1)}" y2="${mapped[0][1].toFixed(1)}" stroke="${col}" stroke-width="1.2" stroke-dasharray="2 3" opacity="0.38"/>`;
    }

    if (mapped.length >= 2) {
      const d = mapped.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
      if (single) {
        svg += `<path d="${d} L${mapped[mapped.length - 1][0].toFixed(1)},${yOf(0)} L${mapped[0][0].toFixed(1)},${yOf(0)} Z" fill="${col}" fill-opacity="0.13"/>`;
      }
      svg += `<path d="${d}" fill="none" stroke="${col}" stroke-width="${single ? 2.4 : 2.0}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }

    // Projection future
    const curU = t.used_percent;
    const rFast = typeof t.rate_recent_pct_per_h === "number" ? t.rate_recent_pct_per_h : (t.rate_avg_pct_per_h || 0);
    const rSlow = typeof t.rate_avg_pct_per_h === "number" ? t.rate_avg_pct_per_h : rFast;
    const projEnd = (rate) => {
      if (curU >= 100) return [endX, yOf(100)];
      if (rate <= 0.005) return [endX, yOf(curU)];
      const hrsTo100 = (100 - curU) / rate;
      if (hrsTo100 <= horizonHours) return [xFutHrs(hrsTo100), yOf(100)];
      return [endX, yOf(curU + rate * horizonHours)];
    };
    const pFast = projEnd(rFast);
    const pSlow = projEnd(rSlow);

    if (single) {
      svg += `<path d="M${nowX.toFixed(1)},${curY.toFixed(1)} L${pFast[0].toFixed(1)},${pFast[1].toFixed(1)} L${pSlow[0].toFixed(1)},${pSlow[1].toFixed(1)} Z" fill="${col}" fill-opacity="0.14"/>`;
      svg += `<line x1="${nowX.toFixed(1)}" y1="${curY.toFixed(1)}" x2="${pSlow[0].toFixed(1)}" y2="${pSlow[1].toFixed(1)}" stroke="${col}" stroke-width="1.2" stroke-dasharray="2 3" opacity="0.6"/>`;
    }
    svg += `<line x1="${nowX.toFixed(1)}" y1="${curY.toFixed(1)}" x2="${pFast[0].toFixed(1)}" y2="${pFast[1].toFixed(1)}" stroke="${col}" stroke-width="${single ? 2.1 : 1.75}" stroke-dasharray="5 3" opacity="0.92"/>`;

    if ((t.wall_status === "risk" || t.wall_status === "warn") && t.wall_eta_at) {
      const hrsW = (t.wall_eta_at - now) / 3600;
      if (hrsW > 0 && hrsW <= horizonHours) {
        svg += `<circle cx="${xFutHrs(hrsW).toFixed(1)}" cy="${yOf(100)}" r="3.8" fill="${t.wall_status === "risk" ? "var(--err-solid)" : "var(--warn-solid)"}" stroke="var(--surface)" stroke-width="1.5"/>`;
      }
    }
    svg += `<circle cx="${nowX.toFixed(1)}" cy="${curY.toFixed(1)}" r="3.5" fill="${col}" stroke="var(--surface)" stroke-width="1.5"/>`;
  });

  const fmtAxisTime = (ts) => new Date(ts * 1000).toLocaleTimeString(lang === "en" ? "en-GB" : "fr-FR", { hour: "2-digit", minute: "2-digit" });
  const leftLbl = isShortCycle
    ? fmtAxisTime(pastStart)
    : (is24 ? "-24 h" : fmtDayLabel(pastStart, false, lang));
  const rightLbl = rightIsReset && single && single.resets_at
    ? `${lang === "en" ? "Next cycle" : "Prochain cycle"} ${isShortCycle ? fmtAxisTime(single.resets_at) : fmtDayLabel(single.resets_at, false, lang)}`
    : (horizonHours >= 48 && Math.round(horizonHours) % 24 === 0
      ? `+${Math.round(horizonHours / 24)}${lang === "en" ? "d" : "j"}`
      : `+${Math.round(horizonHours)}h`);
  svg += `<text x="${pL - 6}" y="${yOf(100) + 3}" text-anchor="end" font-size="9.5" font-weight="650" fill="${hasRisk || hasWarn || hasHit ? "var(--err)" : "var(--muted)"}">100%</text>`;
  svg += `<text x="${pL - 6}" y="${yOf(50) + 3}" text-anchor="end" font-size="9.5" fill="var(--muted)">50%</text>`;
  svg += `<text x="${pL - 6}" y="${yOf(0) + 3}" text-anchor="end" font-size="9.5" fill="var(--muted)">0%</text>`;
  const nowLblX = Math.max(pL + 28, Math.min(endX - 28, nowX));
  svg += `<text x="${nowLblX.toFixed(1)}" y="11" text-anchor="middle" font-size="9.5" font-weight="650" fill="var(--text)">${lang === "en" ? "Now" : "Maintenant"}</text>`;
  svg += `<text x="${pL}" y="${H - 6}" font-size="9.5" fill="var(--muted)">${esc(leftLbl)}</text>`;
  svg += `<text x="${endX}" y="${H - 6}" text-anchor="end" font-size="9.5" fill="var(--muted)">${esc(rightLbl)}</text>`;
  svg += `<line class="utraj-pc-hline" x1="${nowX.toFixed(1)}" y1="${pT}" x2="${nowX.toFixed(1)}" y2="${pT + plotH}" stroke="var(--accent)" stroke-width="1.1" stroke-dasharray="3 3" visibility="hidden"/>`;
  svg += `<rect class="utraj-pc-catch" x="${pL}" y="${pT}" width="${plotW}" height="${plotH}" fill="transparent"/>`;

  let footHtml = "";
  if (single) {
    const accel = formatAccelBadge(single, lang);
    const wall = formatWallLine(single, now, lang);
    const wTone = single.wall_status === "risk" || single.wall_status === "hit" ? "err" : (single.wall_status === "warn" ? "warn" : "ok");
    const recTxt = typeof single.rate_recent_pct_per_h === "number" ? `${fmtRate(single.rate_recent_pct_per_h, lang)} %/h` : "-";
    const maxTxt = typeof single.sustainable_rate_pct_per_h === "number" && single.sustainable_rate_pct_per_h > 0
      ? ` (max ${fmtRate(single.sustainable_rate_pct_per_h, lang)})`
      : "";
    footHtml = `<div class="utraj-pc-foot">
      <div class="utraj-pc-line">
        <span class="u-${wTone}">${esc(wall)}</span>
        <span class="u-${accel.tone}">${esc(accel.text)}</span>
      </div>
      <div class="utraj-vel-strip">
        <span class="utraj-vel-lbl">${lang === "en" ? "24h pace" : "Vitesse 24 h"} : ${esc(recTxt)}${esc(maxTxt)}</span>
        ${renderCardVelocityBars(single)}
      </div>
    </div>`;
  } else {
    footHtml = `<div class="utraj-pc-foot">${activeList.map((t) => {
      const swCls = swatchClassForColor(colorByKey.get(t.key));
      const accel = formatAccelBadge(t, lang);
      const wall = formatWallLine(t, now, lang);
      return `<div class="utraj-pc-line">
        <span class="u-flex-row-center-5"><span class="utraj-swatch ${swCls}"></span><strong>${esc(shortChipAccount(t, items))}</strong> <span class="u-muted">${t.used_percent} %</span></span>
        <span class="u-${accel.tone}">${esc(accel.text)} · ${esc(wall)}</span>
      </div>`;
    }).join("")}</div>`;
  }

  const meta = { engine: group.engine, W, pL, plotW, nowX, futW, pastStart, pastSecs, horizonHours };
  return `<article class="utraj-prov-card ${toneCls}" data-prov-card="${esc(group.engine)}" data-prov-meta='${esc(JSON.stringify(meta))}'>
    <div class="utraj-pc-top">
      <div class="utraj-pc-title-grp">${vendorLogoSvg(group.engine, 15)}<h4 class="utraj-pc-title">${esc(group.title)}</h4></div>
      <div class="utraj-pc-right">
        ${poolSwitch}
        ${renderPinButton(group.engine, pinned, lang, false)}
      </div>
    </div>
    ${accBar}
    <div class="utraj-stage" data-stage-prov="${esc(group.engine)}">
      <svg class="utraj-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(group.title)}">${svg}</svg>
      <div class="utraj-tt" data-tt-prov="${esc(group.engine)}"></div>
    </div>
    ${footHtml}
  </article>`;
}

function renderTrajectorySection(groups, allProviderIds, colorByKey, now, lang, activeFilter) {
  if (!groups.length) return "";
  const allVisibleGroups = activeFilter === "all"
    ? groups
    : groups.filter((g) => (activeFilter === "other" ? (g.engine === "cursor" || g.engine === "glm") : g.engine === activeFilter));
  if (!allVisibleGroups.length) return "";

  const pinnedGroups = allVisibleGroups.filter((g) => isProviderPinned(g.engine, allProviderIds));
  const displayedGroups = (activeFilter !== "all" || trajState.pinMode === "all")
    ? allVisibleGroups
    : pinnedGroups;

  const urgentCount = allVisibleGroups.reduce((acc, g) => acc + g.items.filter((t) => t.wall_status === "risk" || t.wall_status === "warn").length, 0);
  const hitCount = allVisibleGroups.reduce((acc, g) => acc + g.items.filter((t) => t.wall_status === "hit").length, 0);
  let badgeHtml = `<span class="pill ok">${lang === "en" ? "No wall projected" : "Aucun mur prévu"}</span>`;
  if (urgentCount > 0) {
    badgeHtml = `<span class="pill err">${urgentCount} ${lang === "en" ? (urgentCount > 1 ? "limits before cycle end" : "limit before cycle end") : (urgentCount > 1 ? "plafonds avant la fin du cycle" : "plafond avant la fin du cycle")}</span>`;
  } else if (hitCount > 0) {
    badgeHtml = `<span class="pill warn">${hitCount} ${lang === "en" ? "at 100 % wall" : "au mur 100 %"}</span>`;
  }

  const pinnedLabel = pinnedGroups.length > 0
    ? `${lang === "en" ? "Pinned" : "Épinglés"} (${pinnedGroups.length})`
    : (lang === "en" ? "Pinned" : "Épinglés");
  const allLabel = `${lang === "en" ? "All" : "Tous"} (${allVisibleGroups.length})`;
  const pinToggleHtml = activeFilter === "all"
    ? `<button class="utraj-btn${trajState.pinMode === "pinned" ? " active" : ""}" type="button" data-traj-pin-mode="pinned">${esc(pinnedLabel)}</button>
       <button class="utraj-btn${trajState.pinMode === "all" ? " active" : ""}" type="button" data-traj-pin-mode="all">${esc(allLabel)}</button>`
    : "";

  const headerHtml = `<div class="utraj-head">
    <div class="utraj-head-l">
      <h3 class="utraj-title">${lang === "en" ? "Trajectories by provider" : "Trajectoires par fournisseur"}</h3>
      ${badgeHtml}
    </div>
    <div class="utraj-ctrl" role="toolbar" aria-label="${lang === "en" ? "Chart controls" : "Contrôles des trajectoires"}">
      ${pinToggleHtml}
      <button class="utraj-btn${trajState.win === "7j" ? " active" : ""}" type="button" data-traj-win="7j">${lang === "en" ? "7 days" : "7 jours"}</button>
      <button class="utraj-btn${trajState.win === "24h" ? " active" : ""}" type="button" data-traj-win="24h">${lang === "en" ? "24 hours" : "24 heures"}</button>
      <button class="utraj-btn${trajState.showIdeal ? " active" : ""}" type="button" id="trajIdealBtn" aria-pressed="${trajState.showIdeal ? "true" : "false"}">${lang === "en" ? "Ideal pace" : "Rythme idéal"}</button>
      <button class="utraj-btn" type="button" id="trajCollapseBtn" aria-expanded="${trajState.collapsed ? "false" : "true"}">${trajState.collapsed ? (lang === "en" ? "Expand ▾" : "Déplier ▾") : (lang === "en" ? "Fold ▾" : "Replier ▾")}</button>
    </div>
  </div>`;

  if (trajState.collapsed) {
    return `<section class="utraj-card" id="usageTrajCard">${headerHtml}</section>`;
  }

  let bodyHtml = "";
  if (!displayedGroups.length) {
    bodyHtml = `<div class="utraj-empty">
      <span>${lang === "en" ? "No provider is pinned yet. Pin a provider below or view all providers." : "Aucun fournisseur n'est épinglé. Épinglez un fournisseur dans la liste ci-dessous ou affichez tous les fournisseurs."}</span>
      <button class="utraj-btn" type="button" data-traj-pin-mode="all">${lang === "en" ? "Show all providers" : "Voir tous les fournisseurs"}</button>
    </div>`;
  } else {
    const colCls = displayedGroups.length === 1 ? "cols-1" : ((displayedGroups.length === 2 || displayedGroups.length === 4) ? "cols-2" : "");
    const legendHtml = `<div class="utraj-legend" aria-label="${lang === "en" ? "Chart legend" : "Légende des courbes"}">
      <span class="utraj-leg-item"><span class="utraj-leg-line solid"></span>${lang === "en" ? "Measured" : "Mesuré"}</span>
      <span class="utraj-leg-item"><span class="utraj-leg-line dashed"></span>${lang === "en" ? "2h pace" : "Rythme 2 h"}</span>
      <span class="utraj-leg-item"><span class="utraj-leg-line dotted"></span>${lang === "en" ? "Cycle average" : "Moyenne cycle"}</span>
      <span class="utraj-leg-item"><span class="utraj-leg-line ideal"></span>${lang === "en" ? "Ideal pace" : "Rythme idéal"}</span>
      <span class="utraj-leg-item"><span class="utraj-leg-dot"></span>${lang === "en" ? "100 % wall" : "Mur 100 %"}</span>
    </div>`;
    bodyHtml = `<div class="utraj-prov-grid ${colCls}">${displayedGroups.map((g) => renderSingleProviderCard(g, allProviderIds, colorByKey, now, lang)).join("")}</div>${legendHtml}`;
  }

  return `<section class="utraj-card" id="usageTrajCard">${headerHtml}${bodyHtml}</section>`;
}

function wireProviderTrajectoriesHover(groups, colorByKey, now, lang) {
  for (const g of groups) {
    const card = document.querySelector(`[data-prov-card="${g.engine}"]`);
    if (!card) continue;
    const stage = card.querySelector(`[data-stage-prov="${g.engine}"]`);
    const svg = stage && stage.querySelector("svg");
    const catchR = stage && stage.querySelector(".utraj-pc-catch");
    const hLine = stage && stage.querySelector(".utraj-pc-hline");
    const tt = stage && stage.querySelector(`[data-tt-prov="${g.engine}"]`);
    if (!stage || !svg || !catchR || !hLine || !tt) continue;

    let meta;
    try { meta = JSON.parse(card.getAttribute("data-prov-meta") || "{}"); } catch { continue; }
    const { W, pL, plotW, nowX, futW, pastStart, pastSecs, horizonHours } = meta;
    const activeList = activeItemsForProvider(g);

    catchR.onmousemove = (e) => {
      let rawSx = 0;
      if (typeof svg.createSVGPoint === "function" && typeof svg.getScreenCTM === "function") {
        const ctm = svg.getScreenCTM();
        if (ctm && typeof ctm.inverse === "function") {
          const pt = svg.createSVGPoint();
          pt.x = e.clientX;
          pt.y = 0;
          rawSx = pt.matrixTransform(ctm.inverse()).x;
        }
      }
      if (!Number.isFinite(rawSx) || rawSx === 0) {
        const r = svg.getBoundingClientRect();
        rawSx = r.width ? ((e.clientX - r.left) / r.width) * W : pL;
      }
      const sx = Math.max(pL, Math.min(pL + plotW, rawSx));
      hLine.setAttribute("x1", sx.toFixed(1));
      hLine.setAttribute("x2", sx.toFixed(1));
      hLine.setAttribute("visibility", "visible");
      const inFut = sx > nowX;
      let headL = "";
      if (!inFut) {
        const frac = Math.max(0, Math.min(1, (sx - pL) / (nowX - pL)));
        headL = formatDateTime(Math.round(pastStart + frac * pastSecs), lang);
      } else {
        const hrs = ((sx - nowX) / futW) * horizonHours;
        headL = `+${fmtRate(hrs, lang)} h`;
      }
      const rows = activeList.map((t) => {
        const swCls = swatchClassForColor(colorByKey.get(t.key));
        let val = "-";
        if (!inFut) {
          const frac = Math.max(0, Math.min(1, (sx - pL) / (nowX - pL)));
          const targetTs = Math.round(pastStart + frac * pastSecs);
          const pts = t.points || [];
          if (pts.length) {
            let best = pts[0], bd = Math.abs(pts[0][0] - targetTs);
            for (const p of pts) { const d = Math.abs(p[0] - targetTs); if (d < bd) { best = p; bd = d; } }
            val = (bd > pastSecs * 0.25 && targetTs < pts[0][0]) ? "-" : `${best[1]} %`;
          }
        } else {
          const hrs = ((sx - nowX) / futW) * horizonHours;
          const rate = typeof t.rate_recent_pct_per_h === "number" ? t.rate_recent_pct_per_h : (t.rate_avg_pct_per_h || 0);
          const est = Math.min(100, Math.round(t.used_percent + rate * hrs));
          val = est >= 100 ? (lang === "en" ? "100 % (Wall)" : "100 % (Mur)") : `~${est} %`;
        }
        return `<div class="utraj-tt-row"><span class="utraj-tt-name"><span class="utraj-swatch ${swCls}"></span>${esc(shortChipAccount(t, g.items))}</span><span class="utraj-tt-val">${val}</span></div>`;
      }).join("");
      tt.innerHTML = `<div class="utraj-tt-head"><span>${esc(headL)}</span><span class="u-muted-fw500">${inFut ? "Projection" : (lang === "en" ? "Measured" : "Mesuré")}</span></div>${rows}`;
      tt.classList.toggle("dock-left", sx > W * 0.55);
      tt.classList.add("visible");
    };
    catchR.onmouseleave = () => {
      hLine.setAttribute("visibility", "hidden");
      tt.classList.remove("visible");
    };
  }
}

function safeKairnBase(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === "https:") return parsed.origin;
    if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

function fmtKairnTokens(n) {
  const v = Number(n || 0);
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)} M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)} k`;
  return String(Math.round(v));
}

function fmtKairnDur(secs) {
  const s = Math.max(0, Math.round(Number(secs || 0)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`;
  const h = Math.floor(m / 60), rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

function renderKairnCostsSection(kairnCostsData, lang) {
  if (!kairnCostsData || typeof kairnCostsData !== "object") return "";
  const items = Array.isArray(kairnCostsData.items) ? kairnCostsData.items : [];
  if (!kairnCostsData.kairn_configured && items.length === 0) return "";
  const winDays = Number(kairnCostsData.window_days || 90);
  const baseUrl = safeKairnBase(kairnCostsData.base_url);
  if (items.length === 0) {
    const isDegraded = Boolean(kairnCostsData.degraded);
    const summarySub = isDegraded
      ? (lang === "en" ? "Master metrics unavailable" : "Métriques maître indisponibles")
      : (lang === "en" ? "Waiting for first linked graph" : "En attente d'un premier graphe lié");
    const emptyMsg = isDegraded
      ? (lang === "en" ? "Could not read Kairn cost aggregates from the master daemon right now." : "Lecture temporairement impossible auprès du daemon maître Bridget.")
      : (lang === "en" ? "Costs will appear here automatically as soon as a Bridget graph or task carries a roadmap_ref." : "Les coûts apparaîtront ici automatiquement dès qu'un graphe ou une tâche Bridget portera une référence Kairn (roadmap_ref).");
    return `<details class="arb-tiers kairn-costs-section">
      <summary><span>${lang === "en" ? `Real cost by Kairn item (${winDays} days)` : `Coûts réels par lot Kairn (${winDays} jours)`}</span><span class="row-sub">${esc(summarySub)}</span></summary>
      <p class="row-sub kairn-costs-empty">${esc(emptyMsg)}</p>
    </details>`;
  }
  const totalUsd = items.reduce((acc, it) => acc + Number(it.estimated_api_equiv_usd || 0), 0);
  const rowsHtml = items.map((it) => {
    const proj = String(it.roadmap_project || "");
    const itemId = String(it.roadmap_item || "");
    const href = baseUrl && proj && itemId
      ? `${baseUrl}/#${encodeURIComponent(proj)}/graphe/${encodeURIComponent(itemId)}`
      : null;
    const itemCell = href
      ? `<a class="kairn-table-link mono" href="${esc(href)}" target="_blank" rel="noopener noreferrer">↗ ${esc(itemId)}</a>`
      : `<span class="mono">${esc(itemId)}</span>`;
    const usd = Number(it.estimated_api_equiv_usd || 0);
    const usdStr = usd > 0 ? `~$${usd.toFixed(usd >= 10 ? 2 : 3)}` : "$0";
    return `<tr>
      <td>${esc(proj || "-")}</td>
      <td>${itemCell}</td>
      <td>${Number(it.approved_steps || 0)}/${Number(it.steps || 0)}</td>
      <td>${Number(it.iterations || 0)}</td>
      <td class="mono">${esc(fmtKairnDur(it.duration_secs))}</td>
      <td class="mono">${esc(fmtKairnTokens(it.facturable_tokens))}</td>
      <td class="mono">${esc(usdStr)}</td>
    </tr>`;
  }).join("");
  return `<details class="arb-tiers kairn-costs-section" open>
    <summary><span>${lang === "en" ? `Real cost by Kairn item (${winDays} days)` : `Coûts réels par lot Kairn (${winDays} jours)`}</span><span class="row-sub">${items.length} ${lang === "en" ? "items" : (items.length > 1 ? "lots" : "lot")} · ~$${totalUsd.toFixed(2)}</span></summary>
    <table class="arb-tier-table">
      <thead><tr><th>${lang === "en" ? "Project" : "Projet"}</th><th>${lang === "en" ? "Kairn item" : "Lot Kairn"}</th><th>${lang === "en" ? "Steps (OK)" : "Étapes (OK)"}</th><th>${lang === "en" ? "Iters" : "Itér."}</th><th>${lang === "en" ? "Duration" : "Durée"}</th><th>${lang === "en" ? "Billable tok." : "Jetons fact."}</th><th>${lang === "en" ? "Est. USD" : "Coût ind."}</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  </details>`;
}

export function renderUsageView(ctx) {
  const {
    data, kairnCostsData, arbitrageData, statusData, instanceSettings, filter, refreshing, refreshingId, lang,
    usageTab, analyticsData, analyticsLoading, analyticsLoadedWindow, analyticsWindow, analyticsMachine,
    analyticsProvider, analyticsBreakdown,
    efficiencyData, efficiencyLoading, efficiencyStep, efficiencyProject,
    efficiencySimParams, efficiencySimResult, efficiencySimLoading,
    onUsageTab, onAnalyticsWindow, onAnalyticsMachine, onAnalyticsProvider, onAnalyticsBreakdown, onAnalyticsRetry,
    onEfficiencyStep, onEfficiencyProject, onEfficiencyRetry, onUpdateSimParams, onRunSimulation, onOpenIntrospection,
    onFilter, onRefresh, onManageAccount, onManageCell, onEditProfile,
    onModelTierChange, onTriggerReset, onAccountsSwitch, onPrepareFleet,
    onSaveHeadroomPolicy, onSimulateSteer,
  } = ctx;
  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");

  const activeTab = (usageTab === "cost" || usageTab === "tokens" || usageTab === "efficiency") ? usageTab : "limits";
  if (activeTab === "efficiency") {
    root.innerHTML = renderEfficiencyCockpitPanel({
      efficiencyData,
      efficiencyLoading,
      windowDays: analyticsWindow || 7,
      step: efficiencyStep || null,
      machineFilter: analyticsMachine || "all",
      providerFilter: analyticsProvider || "all",
      projectFilter: efficiencyProject || "all",
      simParams: efficiencySimParams,
      simResult: efficiencySimResult,
      simLoading: efficiencySimLoading,
      lang,
    });
    wireEfficiencyCockpitHandlers(root, {
      onUsageTab,
      onAnalyticsWindow,
      onAnalyticsMachine,
      onAnalyticsProvider,
      onEfficiencyStep,
      onEfficiencyProject,
      onEfficiencyRetry,
      onUpdateSimParams,
      onRunSimulation,
      onOpenIntrospection,
    });
    return;
  }
  if (activeTab === "cost" || activeTab === "tokens") {
    root.innerHTML = renderUsageAnalyticsPanel({
      analyticsData,
      analyticsLoading,
      analyticsLoadedWindow,
      usageData: data,
      arbitrageData,
      mode: activeTab,
      windowDays: analyticsWindow || 30,
      machineFilter: analyticsMachine || "all",
      providerFilter: analyticsProvider || "all",
      breakdownTab: analyticsBreakdown || "model",
      lang,
    });
    wireUsageAnalyticsHandlers(root, {
      providerFilter: analyticsProvider || "all",
      onUsageTab,
      onAnalyticsWindow,
      onAnalyticsMachine,
      onAnalyticsProvider,
      onAnalyticsBreakdown,
      onAnalyticsRetry,
    });
    return;
  }

  const limitsModeBar = renderUsageModeBar({
    mode: "limits",
    windowDays: analyticsWindow || 30,
    machineFilter: "all",
    providerFilter: "all",
    machines: [],
    providers: [],
    lang,
    showAnalyticsFilters: false,
  });

  if (!data) {
    root.innerHTML = `${limitsModeBar}<div class="empty-box">${lang === "en" ? "Reading live subscriptions, quotas and routing arbitrage..." : "Lecture des abonnements, quotas et arbitrages en cours..."}</div>`;
    wireUsageModeBarHandlers(root, { onUsageTab });
    return;
  }

  const now = data.generated_at || Math.floor(Date.now() / 1000);
  const subs = data.subscriptions || [];
  const activeFilter = filter || "all";
  const subById = new Map(subs.map((s) => [s.id, s]));
  const light = isLightTheme();
  const allTrajs = Array.isArray(data.trajectories) ? data.trajectories : [];
  const providerGroups = buildProviderGroups(allTrajs, data.provider_totals || []);
  const allProviderIds = providerGroups.map((g) => g.engine);
  const groupByEngine = new Map(providerGroups.map((g) => [g.engine, g]));
  const visibleTrajs = allTrajs.filter((t) => activeFilter === "all" || (activeFilter === "other" ? (t.engine === "cursor" || t.engine === "glm") : t.engine === activeFilter));
  const colorByKey = new Map();
  const engCounters = {};
  allTrajs.forEach((t) => {
    const bucket = `${t.engine}:${trajPoolTag(t)}`;
    const idx = engCounters[bucket] || 0;
    engCounters[bucket] = idx + 1;
    colorByKey.set(t.key, trajColor(t, idx, light));
  });
  const trajsBySub = new Map();
  for (const t of visibleTrajs) {
    const arr = trajsBySub.get(t.subscription_id) || [];
    arr.push(t);
    trajsBySub.set(t.subscription_id, arr);
  }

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
      <button class="btn sm primary" type="button" id="energyAddAccountBtn">+ ${lang === "en" ? "Add account" : "Ajouter un compte"}</button>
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
    return `<button type="button" class="arb-plan-btn u-ml-6" data-usage-plan-eng="${esc(s.engine)}" data-usage-plan-key="${esc(key)}">${esc(txt)} ✎</button>`;
  };

  // Échéance de l'abonnement : date saisie (ou cycle de facturation Cursor), résiliation notée.
  const renderRenewal = (s) => {
    const ya = findYieldAccount(data, arbitrageData, s);
    const key = s.account_email || s.account_id || s.id;
    const cancelled = Boolean(ya && ya.subscription_cancelled);
    let at = ya && typeof ya.renewal_at === "number" ? ya.renewal_at : null;
    let source = "";
    if (!at && s.engine === "cursor") {
      const w = (s.windows || []).find((x) => typeof x.resets_at === "number" && x.resets_at > now);
      if (w) { at = w.resets_at; source = lang === "en" ? " (Cursor billing cycle)" : " (cycle de facturation Cursor)"; }
    }
    const attrs = `data-usage-plan-eng="${esc(s.engine)}" data-usage-plan-key="${esc(key)}"`;
    if (!at) {
      return `<button type="button" class="u-mjump" ${attrs} title="${lang === "en" ? "Enter the end date of the paid period" : "Saisir la fin de la période payée"}">${lang === "en" ? "Renewal date: enter" : "Échéance : à saisir"}</button>`;
    }
    const days = Math.round((at - Math.floor(Date.now() / 1000)) / 86400);
    const when = days > 1 ? `${days} j` : (days === 1 ? (lang === "en" ? "tomorrow" : "demain") : (lang === "en" ? "today" : "aujourd'hui"));
    let day = "";
    try { day = new Date(at * 1000).toLocaleDateString(lang === "en" ? "en-US" : "fr-FR", { day: "numeric", month: "short" }); } catch { day = formatShortDate(at, lang); }
    const label = cancelled
      ? (lang === "en" ? `Ends ${day} · cancelled` : `Fin le ${day} · résilié`)
      : (lang === "en" ? `Renews ${day}` : `Renouvellement prévu le ${day}`);
    if (days < 0) {
      const past = cancelled
        ? (lang === "en" ? `Ended ${formatShortDate(at, lang)}` : `Terminé le ${formatShortDate(at, lang)}`)
        : (lang === "en" ? `Renewal date passed: ${formatShortDate(at, lang)} · update` : `Échéance passée : ${formatShortDate(at, lang)} · à mettre à jour`);
      return `<button type="button" class="u-mjump u-warn" ${attrs}>${esc(past)}</button>`;
    }
    const tone = days <= 7 ? "u-warn" : "";
    return `<button type="button" class="u-mjump ${tone}" ${attrs} title="${esc(formatShortDate(at, lang) + source)}">${esc(label)} (${esc(when)})</button>`;
  };

  const renderResets = (s) => {
    if ((s.engine !== "codex" && s.engine !== "claude") || typeof s.manual_resets_available !== "number") {
      return `<div class="u-resets"><span class="u-muted">-</span></div>`;
    }
    const n = s.manual_resets_available;
    const exps = (s.manual_reset_expirations || []).filter((t) => t > now).sort((a, b) => a - b);
    if (n === 0) return `<div class="u-resets"><span class="u-muted">${lang === "en" ? "No recharge left" : "Aucune recharge"}</span></div>`;
    const limite = (t) => (t - now < 48 * 3600
      ? `<span class="u-warn">${lang === "en" ? "expires in" : "expire dans"} ${esc(formatDurShort(t - now))}</span>`
      : `${lang === "en" ? "until" : "jusqu’au"} ${esc(formatShortDate(t, lang))}`);
    const expTxt = exps.length ? exps.slice(0, 2).map(limite).join("<br/>") : (lang === "en" ? "Expiry not shown" : "Date limite inconnue");
    const triggerBtn = n > 0 && s.logged_in !== false ? `<div class="u-mt-4"><button type="button" class="u-btn" data-usage-reset="${esc(s.id)}">${lang === "en" ? "Use" : "Utiliser"}</button></div>` : "";
    return `<div class="u-resets"><div><strong>${n}</strong> ${lang === "en" ? `recharge${n > 1 ? "s" : ""} left` : `recharge${n > 1 ? "s" : ""} en réserve`}</div><div class="u-rsub">${expTxt}</div>${triggerBtn}</div>`;
  };

  const renderRow = (s, withRefresh, engineMode) => {
    const ya = findYieldAccount(data, arbitrageData, s);
    const exhausted = isAccountExhausted(s);
    const isRec = Boolean(ya && ya.is_recommended);
    const isActive = isRec && s.logged_in !== false && !exhausted;
    const badge = s.logged_in === false
      ? pastilleEtatHtml({
          statut: "a_connecter",
          libelleOverride: lang === "en" ? "Offline" : "Hors session",
          faits: {
            motif: "Session expirée ou non connectée.",
            actionDeblocage: "Cliquer sur Connecter pour rouvrir la session.",
          },
        })
      : (exhausted
          ? pastilleEtatHtml({
              statut: "quota_epuise",
              libelleOverride: lang === "en" ? "Exhausted · paused" : "Épuisé · pause auto",
              faits: {
                motif: "Quota atteint sur la période en cours.",
                actionDeblocage: "Bridget bascule automatiquement vers un autre compte disponible.",
              },
            })
          : (isActive
              ? pastilleEtatHtml({ statut: "actif", libelleOverride: lang === "en" ? "Primary" : "Prioritaire" })
              : pastilleEtatHtml({
                  statut: "reporte",
                  libelleOverride: lang === "en" ? "Standby" : "En réserve",
                  faits: { motif: "Compte connecté en réserve disponible pour l'arbitrage." },
                })));
    const hosts = (s.machines && s.machines.length)
      ? s.machines.filter((m) => m && m !== "Hors session active" && m !== "Offline")
      : (s.machine_id && s.machine_id !== "Hors session active" && s.machine_id !== "Offline" ? [s.machine_id] : []);
    const allStatusConns = (statusData && statusData.connections) || [];
    const subEmailLow = String(s.account_email || "").trim().toLowerCase();
    const isRememberedOffline = s.logged_in === false && hosts.length === 0;
    const slotPrefix = `account-${s.engine}-`;
    const extractIsoSlot = (c) => {
      const cid = String((c && c.connection_id) || "");
      const suffix = `-${(c && c.machine_id) || ""}`;
      if (!cid.startsWith(slotPrefix) || !cid.endsWith(suffix) || cid.length <= slotPrefix.length + suffix.length) return "";
      return cid.slice(slotPrefix.length, -suffix.length);
    };
    const emailConflicts = (c) => {
      const cEmailLow = String((c && c.account_email) || "").trim().toLowerCase();
      return Boolean(subEmailLow && cEmailLow && cEmailLow !== subEmailLow);
    };
    const isProvenConn = (c) => {
      if (!c || c.engine !== s.engine || emailConflicts(c)) return false;
      const cEmailLow = String(c.account_email || "").trim().toLowerCase();
      if (subEmailLow && cEmailLow === subEmailLow) return true;
      if (isRememberedOffline) return false;
      const cidHit = (s.connection_ids || []).some((id) => id === c.connection_id || (c.covered_connections || []).includes(id));
      if (!cidHit) return false;
      return hosts.length === 0 || hosts.includes(c.machine_id);
    };
    const provenConns = allStatusConns.filter(isProvenConn);
    const provenSlot = provenConns.map(extractIsoSlot).find(Boolean) || "";
    const subConns = allStatusConns.filter((c) => {
      if (isProvenConn(c)) return true;
      if (!provenSlot || !c || c.engine !== s.engine || emailConflicts(c)) return false;
      const cEmailLow = String(c.account_email || "").trim().toLowerCase();
      if (cEmailLow) return false;
      return c.connection_id === `${slotPrefix}${provenSlot}-${c.machine_id}`;
    });
    const okHosts = hosts.filter((m) => {
      const mConns = subConns.filter((x) => x.machine_id === m);
      if (mConns.length > 0) return mConns.some((x) => x.auth_state === "authenticated");
      return s.logged_in !== false;
    });
    const okHostSet = new Set(okHosts);
    const allDataMachines = (data && data.machines) || [];
    const fleetMachineIds = [
      ...new Set([
        ...((arbitrageData && arbitrageData.machines) || []),
        ...((statusData && (statusData.known_machines || statusData.machines)) || []),
        ...allDataMachines.map((m) => m.machine_id),
        ...hosts,
      ].filter((m) => m && m !== "Hors session active" && m !== "Offline")),
    ];
    const isIsolableEngine = ["antigravity", "claude", "codex"].includes(s.engine);
    const statusReady = allStatusConns.length > 0;
    let missingCount = 0;
    const machinePills = fleetMachineIds.map((m) => {
      if (okHostSet.has(m)) {
        const title = lang === "en" ? `Connected on ${m}` : `Connecté sur ${m}`;
        return `<span class="u-mchip is-ok" title="${esc(title)}">✓ ${esc(m)}</span>`;
      }
      // État des machines pas encore reçu : ne rien proposer sans preuve.
      if (!statusReady) return "";
      const engConnsOnM = allStatusConns.filter((c) => c.machine_id === m && c.engine === s.engine);
      if (engConnsOnM.length > 0 && engConnsOnM.every((c) => c.auth_state === "machine_unreachable")) {
        const title = lang === "en" ? `${m} is offline` : `${m} est hors ligne`;
        return `<span class="u-mchip is-off" title="${esc(title)}">${esc(m)}</span>`;
      }
      if (engConnsOnM.length > 0 && engConnsOnM.every((c) => c.auth_state === "binary_missing")) {
        return "";
      }
      const hasDisconnectedProfile = hosts.includes(m) || subConns.some((c) => c.machine_id === m);
      if (!hasDisconnectedProfile) {
        if (!isIsolableEngine) return "";
        const canPrepare = engConnsOnM.some((c) =>
          !c.managed
          && !String(c.connection_id || "").startsWith("detected-")
          && c.auth_state !== "machine_unreachable"
          && c.auth_state !== "binary_missing"
        );
        if (!canPrepare) return "";
      }
      missingCount += 1;
      const cls = hasDisconnectedProfile ? "is-warn" : "is-add";
      const lbl = hasDisconnectedProfile ? `↻ ${m}` : `+ ${m}`;
      const title = hasDisconnectedProfile
        ? (lang === "en" ? `Reconnect ${s.account_label} on ${m}` : `Reconnecter ${s.account_label} sur ${m}`)
        : (lang === "en" ? `Connect ${s.account_label} on ${m}` : `Connecter ${s.account_label} sur ${m}`);
      return `<button type="button" class="u-mchip ${cls}" data-connect-sub="${esc(s.id)}" data-connect-machine="${esc(m)}" title="${esc(title)}" aria-label="${esc(title)}">${esc(lbl)}</button>`;
    }).filter(Boolean).join("");
    const pendingPill = statusReady ? "" : `<span class="u-rsub">${lang === "en" ? "Checking other machines…" : "Vérification des autres machines…"}</span>`;
    const chips = machinePills || pendingPill
      ? `<div class="u-mchips" aria-label="${lang === "en" ? "Machines for this account" : "Machines de ce compte"}">${machinePills}${pendingPill}</div>`
      : `<span class="u-muted">${esc(lang === "en" ? "No machine" : "Aucune machine")}</span>`;

    let gauges = `<div class="u-muted">${esc(s.source_label || "-")}</div>`;
    const wins = s.windows || [];
    if ((s.engine === "glm" || s.engine === "cursor") && !wins.length) {
      const stCls = s.logged_in === true ? "u-ok" : (s.logged_in === false ? "u-warn" : "u-muted");
      gauges = `<div class="${stCls}">${esc(s.logged_in === true ? (lang === "en" ? "Connected" : "Connecté") : (s.logged_in === false ? (lang === "en" ? "Not connected" : "Non connecté") : s.source_label))}</div>`;
    } else if (s.source_state === "disconnected" && !wins.length) {
      gauges = `<div class="u-warn">${esc(lang === "en" ? "Not connected · click Sign in" : "Non connecté · cliquez sur Connecter")}</div>`;
    } else if (wins.length || s.engine === "claude" || s.engine === "codex") {
      const w5List = wins.filter((w) => isFiveHourWindow(w));
      const w7List = wins.filter((w) => !isFiveHourWindow(w));
      const col5 = w5List.length ? w5List.map((w) => renderPacingGauge(w.label || "5h", w, now, "", lang)).join("") : (s.engine === "claude" ? renderPacingGauge("5h", null, now, "via StatusLine", lang) : "");
      // Refus Claude sans type de fenêtre : le dire en clair plutôt qu'afficher « unknown ».
      const winLabel = (w) => (w.window === "unknown" || w.label === "unknown") ? (lang === "en" ? "Limit (type not given)" : "Limite (type non précisé)") : (w.label || "7j");
      // Sous-plafond borné par le 7j global : montrer aussi le compteur propre du fournisseur.
      const ownNote = (w) => (typeof w.own_used_percent === "number" && w.own_used_percent !== w.used_percent)
        ? `<div class="u-rsub">${lang === "en" ? `Own counter: ${w.own_used_percent} % used · capped by the weekly limit` : `Compteur propre : ${w.own_used_percent} % utilisé · limité par le 7j`}</div>`
        : "";
      const col7 = w7List.length ? w7List.map((w) => renderPacingGauge(winLabel(w), w, now, "", lang) + ownNote(w)).join("") : (s.engine === "claude" ? renderPacingGauge("7j", null, now, "via StatusLine", lang) : "");
      gauges = `<div class="u-gauges-2"><div class="u-gcol">${col5}</div><div class="u-gcol">${col7}</div></div>`;
    }

    const isBusy = refreshing && refreshingId === s.id;
    const refLbl = lang === "en" ? `Refresh ${s.account_label}` : `Actualiser ${s.account_label}`;
    const refBtn = withRefresh && s.source_state !== "inactive_cached"
      ? `<button class="u-btn" type="button" aria-label="${esc(refLbl)}" title="${lang === "en" ? "Refresh" : "Actualiser"}" data-refresh-sub="${esc(s.id)}" ${refreshing ? "disabled" : ""}>${isBusy ? '<span class="spinner"></span>' : "↻"}</button>`
      : "";
    const pinBtn = engineMode === "manual" && s.logged_in !== false
      ? `<button class="u-btn" type="button" data-pin-eng="${esc(s.engine)}" data-pin-key="${esc(s.account_email || s.account_id || s.id)}">${lang === "en" ? "Use" : "Choisir"}</button>`
      : "";
    const needsConnect = s.logged_in === false || missingCount > 0;
    const manageTitle = needsConnect
      ? (lang === "en" ? "Connect this account on missing machines" : "Connecter ce compte sur une ou plusieurs machines sans toucher aux autres")
      : (lang === "en" ? "Manage machines connected to this account" : "Voir ou compléter les machines de ce compte");
    const manageLabel = needsConnect
      ? (lang === "en" ? "Connect…" : "Connecter…")
      : (lang === "en" ? "Machines…" : "Machines…");
    const cancelBtn = ya && ya.subscription_cancelled
      ? ""
      : `<button class="u-mjump" type="button" title="${lang === "en" ? "Open the provider's subscription page, then record the cancellation" : "Ouvrir la page d'abonnement du fournisseur, puis noter la résiliation"}" data-usage-cancel-eng="${esc(s.engine)}" data-usage-cancel-key="${esc(s.account_email || s.account_id || s.id)}">${lang === "en" ? "Cancel…" : "Résilier…"}</button>`;
    const switchAccountBtn = s.logged_in !== false
      ? `<button class="u-mjump" type="button" title="${lang === "en" ? "Replace the email signed in on an existing machine" : "Remplacer l'adresse connectée sur une machine existante"}" data-manage-sub="${esc(s.id)}" data-manage-mode="switch">${lang === "en" ? "Switch account…" : "Changer de compte…"}</button>`
      : "";
    const manageBtn = `<button class="u-btn${s.logged_in === false ? " warn-b" : ""}" type="button" title="${esc(manageTitle)}" data-manage-sub="${esc(s.id)}" data-manage-mode="connect">${esc(manageLabel)}</button>`;

    const subTrajs = trajsBySub.get(s.id) || [];
    const sparkHtml = subTrajs.length
      ? `<div class="u-spark-col" role="listbox" aria-label="${lang === "en" ? "Usage trajectory" : "Trajectoire"}">${subTrajs.map((t) => {
          const col = colorByKey.get(t.key) || "var(--accent)";
          const accel = formatAccelBadge(t, lang);
          const wallLine = formatWallLine(t, now, lang);
          const poolTag = subTrajs.length > 1 ? trajPoolTag(t) : "";
          const selForEng = trajState.selectedByProvider[t.engine];
          const isFoc = selForEng instanceof Set && selForEng.has(t.key);
          return `<div class="u-spark-item${isFoc ? " is-focused" : ""}" role="option" aria-selected="${isFoc ? "true" : "false"}" tabindex="0" data-spark-key="${esc(t.key)}" data-spark-eng="${esc(t.engine)}" data-spark-gem="${isGeminiTrajectory(t) ? "1" : "0"}" title="${lang === "en" ? "Click to focus in provider chart" : "Cliquer pour isoler dans le graphe du fournisseur"}">
            ${renderInlineSparklineSvg(t, col, now)}
            <div class="u-spark-meta">
              <div class="u-spark-l1">${poolTag ? `<span class="u-muted">${esc(poolTag)} · </span>` : ""}<span class="u-${accel.tone}">${esc(accel.text)}</span></div>
              <div class="u-spark-l2">${esc(wallLine)}</div>
            </div>
          </div>`;
        }).join("")}</div>`
      : "";

    return `<div class="u-row${isActive ? " is-active" : ""}${exhausted ? " is-exhausted" : ""}${subTrajs.length ? " has-spark" : ""}">
      <div class="u-who">
        <div class="u-flex-row-wrap-5"><span class="u-email">${esc(s.account_label)}</span>${badge}${renderPlanBtn(s)}</div>
        ${chips}
        <div class="u-who-links">${renderRenewal(s)}${cancelBtn}${switchAccountBtn}</div>
      </div>
      ${gauges}
      ${sparkHtml}
      ${renderResets(s)}
      <div class="u-acts">${pinBtn}${refBtn}${manageBtn}</div>
    </div>`;
  };

  const sections = [];
  const compactOtherSections = [];
  const vendorDefs = [
    ["claude", "Claude", true],
    ["antigravity", "Antigravity", true],
    ["codex", "Codex", true],
    ["cursor", "Cursor", true],
    ["glm", "GLM (gclaude)", true],
  ];
  for (const [eng, title, canRefresh] of vendorDefs) {
    const isOtherEng = eng === "cursor" || eng === "glm";
    if (activeFilter !== "all" && activeFilter !== eng && !(activeFilter === "other" && isOtherEng)) continue;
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
    const hasProvChart = groupByEngine.has(eng);
    const provPinHtml = hasProvChart ? renderPinButton(eng, isProviderPinned(eng, allProviderIds), lang, true) : "";
    const modeCtrls = isOtherEng ? "" : renderVendorModeControls(eng, arbitrageData, list, lang);
    const cardHtml = `<section class="u-vendor">
      <div class="u-vhead">
        <div class="u-vhead-l"><span class="u-vname">${vendorLogoSvg(eng, 16)}<span>${esc(title)}</span></span><span class="u-vmeta">${meta}</span></div>
        <div class="u-vhead-r">${provPinHtml}${modeCtrls}</div>
      </div>
      ${list.map((s) => renderRow(s, canRefresh, engMode)).join("")}
      ${recNote}
    </section>`;
    if (isOtherEng && activeFilter === "all" && list.length === 1) {
      compactOtherSections.push(cardHtml);
    } else {
      sections.push(cardHtml);
    }
  }
  if (compactOtherSections.length) {
    sections.push(`<div class="u-compact-pair">${compactOtherSections.join("")}</div>`);
  }

  const machines = activeFilter === "all" ? (data.machines || []) : [];
  if (machines.length) {
    const glmSubs = vendorSubs(subs, "glm");
    const glmCellFor = (m) => {
      if (m.glm) return m.glm;
      if (!m.online) return { status: "offline" };
      const match = glmSubs.find((s) => (s.machines || []).includes(m.machine_id));
      if (!match) return { status: "missing", account: null, summary: "-" };
      const w = (match.windows || [])[0];
      const rem = w && typeof w.remaining_percent === "number" ? `${Math.round(w.remaining_percent)} %` : (match.plan_type || "OK");
      return { status: "connected", tone: match.logged_in === false ? "warn" : "ok", account: match.account_label || "GLM", summary: rem };
    };
    const tbody = machines.map((m) => `<tr${m.online ? "" : ' class="u-off"'}>
      <td class="u-m">${renderEntityBadge("machine", m.machine_id, instanceSettings)}${m.online ? "" : ` ${pastilleEtatHtml({ statut: "hors_ligne" })}`}</td>
      ${renderMachineCell(m.machine_id, "claude", m.claude, lang)}
      ${renderMachineCell(m.machine_id, "antigravity", m.antigravity, lang)}
      ${renderMachineCell(m.machine_id, "codex", m.codex, lang)}
      ${renderMachineCell(m.machine_id, "cursor", m.cursor, lang)}
      ${renderMachineCell(m.machine_id, "glm", glmCellFor(m), lang)}
    </tr>`).join("");
    sections.push(`<section class="u-vendor" id="usageMachineMatrix">
      <div class="u-vhead"><div class="u-vhead-l"><span class="u-vname">${lang === "en" ? "2. Which account is connected on which machine" : "2. Qui est connecté sur quelle machine"}</span><span class="u-vmeta">${lang === "en" ? "Click a cell to connect or switch" : "Cliquez sur une case pour connecter ou changer"}</span></div></div>
      <table class="u-table"><thead><tr><th>Machine</th><th>${vendorLogoSvg("claude", 13)} Claude</th><th>${vendorLogoSvg("antigravity", 13)} Antigravity</th><th>${vendorLogoSvg("codex", 13)} Codex</th><th>${vendorLogoSvg("cursor", 13)} Cursor</th><th>${vendorLogoSvg("glm", 13)} GLM</th></tr></thead><tbody>${tbody}</tbody></table>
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
      const classLet = tierVal === 1 ? "S" : (tierVal === 3 ? "C" : "A");
      return `<tr>
        <td class="mono">${esc(t.model)} ${renderClassBadge(classLet)}</td>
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

  const kairnSection = renderKairnCostsSection(kairnCostsData, lang);
  if (kairnSection) sections.push(kairnSection);

  const alertsBanner = renderEnergyAlertsBanner(subs, trajsBySub, now, lang);
  const stage1Head = `<div class="u-stage-head"><h2>${lang === "en" ? "1. My accounts and consumption" : "1. Mes comptes et consommation"}</h2></div>`;
  const trajSection = renderTrajectorySection(providerGroups, allProviderIds, colorByKey, now, lang, activeFilter);
  root.innerHTML = limitsModeBar + alertsBanner + renderHeadroomCard(data, lang, refreshing) + trajSection + stage1Head + toolbar + paceLegend + `<div class="u-wrap">${sections.length ? sections.join("") : `<div class="empty-box">${lang === "en" ? "No subscriptions for this filter." : "Aucun abonnement pour ce filtre."}</div>`}</div>`;
  wireUsageModeBarHandlers(root, { onUsageTab });

  const wireTrajControls = () => {
    wireProviderTrajectoriesHover(providerGroups, colorByKey, now, lang);
    for (const pm of root.querySelectorAll("[data-traj-pin-mode]")) {
      pm.onclick = () => {
        trajState.pinMode = pm.getAttribute("data-traj-pin-mode") === "all" ? "all" : "pinned";
        try { localStorage.setItem("bridget_usage_pin_mode", trajState.pinMode); } catch {}
        renderUsageView(ctx);
      };
    }
    for (const pb of root.querySelectorAll("[data-pin-prov]")) {
      pb.onclick = () => {
        const eng = pb.getAttribute("data-pin-prov");
        if (!eng) return;
        toggleProviderPin(eng, allProviderIds);
        renderUsageView(ctx);
      };
    }
    for (const wb of root.querySelectorAll("[data-traj-win]")) {
      wb.onclick = () => {
        trajState.win = wb.getAttribute("data-traj-win") === "24h" ? "24h" : "7j";
        renderUsageView(ctx);
      };
    }
    const idealBtn = document.getElementById("trajIdealBtn");
    if (idealBtn) {
      idealBtn.onclick = () => {
        trajState.showIdeal = !trajState.showIdeal;
        renderUsageView(ctx);
      };
    }
    const colBtn = document.getElementById("trajCollapseBtn");
    if (colBtn) {
      colBtn.onclick = () => {
        trajState.collapsed = !trajState.collapsed;
        try { localStorage.setItem("bridget_usage_traj_collapsed", trajState.collapsed ? "1" : "0"); } catch {}
        renderUsageView(ctx);
      };
    }
    for (const ab of root.querySelectorAll("[data-traj-ag-pool]")) {
      ab.onclick = () => {
        trajState.agPool = ab.getAttribute("data-traj-ag-pool") === "gemini" ? "gemini" : "3p";
        trajState.selectedByProvider.antigravity = "all";
        try { localStorage.setItem("bridget_usage_ag_pool", trajState.agPool); } catch {}
        renderUsageView(ctx);
      };
    }
    for (const pa of root.querySelectorAll("[data-prov-all]")) {
      pa.onclick = () => {
        const eng = pa.getAttribute("data-prov-all");
        if (eng) trajState.selectedByProvider[eng] = "all";
        renderUsageView(ctx);
      };
    }
    for (const ac of root.querySelectorAll("[data-prov-acc]")) {
      ac.onclick = () => {
        const raw = ac.getAttribute("data-prov-acc") || "";
        const idx = raw.indexOf("|");
        if (idx <= 0) return;
        const eng = raw.slice(0, idx);
        const key = raw.slice(idx + 1);
        const g = groupByEngine.get(eng);
        if (g) toggleProviderAccount(eng, key, g.items);
        renderUsageView(ctx);
      };
    }
    for (const sp of root.querySelectorAll("[data-spark-key]")) {
      const pick = () => {
        const key = sp.getAttribute("data-spark-key") || "";
        const eng = sp.getAttribute("data-spark-eng") || "";
        const isGem = sp.getAttribute("data-spark-gem") === "1";
        if (!key || !eng) return;
        if (eng === "antigravity") {
          const wanted = isGem ? "gemini" : "3p";
          if (trajState.agPool !== wanted) {
            trajState.agPool = wanted;
            trajState.selectedByProvider.antigravity = "all";
            try { localStorage.setItem("bridget_usage_ag_pool", trajState.agPool); } catch {}
          }
        }
        const refreshedGroups = buildProviderGroups(allTrajs, data.provider_totals || []);
        const g = refreshedGroups.find((x) => x.engine === eng);
        if (g) toggleProviderAccount(eng, key, g.items);
        if (trajState.collapsed) {
          trajState.collapsed = false;
          try { localStorage.setItem("bridget_usage_traj_collapsed", "0"); } catch {}
        }
        if (trajState.pinMode === "pinned" && !isProviderPinned(eng, allProviderIds)) {
          trajState.pinMode = "all";
          try { localStorage.setItem("bridget_usage_pin_mode", "all"); } catch {}
        }
        renderUsageView(ctx);
        const card = document.querySelector(`[data-prov-card="${eng}"]`) || document.getElementById("usageTrajCard");
        if (card) {
          const r = card.getBoundingClientRect();
          if (r.top < 48 || r.bottom > window.innerHeight) {
            card.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        }
      };
      sp.onclick = pick;
      sp.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          pick();
        }
      };
    }
  };
  wireTrajControls();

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
  for (const cb of root.querySelectorAll("[data-connect-sub][data-connect-machine]")) {
    cb.onclick = () => {
      const s = subById.get(cb.getAttribute("data-connect-sub"));
      const mid = cb.getAttribute("data-connect-machine");
      if (s && mid && onManageAccount) {
        onManageAccount(s, { mode: "connect", targetMachine: mid, strictTarget: true });
      }
    };
  }
  for (const mb of root.querySelectorAll("[data-manage-sub]")) {
    mb.onclick = () => {
      const s = subById.get(mb.getAttribute("data-manage-sub"));
      const mode = mb.getAttribute("data-manage-mode") === "switch" ? "switch" : "connect";
      if (s && onManageAccount) onManageAccount(s, { mode });
    };
  }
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
      const sub = subs.find((s) => s.engine === eng && (s.account_email || s.account_id || s.id) === key);
      const ya = sub ? findYieldAccount(data, arbitrageData, sub) : null;
      if (onEditProfile) onEditProfile(eng, key, ya || { account_label: sub ? sub.account_label : key, plan_label: sub ? sub.plan_type : "" });
    };
  }
  for (const cb of root.querySelectorAll("[data-usage-cancel-eng]")) {
    cb.onclick = () => {
      const eng = cb.getAttribute("data-usage-cancel-eng"), key = cb.getAttribute("data-usage-cancel-key");
      const sub = subs.find((s) => s.engine === eng && (s.account_email || s.account_id || s.id) === key);
      const ya = sub ? findYieldAccount(data, arbitrageData, sub) : null;
      if (onEditProfile) onEditProfile(eng, key, ya || { account_label: sub ? sub.account_label : key, plan_label: sub ? sub.plan_type : "" }, { cancel: true });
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
