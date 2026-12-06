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

const trajState = {
  win: "7j",
  focusKey: "all",
  showIdeal: true,
  collapsed: (() => {
    try { return localStorage.getItem("bridget_usage_traj_collapsed") === "1"; } catch { return false; }
  })(),
};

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

function shortAccountHandle(label) {
  const s = String(label || "").trim();
  const at = s.indexOf("@");
  if (at > 0 && s.length > 22) {
    return `${s.slice(0, Math.min(at, 12))}@${s.slice(at + 1, at + 7)}`;
  }
  return s.length > 24 ? `${s.slice(0, 22)}...` : s;
}

function trajDisplayName(t) {
  const eng = t.engine === "antigravity"
    ? (String(t.window || "").toLowerCase().includes("gemini") ? "Gemini" : "AG Claude/GPT")
    : (t.engine === "claude" ? "Claude" : (t.engine === "codex" ? "Codex" : t.engine));
  return `${eng} · ${shortAccountHandle(t.account_label)}`;
}

function trajPoolTag(t) {
  if (t.engine !== "antigravity") return "";
  const w = `${t.window || ""} ${t.window_label || ""}`.toLowerCase();
  if (w.includes("gemini")) return "Gemini";
  if (w.includes("3p") || w.includes("claude") || w.includes("gpt")) return "Claude/GPT";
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
      return `${lang === "en" ? "Reset" : "Reset"} ${fmtShortTime(t.resets_at, lang)}`;
    }
    return lang === "en" ? "100 % reached" : "Plafond 100 %";
  }
  if ((t.wall_status === "risk" || t.wall_status === "warn") && t.wall_eta_at) {
    const before = t.wall_before_reset_secs ? ` (-${formatDurShort(t.wall_before_reset_secs)})` : "";
    return `${lang === "en" ? "Wall" : "Mur"} ${fmtShortTime(t.wall_eta_at, lang)}${before}`;
  }
  if (typeof t.projected_at_reset_pct === "number") {
    return lang === "en"
      ? `Safe · ~${t.projected_at_reset_pct} % at reset`
      : `Sûr · ~${t.projected_at_reset_pct} % au reset`;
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

function renderVelocityMiniBars(t, lang) {
  const slots = t.vel_24h || [];
  const W = 280, H = 42, pL = 4, pR = 4, pT = 5, pB = 4;
  const sus = typeof t.sustainable_rate_pct_per_h === "number" ? t.sustainable_rate_pct_per_h : 0;
  const vals = slots.map((v) => (typeof v === "number" ? v : 0));
  const maxV = Math.max(sus * 1.35, ...vals, 0.5);
  const yV = (v) => pT + (H - pT - pB) * (1 - Math.min(maxV, v) / maxV);
  const bw = (W - pL - pR) / Math.max(1, slots.length);
  const bars = slots.map((v, i) => {
    const x = pL + i * bw + 2;
    const w = Math.max(4, bw - 4);
    if (v === null || v === undefined) {
      return `<rect x="${x.toFixed(1)}" y="${(H - pB - 2).toFixed(1)}" width="${w.toFixed(1)}" height="2" rx="1" fill="var(--border)"/>`;
    }
    const y = yV(v);
    const h = Math.max(2, H - pB - y);
    const fill = sus > 0 && v > sus * 1.4
      ? "var(--err-solid)"
      : (sus > 0 && v > sus ? "var(--warn-solid)" : "var(--ok-solid)");
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${fill}" opacity="0.9"/>`;
  }).join("");
  const susLine = sus > 0
    ? `<line x1="${pL}" y1="${yV(sus).toFixed(1)}" x2="${W - pR}" y2="${yV(sus).toFixed(1)}" stroke="var(--warn)" stroke-width="1.3" stroke-dasharray="4 3"/>`
    : "";
  const susTxt = sus > 0
    ? `${lang === "en" ? "Max safe" : "Seuil max"} : ${fmtRate(sus, lang)} %/h`
    : (lang === "en" ? "24h burn rate (%/h)" : "Vitesse 24 h (%/h)");
  return `<div class="utraj-vel-wrap">
    <div class="utraj-vel-head"><span>${lang === "en" ? "24h velocity (2h slots)" : "Vitesse 24 h (créneaux de 2 h)"}</span><span>${esc(susTxt)}</span></div>
    <svg class="utraj-vel-svg" viewBox="0 0 ${W} ${H}" aria-hidden="true">${bars}${susLine}</svg>
  </div>`;
}

function buildTrajectorySvgHtml(trajs, colorByKey, now, lang) {
  const W = 980, H = 286;
  const padL = 52, padR = 22, padT = 22, padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const is24 = trajState.win === "24h";
  const pastSecs = is24 ? 24 * 3600 : 7 * 86400;
  const pastStart = now - pastSecs;

  const focusId = trajState.focusKey;
  const focusedTraj = focusId !== "all" ? trajs.find((t) => t.key === focusId) : null;

  // Horizon futur adaptatif : 26 h par defaut, ajuste au reset du compte focalise (12 h .. 72 h)
  let horizonHours = 26;
  if (focusedTraj && focusedTraj.resets_at && focusedTraj.resets_at > now) {
    const hRst = (focusedTraj.resets_at - now) / 3600;
    horizonHours = Math.max(12, Math.min(72, Math.ceil(hRst)));
  } else {
    const riskResets = trajs
      .filter((t) => (t.wall_status === "risk" || t.wall_status === "warn") && t.resets_at && t.resets_at > now)
      .map((t) => (t.resets_at - now) / 3600);
    if (riskResets.length) {
      horizonHours = Math.max(12, Math.min(48, Math.ceil(Math.max(...riskResets))));
    }
  }

  const nowX = padL + plotW * 0.72;
  const futureW = padL + plotW - nowX;
  const yOf = (pct) => padT + plotH * (1 - Math.max(0, Math.min(100, pct)) / 100);
  const xPastTs = (ts) => padL + Math.max(0, Math.min(1, (ts - pastStart) / pastSecs)) * (nowX - padL);
  const xFutHrs = (hrs) => nowX + Math.max(0, Math.min(1, hrs / horizonHours)) * futureW;

  let out = `<defs>
    <pattern id="utrajWallHatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
      <line x1="0" y1="0" x2="0" y2="8" stroke="var(--err)" stroke-opacity="0.32" stroke-width="3"/>
    </pattern>
  </defs>`;
  out += `<rect x="${nowX}" y="${padT}" width="${futureW}" height="${plotH}" fill="var(--future-shade)"/>`;
  out += `<rect x="${padL}" y="${yOf(100)}" width="${plotW}" height="${yOf(92) - yOf(100)}" fill="var(--wall-band)"/>`;

  [0, 25, 50, 75, 100].forEach((p) => {
    const y = yOf(p);
    const isWall = p === 100;
    out += `<line x1="${padL}" y1="${y}" x2="${padL + plotW}" y2="${y}" stroke="${isWall ? "var(--err-solid)" : "var(--grid-line)"}" stroke-width="${isWall ? 1.5 : 1}" ${isWall ? 'stroke-dasharray="6 4"' : ""}/>`;
    out += `<text x="${padL - 9}" y="${y + 4}" text-anchor="end" font-size="11" font-weight="${isWall ? 700 : 500}" fill="${isWall ? "var(--err)" : "var(--muted)"}">${p} %</text>`;
  });
  out += `<text x="${padL + 8}" y="${yOf(100) + 14}" font-size="10.5" font-weight="700" fill="var(--err)">${lang === "en" ? "100 % WALL (blocked until reset)" : "MUR 100 % (blocage jusqu'au reset)"}</text>`;

  // Graduations X reelles
  const pastTicks = is24 ? 4 : 6;
  for (let i = 0; i < pastTicks; i++) {
    const ts = pastStart + Math.round((pastSecs * i) / pastTicks);
    const x = xPastTs(ts);
    out += `<line x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${padT + plotH}" stroke="var(--grid-line)"/>`;
    out += `<text x="${x.toFixed(1)}" y="${H - 9}" text-anchor="middle" font-size="10.5" fill="var(--muted)">${esc(fmtDayLabel(ts, is24, lang))}</text>`;
  }
  out += `<line x1="${nowX.toFixed(1)}" y1="${padT - 4}" x2="${nowX.toFixed(1)}" y2="${padT + plotH}" stroke="var(--text)" stroke-width="1.3" opacity="0.8"/>`;
  out += `<text x="${nowX.toFixed(1)}" y="${H - 9}" text-anchor="middle" font-size="11" font-weight="700" fill="var(--text)">${lang === "en" ? "Now" : "Maintenant"}</text>`;

  const midFutTs = now + Math.round((horizonHours * 0.5) * 3600);
  const endFutTs = now + Math.round(horizonHours * 3600);
  const midFutX = xFutHrs(horizonHours * 0.5);
  const endFutX = xFutHrs(horizonHours);
  out += `<line x1="${midFutX.toFixed(1)}" y1="${padT}" x2="${midFutX.toFixed(1)}" y2="${padT + plotH}" stroke="var(--grid-line)"/>`;
  out += `<text x="${midFutX.toFixed(1)}" y="${H - 9}" text-anchor="middle" font-size="10.5" fill="var(--muted)">${esc(fmtShortTime(midFutTs, lang))}</text>`;
  out += `<line x1="${endFutX.toFixed(1)}" y1="${padT}" x2="${endFutX.toFixed(1)}" y2="${padT + plotH}" stroke="var(--grid-line)"/>`;
  out += `<text x="${endFutX.toFixed(1)}" y="${H - 9}" text-anchor="end" font-size="10.5" fill="var(--muted)">+${horizonHours}h</text>`;

  // Diagonale de rythme ideal
  if (trajState.showIdeal) {
    let x0 = padL, y0 = yOf(0), x1 = endFutX, y1 = yOf(100);
    if (focusedTraj && focusedTraj.cycle_start_at && focusedTraj.resets_at && focusedTraj.resets_at > focusedTraj.cycle_start_at) {
      const cs = focusedTraj.cycle_start_at;
      const rst = focusedTraj.resets_at;
      const dur = rst - cs;
      if (cs < pastStart) {
        const pctAtStart = ((pastStart - cs) / dur) * 100;
        x0 = padL;
        y0 = yOf(pctAtStart);
      } else {
        x0 = xPastTs(cs);
        y0 = yOf(0);
      }
      const hrsToRst = (rst - now) / 3600;
      if (hrsToRst <= horizonHours) {
        x1 = xFutHrs(hrsToRst);
        y1 = yOf(100);
      } else {
        const pctAtEnd = ((now + horizonHours * 3600 - cs) / dur) * 100;
        x1 = endFutX;
        y1 = yOf(pctAtEnd);
      }
    }
    out += `<line x1="${x0.toFixed(1)}" y1="${y0.toFixed(1)}" x2="${x1.toFixed(1)}" y2="${y1.toFixed(1)}" stroke="var(--muted)" stroke-width="1.25" stroke-dasharray="4 5" opacity="0.72"/>`;
    out += `<text x="${((x0 + x1) * 0.44).toFixed(1)}" y="${((y0 + y1) * 0.5 - 6).toFixed(1)}" font-size="10.5" fill="var(--muted)">${lang === "en" ? "Ideal linear pace" : "Rythme linéaire idéal"}</text>`;
  }

  // Trier pour dessiner le compte focalise ou le plus critique au premier plan
  const priority = (t) => (t.key === focusId ? 10 : (t.wall_status === "risk" ? 4 : (t.wall_status === "warn" ? 3 : (t.wall_status === "hit" ? 2 : 1))));
  const ordered = [...trajs].sort((a, b) => priority(a) - priority(b));
  const topRisk = [...trajs]
    .filter((t) => t.wall_status === "risk" || t.wall_status === "warn")
    .sort((a, b) => (a.wall_eta_at || 9e15) - (b.wall_eta_at || 9e15))[0] || null;
  let wallBadgeDrawn = false;

  ordered.forEach((t) => {
    const col = colorByKey.get(t.key) || "var(--accent)";
    const isFocus = focusId === t.key;
    const isDim = focusId !== "all" && !isFocus;
    const opacity = isDim ? 0.16 : 1;
    const strokeW = isFocus ? 3.1 : (t.wall_status === "risk" ? 2.6 : 2.0);

    const visiblePts = (t.points || []).filter(([ts]) => ts >= pastStart && ts <= now + 60);
    const mapped = visiblePts.map(([ts, u]) => [xPastTs(ts), yOf(u)]);
    if (!mapped.length) mapped.push([nowX, yOf(t.used_percent)]);

    // Pont discret si historique ne remonte pas au debut du cycle
    if (!isDim && t.cycle_start_at && visiblePts.length && visiblePts[0][0] > Math.max(pastStart, t.cycle_start_at) + 3600) {
      const bx = xPastTs(Math.max(pastStart, t.cycle_start_at));
      const by = t.cycle_start_at >= pastStart ? yOf(0) : yOf(Math.max(0, t.used_percent * 0.25));
      out += `<line x1="${bx.toFixed(1)}" y1="${by.toFixed(1)}" x2="${mapped[0][0].toFixed(1)}" y2="${mapped[0][1].toFixed(1)}" stroke="${col}" stroke-width="1.3" stroke-dasharray="2 4" opacity="0.38"/>`;
    }

    if (mapped.length >= 2) {
      const d = mapped.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
      if (!isDim && (isFocus || (focusId === "all" && topRisk && topRisk.key === t.key))) {
        const firstX = mapped[0][0];
        const lastX = mapped[mapped.length - 1][0];
        out += `<path d="${d} L${lastX.toFixed(1)},${yOf(0).toFixed(1)} L${firstX.toFixed(1)},${yOf(0).toFixed(1)} Z" fill="${col}" fill-opacity="0.09"/>`;
      }
      out += `<path d="${d}" fill="none" stroke="${col}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}"/>`;
      // Halo d'acceleration si rythme recent > seuil soutenable
      if (!isDim && typeof t.rate_recent_pct_per_h === "number" && typeof t.sustainable_rate_pct_per_h === "number" && t.rate_recent_pct_per_h > t.sustainable_rate_pct_per_h && t.wall_status !== "hit") {
        const tail = mapped.slice(-Math.min(4, mapped.length));
        const tailD = tail.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
        out += `<path d="${tailD}" fill="none" stroke="${col}" stroke-width="${strokeW + 3.2}" stroke-linecap="round" opacity="0.26"/>`;
      }
    }

    // Projection future apres Maintenant
    const showProj = !isDim && (isFocus || focusId === "all");
    if (showProj) {
      const curU = t.used_percent;
      const rFast = typeof t.rate_recent_pct_per_h === "number" ? t.rate_recent_pct_per_h : (t.rate_avg_pct_per_h || 0);
      const rSlow = typeof t.rate_avg_pct_per_h === "number" ? t.rate_avg_pct_per_h : rFast;

      const projEnd = (rate) => {
        if (curU >= 100) return [xFutHrs(horizonHours), yOf(100)];
        if (rate <= 0.005) return [xFutHrs(horizonHours), yOf(curU)];
        const hrsTo100 = (100 - curU) / rate;
        if (hrsTo100 <= horizonHours) return [xFutHrs(hrsTo100), yOf(100)];
        return [xFutHrs(horizonHours), yOf(curU + rate * horizonHours)];
      };

      const pFast = projEnd(rFast);
      const pSlow = projEnd(rSlow);

      // Cone entre rythme recent et rythme moyen (pour le compte focalise ou le premier a risque)
      if (isFocus || (topRisk && topRisk.key === t.key)) {
        const coneD = `M${nowX.toFixed(1)},${yOf(curU).toFixed(1)} L${pFast[0].toFixed(1)},${pFast[1].toFixed(1)} L${pSlow[0].toFixed(1)},${pSlow[1].toFixed(1)} Z`;
        out += `<path d="${coneD}" fill="${col}" fill-opacity="0.14"/>`;
        out += `<line x1="${nowX.toFixed(1)}" y1="${yOf(curU).toFixed(1)}" x2="${pSlow[0].toFixed(1)}" y2="${pSlow[1].toFixed(1)}" stroke="${col}" stroke-width="1.35" stroke-dasharray="2 4" opacity="0.65"/>`;
      }
      out += `<line x1="${nowX.toFixed(1)}" y1="${yOf(curU).toFixed(1)}" x2="${pFast[0].toFixed(1)}" y2="${pFast[1].toFixed(1)}" stroke="${col}" stroke-width="${isFocus ? 2.4 : 1.9}" stroke-dasharray="6 4" opacity="${isDim ? 0.16 : 0.92}"/>`;

      // Marqueur de collision au mur 100 %
      if ((t.wall_status === "risk" || t.wall_status === "warn") && t.wall_eta_at) {
        const hrsWall = (t.wall_eta_at - now) / 3600;
        if (hrsWall > 0 && hrsWall <= horizonHours) {
          const hitX = xFutHrs(hrsWall);
          const rstHrs = t.resets_at && t.resets_at > now ? Math.min(horizonHours, (t.resets_at - now) / 3600) : horizonHours;
          const rstX = xFutHrs(rstHrs);
          if (rstX > hitX + 4 && (isFocus || !wallBadgeDrawn)) {
            out += `<rect x="${hitX.toFixed(1)}" y="${yOf(100)}" width="${(rstX - hitX).toFixed(1)}" height="12" fill="url(#utrajWallHatch)" stroke="var(--err-border)"/>`;
          }
          out += `<line x1="${hitX.toFixed(1)}" y1="${yOf(100)}" x2="${hitX.toFixed(1)}" y2="${padT + plotH}" stroke="var(--err)" stroke-width="1.1" stroke-dasharray="3 3" opacity="0.7"/>`;
          out += `<circle cx="${hitX.toFixed(1)}" cy="${yOf(100)}" r="4.6" fill="${t.wall_status === "risk" ? "var(--err-solid)" : "var(--warn-solid)"}" stroke="var(--surface)" stroke-width="1.8"/>`;

          if (isFocus || !wallBadgeDrawn) {
            wallBadgeDrawn = true;
            const shortWho = String(t.account_label || "").split("@")[0].slice(0, 14);
            const engTag = t.engine === "antigravity"
              ? (String(t.window || "").toLowerCase().includes("gemini") ? "Gemini" : "AG")
              : (t.engine === "claude" ? "Claude" : (t.engine === "codex" ? "Codex" : t.engine));
            const bTitle = `${engTag} · ${shortWho} : ${lang === "en" ? "Wall" : "Mur"} ${fmtShortTime(t.wall_eta_at, lang)}`;
            const bSub = t.wall_before_reset_secs
              ? `${formatDurShort(t.wall_before_reset_secs)} ${lang === "en" ? "before reset" : "avant reset"}`
              : "";
            const badgeW = Math.min(265, Math.max(195, Math.ceil(bTitle.length * 6.9) + 26));
            const badgeX = Math.min(W - badgeW - 14, Math.max(nowX + 6, hitX - 24));
            const badgeY = yOf(100) + 20;
            out += `<rect x="${badgeX.toFixed(1)}" y="${badgeY}" width="${badgeW.toFixed(1)}" height="${bSub ? 36 : 22}" rx="6" fill="var(--err-bg)" stroke="var(--err-border)"/>`;
            out += `<text x="${(badgeX + 9).toFixed(1)}" y="${badgeY + 14}" font-size="10.5" font-weight="700" fill="var(--err)">${esc(bTitle)}</text>`;
            if (bSub) {
              out += `<text x="${(badgeX + 9).toFixed(1)}" y="${badgeY + 28}" font-size="10" fill="var(--text-2)">${esc(bSub)}</text>`;
            }
          }
        }
      }
    }

    const lastPt = mapped[mapped.length - 1];
    out += `<circle cx="${lastPt[0].toFixed(1)}" cy="${lastPt[1].toFixed(1)}" r="${isFocus ? 4.8 : 3.8}" fill="${col}" stroke="var(--surface)" stroke-width="1.8" opacity="${opacity}"/>`;
  });

  out += `<line id="usageTrajHoverLine" x1="${nowX.toFixed(1)}" y1="${padT}" x2="${nowX.toFixed(1)}" y2="${padT + plotH}" stroke="var(--accent)" stroke-width="1.2" stroke-dasharray="3 3" visibility="hidden"/>`;
  out += `<rect id="usageTrajHoverCatch" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair"/>`;

  return {
    svgInner: out,
    meta: { W, H, padL, padR, padT, padB, plotW, plotH, nowX, futureW, pastStart, pastSecs, horizonHours },
  };
}

function renderTrajectoryCard(trajs, colorByKey, now, lang) {
  if (!trajs.length) return "";
  const focusId = trajState.focusKey;
  const focused = focusId !== "all" ? trajs.find((t) => t.key === focusId) : null;
  const urgentCount = trajs.filter((t) => t.wall_status === "risk" || t.wall_status === "warn").length;
  const hitCount = trajs.filter((t) => t.wall_status === "hit").length;

  let badgeHtml = `<span class="pill ok">${lang === "en" ? "No wall projected" : "Aucun mur prévu"}</span>`;
  if (urgentCount > 0) {
    badgeHtml = `<span class="pill err">${urgentCount} ${lang === "en" ? (urgentCount > 1 ? "walls before reset" : "wall before reset") : (urgentCount > 1 ? "murs avant reset" : "mur avant reset")}</span>`;
  } else if (hitCount > 0) {
    badgeHtml = `<span class="pill warn">${hitCount} ${lang === "en" ? "at 100 % wall" : "au mur 100 %"}</span>`;
  }

  // Etendue reelle d'historique collecte
  let oldestTs = now;
  for (const t of trajs) {
    if (t.points && t.points.length && t.points[0][0] < oldestTs) oldestTs = t.points[0][0];
  }
  const histSpanSecs = Math.max(0, now - oldestTs);
  const histNote = histSpanSecs < 1800
    ? (lang === "en" ? "Live history starting (samples every 15 min up to 7d)" : "Historique en démarrage (mesures toutes les 15 min jusqu'à 7 j)")
    : `${lang === "en" ? "Measured history" : "Historique mesuré"} : ${formatDurShort(histSpanSecs)}`;

  const headerHtml = `<div class="utraj-head">
    <div class="utraj-head-l">
      <h3 class="utraj-title">${lang === "en" ? "Usage trajectory & wall risk" : "Trajectoire de consommation et risque de mur"}</h3>
      ${badgeHtml}
    </div>
    <div class="utraj-ctrl" role="toolbar" aria-label="${lang === "en" ? "Chart controls" : "Contrôles de la courbe"}">
      <button class="utraj-btn${trajState.win === "7j" ? " active" : ""}" type="button" data-traj-win="7j">${lang === "en" ? "7 days" : "7 jours"}</button>
      <button class="utraj-btn${trajState.win === "24h" ? " active" : ""}" type="button" data-traj-win="24h">${lang === "en" ? "24 hours" : "24 heures"}</button>
      <button class="utraj-btn${trajState.showIdeal ? " active" : ""}" type="button" id="trajIdealBtn" aria-pressed="${trajState.showIdeal ? "true" : "false"}">${lang === "en" ? "Ideal pace" : "Rythme idéal"}</button>
      <button class="utraj-btn" type="button" id="trajCollapseBtn" aria-expanded="${trajState.collapsed ? "false" : "true"}">${trajState.collapsed ? (lang === "en" ? "Expand ▾" : "Déplier ▾") : (lang === "en" ? "Fold ▾" : "Replier ▾")}</button>
    </div>
  </div>`;

  if (trajState.collapsed) {
    return `<section class="utraj-card" id="usageTrajCard">${headerHtml}</section>`;
  }

  const pillsHtml = `<div class="utraj-filters">
    <div class="utraj-ctrl" role="toolbar" aria-label="${lang === "en" ? "Account series" : "Courbes d'abonnements"}">
      <button class="utraj-btn${focusId === "all" ? " active" : ""}" type="button" data-traj-focus="all">${lang === "en" ? "All tracked" : "Tous suivis"}</button>
      ${trajs.map((t) => {
        const col = colorByKey.get(t.key) || "var(--accent)";
        return `<button class="utraj-btn${focusId === t.key ? " active" : ""}" type="button" data-traj-focus="${esc(t.key)}"><span class="utraj-swatch" style="background:${col}"></span><span>${esc(trajDisplayName(t))} (${t.used_percent} %)</span></button>`;
      }).join("")}
    </div>
    <span class="utraj-note">${esc(histNote)}</span>
  </div>`;

  const built = buildTrajectorySvgHtml(trajs, colorByKey, now, lang);

  // Bandeau de synthese compact (1 ligne en mode global, ou focus + vitesse 24h en mode compte selectionne)
  let footerHtml = "";
  if (focused) {
    const accel = formatAccelBadge(focused, lang);
    const wall = formatWallLine(focused, now, lang);
    const rateTxt = typeof focused.rate_recent_pct_per_h === "number"
      ? `${lang === "en" ? "Recent" : "Récent"} : ${fmtRate(focused.rate_recent_pct_per_h, lang)} %/h`
      : (lang === "en" ? "Waiting for more samples" : "En attente de points récents");
    const avgTxt = typeof focused.rate_avg_pct_per_h === "number"
      ? ` · ${lang === "en" ? "7d avg" : "Moyenne"} : ${fmtRate(focused.rate_avg_pct_per_h, lang)} %/h`
      : "";
    footerHtml = `<div class="utraj-focus-bar">
      <div>
        <div style="font-weight:650">${esc(trajDisplayName(focused))} · <span class="u-${accel.tone}">${esc(accel.text)}</span></div>
        <div style="color:var(--muted);margin-top:2px">${esc(wall)} · ${esc(rateTxt)}${esc(avgTxt)}</div>
      </div>
      ${renderVelocityMiniBars(focused, lang)}
      <button class="utraj-btn" type="button" id="trajClearFocusBtn">${lang === "en" ? "Show all" : "Tout voir"}</button>
    </div>`;
  } else {
    const nextWall = [...trajs]
      .filter((t) => (t.wall_status === "risk" || t.wall_status === "warn") && t.wall_eta_at)
      .sort((a, b) => a.wall_eta_at - b.wall_eta_at)[0];
    const fastest = [...trajs]
      .filter((t) => typeof t.accel_ratio === "number" && t.accel_ratio >= 1.2)
      .sort((a, b) => b.accel_ratio - a.accel_ratio)[0];
    const wallSummary = nextWall
      ? `<span class="utraj-sum-item"><strong class="u-err">${lang === "en" ? "Next wall" : "Prochain mur"} :</strong> ${esc(trajDisplayName(nextWall))} (${esc(formatWallLine(nextWall, now, lang))})</span>`
      : `<span class="utraj-sum-item"><strong class="u-ok">${lang === "en" ? "Wall risk" : "Risque mur"} :</strong> ${lang === "en" ? "none before next reset" : "aucun mur prévu avant reset"}</span>`;
    const accelRatioTxt = fastest ? (fastest.accel_ratio > 9.9 ? ">10" : fmtRate(fastest.accel_ratio, lang)) : "";
    const accelSummary = fastest
      ? `<span class="utraj-sum-item"><strong class="u-warn">${lang === "en" ? "Fastest acceleration" : "Accélération"} :</strong> ${esc(trajDisplayName(fastest))} (x${accelRatioTxt})</span>`
      : `<span class="utraj-sum-item"><span class="u-muted">${lang === "en" ? "Click any curve or inline sparkline to inspect 24h velocity." : "Cliquez sur une micro-courbe ci-dessous pour isoler sa trajectoire et sa vitesse 24 h."}</span></span>`;
    footerHtml = `<div class="utraj-summary"><div class="utraj-summary-items">${wallSummary}${accelSummary}</div></div>`;
  }

  return `<section class="utraj-card" id="usageTrajCard" data-traj-meta='${esc(JSON.stringify(built.meta))}'>
    ${headerHtml}
    ${pillsHtml}
    <div class="utraj-stage" id="usageTrajStage">
      <svg class="utraj-svg" id="usageTrajSvg" viewBox="0 0 980 286" role="img" aria-label="${lang === "en" ? "Cumulative usage curve and wall projection" : "Courbe cumulée de consommation et projection vers le mur 100 %"}">${built.svgInner}</svg>
      <div class="utraj-tt" id="usageTrajTt"></div>
    </div>
    ${footerHtml}
  </section>`;
}

function wireTrajectoryHover(trajs, colorByKey, now, lang) {
  const card = document.getElementById("usageTrajCard");
  const svg = document.getElementById("usageTrajSvg");
  const catchRect = document.getElementById("usageTrajHoverCatch");
  const hoverLine = document.getElementById("usageTrajHoverLine");
  const tt = document.getElementById("usageTrajTt");
  const stage = document.getElementById("usageTrajStage");
  if (!card || !svg || !catchRect || !hoverLine || !tt || !stage) return;

  let meta;
  try { meta = JSON.parse(card.getAttribute("data-traj-meta") || "{}"); } catch { return; }
  const { W, padL, plotW, nowX, futureW, pastStart, pastSecs, horizonHours } = meta;
  const focusId = trajState.focusKey;

  catchRect.onmousemove = (e) => {
    const rect = svg.getBoundingClientRect();
    const sx = ((e.clientX - rect.left) / rect.width) * W;
    const clampedX = Math.max(padL, Math.min(padL + plotW, sx));
    hoverLine.setAttribute("x1", clampedX.toFixed(1));
    hoverLine.setAttribute("x2", clampedX.toFixed(1));
    hoverLine.setAttribute("visibility", "visible");

    const inFuture = clampedX > nowX;
    let headL = "";
    const headR = inFuture ? (lang === "en" ? "Projection" : "Projection") : (lang === "en" ? "Measured" : "Mesuré");
    const rows = [];

    if (!inFuture) {
      const frac = Math.max(0, Math.min(1, (clampedX - padL) / (nowX - padL)));
      const targetTs = Math.round(pastStart + frac * pastSecs);
      headL = formatDateTime(targetTs, lang);
      for (const t of trajs) {
        if (focusId !== "all" && focusId !== t.key) continue;
        const pts = t.points || [];
        if (!pts.length) continue;
        let best = pts[0];
        let bestDist = Math.abs(pts[0][0] - targetTs);
        for (const p of pts) {
          const d = Math.abs(p[0] - targetTs);
          if (d < bestDist) { best = p; bestDist = d; }
        }
        const valTxt = bestDist > pastSecs * 0.25 && targetTs < pts[0][0]
          ? "-"
          : `${best[1]} %`;
        const col = colorByKey.get(t.key) || "var(--accent)";
        rows.push(`<div class="utraj-tt-row"><span class="utraj-tt-name"><span class="utraj-swatch" style="background:${col}"></span>${esc(trajDisplayName(t))}</span><span class="utraj-tt-val">${valTxt}</span></div>`);
      }
    } else {
      const hrsAhead = ((clampedX - nowX) / futureW) * horizonHours;
      headL = `+${fmtRate(hrsAhead, lang)} h (${fmtShortTime(now + Math.round(hrsAhead * 3600), lang)})`;
      for (const t of trajs) {
        if (focusId !== "all" && focusId !== t.key) continue;
        const rate = typeof t.rate_recent_pct_per_h === "number" ? t.rate_recent_pct_per_h : (t.rate_avg_pct_per_h || 0);
        const est = Math.min(100, Math.round(t.used_percent + rate * hrsAhead));
        const lbl = est >= 100 ? (lang === "en" ? "100 % (Wall)" : "100 % (Mur)") : `${est} %`;
        const col = colorByKey.get(t.key) || "var(--accent)";
        rows.push(`<div class="utraj-tt-row"><span class="utraj-tt-name"><span class="utraj-swatch" style="background:${col}"></span>${esc(trajDisplayName(t))}</span><span class="utraj-tt-val">${lbl}</span></div>`);
      }
    }

    tt.innerHTML = `<div class="utraj-tt-head"><span>${esc(headL)}</span><span style="color:var(--muted);font-weight:500">${esc(headR)}</span></div>${rows.join("")}`;
    tt.classList.add("visible");
    const stRect = stage.getBoundingClientRect();
    const leftPx = Math.min(stRect.width - 235, Math.max(10, e.clientX - stRect.left + 14));
    const topPx = Math.max(8, Math.min(stRect.height - 120, e.clientY - stRect.top - 10));
    tt.style.left = `${leftPx}px`;
    tt.style.top = `${topPx}px`;
  };
  catchRect.onmouseleave = () => {
    hoverLine.setAttribute("visibility", "hidden");
    tt.classList.remove("visible");
  };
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
  const light = isLightTheme();
  const allTrajs = Array.isArray(data.trajectories) ? data.trajectories : [];
  const visibleTrajs = allTrajs.filter((t) => activeFilter === "all" || (activeFilter === "other" ? (t.engine === "cursor" || t.engine === "glm") : t.engine === activeFilter));
  if (trajState.focusKey !== "all" && !visibleTrajs.some((t) => t.key === trajState.focusKey)) {
    trajState.focusKey = "all";
  }
  const colorByKey = new Map();
  const engCounters = {};
  visibleTrajs.forEach((t) => {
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

    const subTrajs = trajsBySub.get(s.id) || [];
    const sparkHtml = subTrajs.length
      ? `<div class="u-spark-col" role="listbox" aria-label="${lang === "en" ? "Usage trajectory" : "Trajectoire"}">${subTrajs.map((t) => {
          const col = colorByKey.get(t.key) || "var(--accent)";
          const accel = formatAccelBadge(t, lang);
          const wallLine = formatWallLine(t, now, lang);
          const poolTag = subTrajs.length > 1 ? trajPoolTag(t) : "";
          const isFoc = trajState.focusKey === t.key;
          return `<div class="u-spark-item${isFoc ? " is-focused" : ""}" role="option" aria-selected="${isFoc ? "true" : "false"}" tabindex="0" data-spark-key="${esc(t.key)}" title="${lang === "en" ? "Click to focus on trajectory chart" : "Cliquer pour isoler sur la courbe du haut"}">
            ${renderInlineSparklineSvg(t, col, now)}
            <div class="u-spark-meta">
              <div class="u-spark-l1">${poolTag ? `<span class="u-muted">${esc(poolTag)} · </span>` : ""}<span class="u-${accel.tone}">${esc(accel.text)}</span></div>
              <div class="u-spark-l2">${esc(wallLine)}</div>
            </div>
          </div>`;
        }).join("")}</div>`
      : "";

    return `<div class="u-row${isActive ? " is-active" : ""}${subTrajs.length ? " has-spark" : ""}">
      <div class="u-who">
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap"><span class="u-email">${esc(s.account_label)}</span>${badge}${renderPlanBtn(s)}</div>
        ${chips}
      </div>
      ${gauges}
      ${sparkHtml}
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

  const trajSection = renderTrajectoryCard(visibleTrajs, colorByKey, now, lang);
  root.innerHTML = renderHeadroomCard(data, lang, refreshing) + trajSection + toolbar + paceLegend + `<div class="u-wrap">${sections.length ? sections.join("") : `<div class="empty-box">${lang === "en" ? "No subscriptions for this filter." : "Aucun abonnement pour ce filtre."}</div>`}</div>`;

  const wireTrajControls = () => {
    wireTrajectoryHover(visibleTrajs, colorByKey, now, lang);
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
    for (const fb of root.querySelectorAll("[data-traj-focus]")) {
      fb.onclick = () => {
        const k = fb.getAttribute("data-traj-focus") || "all";
        trajState.focusKey = trajState.focusKey === k && k !== "all" ? "all" : k;
        renderUsageView(ctx);
      };
    }
    const clearBtn = document.getElementById("trajClearFocusBtn");
    if (clearBtn) {
      clearBtn.onclick = () => {
        trajState.focusKey = "all";
        renderUsageView(ctx);
      };
    }
    for (const sp of root.querySelectorAll("[data-spark-key]")) {
      const pick = () => {
        const k = sp.getAttribute("data-spark-key") || "all";
        trajState.focusKey = trajState.focusKey === k ? "all" : k;
        if (trajState.focusKey !== "all" && trajState.collapsed) {
          trajState.collapsed = false;
          try { localStorage.setItem("bridget_usage_traj_collapsed", "0"); } catch {}
        }
        renderUsageView(ctx);
        const card = document.getElementById("usageTrajCard");
        if (card && trajState.focusKey !== "all") {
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
