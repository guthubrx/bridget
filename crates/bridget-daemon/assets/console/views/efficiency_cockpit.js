// Cockpit d'efficacite, de discipline des classes (S/A/B/C), de routage et de burn rate.
// Rendu 100 % natif (SVG + DOM), sans dependance externe ni style inline (CSP stricte).

import { renderUsageModeBar, wireUsageModeBarHandlers } from "./usage_analytics.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

function isLightTheme() {
  return document.documentElement.getAttribute("data-theme") === "light";
}

function fmtUsd(val, lang) {
  const n = Number(val) || 0;
  const digits = Math.abs(n) > 0 && Math.abs(n) < 0.01 ? 4 : 2;
  try {
    return `$${n.toLocaleString(lang === "en" ? "en-US" : "fr-FR", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}`;
  } catch {
    return `$${n.toFixed(digits)}`;
  }
}

function fmtPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "-";
  return `${Number(val).toFixed(1)} %`;
}

function fmtInt(val, lang) {
  const n = Math.round(Number(val) || 0);
  try {
    return n.toLocaleString(lang === "en" ? "en-US" : "fr-FR");
  } catch {
    return String(n);
  }
}

function fmtDuration(secs) {
  if (secs === null || secs === undefined) return "-";
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r > 0 ? `${m} min ${r} s` : `${m} min`;
}

function classColors(light) {
  return light
    ? { S: "#3b5bdb", A: "#0ca678", B: "#e67700", C: "#7950f2", other: "#64748b", ok: "#15803d", waste: "#dc2626", build: "#0f766e" }
    : { S: "#4f7cff", A: "#2dd4bf", B: "#f59e0b", C: "#a78bfa", other: "#94a3b8", ok: "#4ade80", waste: "#f87171", build: "#22d3ee" };
}

function svgDot(color, size = 8) {
  const r = (size / 2) - 0.5;
  const c = size / 2;
  return `<svg class="ua-dot" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle cx="${c}" cy="${c}" r="${r.toFixed(1)}" fill="${esc(color)}"/></svg>`;
}

function svgDualBar(pctTasks, pctCost, colTasks, colCost) {
  const wt = Math.max(pctTasks > 0 ? 1.5 : 0, Math.min(100, Number(pctTasks) || 0));
  const wc = Math.max(pctCost > 0 ? 1.5 : 0, Math.min(100, Number(pctCost) || 0));
  return `<svg class="ef-dual-bar" viewBox="0 0 100 14" preserveAspectRatio="none" aria-hidden="true">
    <rect x="0" y="0" width="100" height="5.5" rx="2.5" class="ua-micro-bg"/>
    ${wt > 0 ? `<rect x="0" y="0" width="${wt.toFixed(1)}" height="5.5" rx="2.5" fill="${esc(colTasks)}"/>` : ""}
    <rect x="0" y="8" width="100" height="5.5" rx="2.5" class="ua-micro-bg"/>
    ${wc > 0 ? `<rect x="0" y="8" width="${wc.toFixed(1)}" height="5.5" rx="2.5" fill="${esc(colCost)}"/>` : ""}
  </svg>`;
}

let lastTimelineState = null;
let lastBurnChartState = null;

function renderTimelineChart(series, step, lang, light) {
  const cols = classColors(light);
  const W = 860;
  const H = 232;
  const padL = 38;
  const padR = 40;
  const padT = 26;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  if (!series || !series.length || series.every((b) => (Number(b.total) || 0) === 0)) {
    lastTimelineState = null;
    return `<section class="ef-card"><div class="ua-muted-box">${lang === "en" ? "No task activity in this window." : "Aucune tâche sur cette fenêtre."}</div></section>`;
  }

  const maxTot = Math.max(4, ...series.map((b) => Number(b.total) || 0));
  const niceMax = maxTot <= 10 ? 10 : Math.ceil(maxTot / 10) * 10;
  const stepX = plotW / series.length;
  const barW = Math.max(2.5, Math.min(30, stepX * 0.66));

  const gridLines = [];
  for (let i = 0; i <= 4; i += 1) {
    const val = Math.round((niceMax * i) / 4);
    const y = padT + plotH - (val / niceMax) * plotH;
    gridLines.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" class="ef-grid-line"/>`);
    gridLines.push(`<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="ef-axis-lbl">${val}</text>`);
  }
  for (const pct of [0, 50, 100]) {
    const y = padT + plotH - (pct / 100) * plotH;
    gridLines.push(`<text x="${padL + plotW + 6}" y="${(y + 3).toFixed(1)}" text-anchor="start" class="ef-axis-ok">${pct}%</text>`);
  }

  const bars = [];
  const xLabels = [];
  const yieldPts = [];
  const buildLines = [];
  const maxLabels = 12;
  const labelEvery = Math.max(1, Math.ceil(series.length / maxLabels));

  series.forEach((b, i) => {
    const cx = padL + i * stepX + stepX / 2;
    const x = cx - barW / 2;
    let acc = 0;
    const stack = [
      [Number(b.cls_s) || 0, cols.S],
      [Number(b.cls_a) || 0, cols.A],
      [Number(b.cls_b) || 0, cols.B],
      [Number(b.cls_c) || 0, cols.C],
      [Number(b.cls_other) || 0, cols.other],
    ];
    for (const [cnt, col] of stack) {
      if (cnt > 0) {
        const y0 = padT + plotH - ((acc + cnt) / niceMax) * plotH;
        const bh = Math.max(1.2, (cnt / niceMax) * plotH);
        bars.push(`<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.5" fill="${col}" fill-opacity="0.88"/>`);
        acc += cnt;
      }
    }
    if (i % labelEvery === 0 || i === series.length - 1) {
      xLabels.push(`<text x="${cx.toFixed(1)}" y="${padT + plotH + 16}" text-anchor="middle" class="ef-axis-lbl">${esc(b.label)}</text>`);
    }
    if (b.yield_pct !== null && b.yield_pct !== undefined) {
      const py = padT + plotH - (Math.max(0, Math.min(100, Number(b.yield_pct))) / 100) * plotH;
      yieldPts.push({ i, cx, py, yld: Number(b.yield_pct) });
    }
    if (Array.isArray(b.builds_deployed) && b.builds_deployed.length > 0) {
      const shortIds = b.builds_deployed.map((m) => String(m.build_id || "").slice(0, 8)).filter(Boolean);
      buildLines.push(`<line x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${padT - 8}" y2="${padT + plotH}" stroke="${cols.build}" stroke-width="1.3" stroke-dasharray="3 3"/>`);
      if (shortIds.length) {
        buildLines.push(`<text x="${cx.toFixed(1)}" y="${padT - 11}" text-anchor="middle" fill="${cols.build}" class="ef-build-lbl">${esc(shortIds[0])}</text>`);
      }
    }
  });

  // Ligne de rendement utile reliant uniquement les creneaux non vides
  let pathD = "";
  const dots = [];
  yieldPts.forEach((pt, idx) => {
    pathD += `${idx === 0 ? "M" : "L"}${pt.cx.toFixed(1)},${pt.py.toFixed(1)} `;
    if (series.length <= 48) {
      dots.push(`<circle cx="${pt.cx.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="2.8" class="ef-yield-dot" stroke="${cols.ok}"/>`);
    }
  });

  lastTimelineState = { series, W, padL, plotW, step, lang };
  const stepLabel = step === "hour"
    ? (lang === "en" ? "Hourly" : "Horaire")
    : step === "month"
      ? (lang === "en" ? "Monthly" : "Mensuel")
      : (lang === "en" ? "Daily" : "Quotidien");

  return `<section class="ef-card">
    <div class="ef-card-head">
      <div>
        <h3 class="ua-section-title">${lang === "en" ? `Activity by class & useful yield (${stepLabel})` : `Activité par classe et rendement utile (${stepLabel})`}</h3>
        <div class="ef-readout mono" id="efTimelineReadout">${lang === "en" ? "Hover a slot for details" : "Survolez un créneau pour le détail"}</div>
      </div>
      <div class="ef-legend">
        <span class="ef-leg">${svgDot(cols.S, 8)}Classe S</span>
        <span class="ef-leg">${svgDot(cols.A, 8)}Classe A</span>
        <span class="ef-leg">${svgDot(cols.B, 8)}Classe B</span>
        <span class="ef-leg">${svgDot(cols.C, 8)}Classe C</span>
        <span class="ef-leg">${svgDot(cols.ok, 8)}${lang === "en" ? "Useful yield %" : "Rendement utile %"}</span>
        <span class="ef-leg">${svgDot(cols.build, 8)}${lang === "en" ? "Build deploy" : "Déploiement"}</span>
      </div>
    </div>
    <svg id="efTimelineSvg" class="ef-svg-main" viewBox="0 0 ${W} ${H}" role="img" aria-label="Activité et rendement">
      ${gridLines.join("")}
      ${buildLines.join("")}
      ${bars.join("")}
      ${pathD ? `<path d="${pathD}" fill="none" stroke="${cols.ok}" stroke-width="2"/>` : ""}
      ${dots.join("")}
      ${xLabels.join("")}
      <line id="efTimelineCross" x1="${padL}" x2="${padL}" y1="${padT}" y2="${padT + plotH}" class="ef-crosshair" visibility="hidden"/>
      <rect id="efTimelineHitbox" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" class="ef-hitbox"/>
    </svg>
  </section>`;
}

function renderBurnChart(series, lang, light) {
  const cols = classColors(light);
  const W = 440;
  const H = 188;
  const padL = 44;
  const padR = 10;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  if (!series || !series.length) {
    lastBurnChartState = null;
    return `<div class="ua-muted-box">${lang === "en" ? "No API cost samples in this window." : "Aucun échantillon de coût API sur cette fenêtre."}</div>`;
  }

  const maxUsd = Math.max(1, ...series.map((b) => Number(b.api_usd) || 0));
  const stepX = plotW / series.length;
  const barW = Math.max(2, Math.min(20, stepX * 0.68));
  const grid = [];
  for (let i = 0; i <= 3; i += 1) {
    const v = (maxUsd * i) / 3;
    const y = padT + plotH - (v / maxUsd) * plotH;
    const lbl = v >= 1000 ? `${(v / 1000).toFixed(1)}k$` : `${Math.round(v)}$`;
    grid.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" class="ef-grid-line"/>`);
    grid.push(`<text x="${padL - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="ef-axis-lbl">${lbl}</text>`);
  }

  const bars = [];
  const xLabels = [];
  const labelEvery = Math.max(1, Math.ceil(series.length / 7));
  series.forEach((b, i) => {
    const cx = padL + i * stepX + stepX / 2;
    const x = cx - barW / 2;
    const tot = Math.max(0, Number(b.api_usd) || 0);
    const w = Math.max(0, Math.min(tot, Number(b.wasted_usd) || 0));
    const u = Math.max(0, tot - w);
    const uh = (u / maxUsd) * plotH;
    const wh = (w / maxUsd) * plotH;
    if (u > 0) {
      bars.push(`<rect x="${x.toFixed(1)}" y="${(padT + plotH - uh).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, uh).toFixed(1)}" rx="1.2" fill="${cols.A}" fill-opacity="0.88"/>`);
    }
    if (w > 0) {
      bars.push(`<rect x="${x.toFixed(1)}" y="${(padT + plotH - uh - wh).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, wh).toFixed(1)}" rx="1.2" fill="${cols.waste}" fill-opacity="0.92"/>`);
    }
    if (i % labelEvery === 0 || i === series.length - 1) {
      xLabels.push(`<text x="${cx.toFixed(1)}" y="${padT + plotH + 15}" text-anchor="middle" class="ef-axis-lbl">${esc(b.label)}</text>`);
    }
  });

  lastBurnChartState = { series, W, padL, plotW, lang };
  return `<div>
    <div class="ef-subhead">
      <span class="ef-readout mono" id="efBurnReadout">${lang === "en" ? "Hover a bar for API value & waste" : "Survolez une barre pour la valeur API et le gaspillage"}</span>
      <span class="ef-legend">
        <span class="ef-leg">${svgDot(cols.A, 7)}${lang === "en" ? "Useful" : "Utile"}</span>
        <span class="ef-leg">${svgDot(cols.waste, 7)}${lang === "en" ? "Wasted" : "Gaspillé"}</span>
      </span>
    </div>
    <svg id="efBurnSvg" class="ef-svg-sub" viewBox="0 0 ${W} ${H}" role="img" aria-label="Burn rate API">
      ${grid.join("")}
      ${bars.join("")}
      ${xLabels.join("")}
      <line id="efBurnCross" x1="${padL}" x2="${padL}" y1="${padT}" y2="${padT + plotH}" class="ef-crosshair" visibility="hidden"/>
      <rect id="efBurnHitbox" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" class="ef-hitbox"/>
    </svg>
  </div>`;
}

export function renderEfficiencyCockpitPanel({
  efficiencyData,
  efficiencyLoading,
  windowDays,
  step,
  machineFilter,
  providerFilter,
  projectFilter,
  simParams,
  simResult,
  simLoading,
  lang,
}) {
  const light = isLightTheme();
  const cols = classColors(light);
  const avail = (efficiencyData && efficiencyData.filters_available) || { machines: [], providers: [], projects: [] };
  const activeStep = (step || (efficiencyData && efficiencyData.step) || (Number(windowDays) <= 1 ? "hour" : "day"));

  const baseBar = renderUsageModeBar({
    mode: "efficiency",
    windowDays: windowDays || 7,
    machineFilter: machineFilter || "all",
    providerFilter: providerFilter || "all",
    machines: avail.machines || [],
    providers: avail.providers || [],
    lang,
    showAnalyticsFilters: true,
  });

  const stepBtns = [
    ["hour", lang === "en" ? "Hourly" : "Horaire"],
    ["day", lang === "en" ? "Daily" : "Quotidien"],
    ["month", lang === "en" ? "Monthly" : "Mensuel"],
  ];

  const projList = [...(avail.projects || [])];
  if (projectFilter && projectFilter !== "all" && !projList.includes(projectFilter)) {
    projList.unshift(projectFilter);
  }
  const stepSubBar = `<div class="ef-controls-bar">
    <div class="ef-controls-left">
      <label class="ef-ctrl-lbl" for="efProjectSelect">${lang === "en" ? "Project" : "Projet"}</label>
      <select class="ua-select" id="efProjectSelect">
        <option value="all"${(projectFilter || "all") === "all" ? " selected" : ""}>${lang === "en" ? "All projects" : "Tous les projets"}</option>
        ${projList.map((p) => `<option value="${esc(p)}"${projectFilter === p ? " selected" : ""}>${esc(p)}</option>`).join("")}
      </select>
    </div>
    <div class="ef-controls-right">
      <span class="ef-ctrl-lbl">${lang === "en" ? "Granularity" : "Pas"}</span>
      <div class="ua-seg" role="group" aria-label="${lang === "en" ? "Time step" : "Pas temporel"}">
        ${stepBtns.map(([id, lbl]) => `<button type="button" class="ua-seg-btn${activeStep === id ? " active" : ""}" data-ef-step="${id}">${esc(lbl)}</button>`).join("")}
      </div>
    </div>
  </div>`;

  if (efficiencyLoading && !efficiencyData) {
    return `${baseBar}${stepSubBar}<div class="empty-box">${lang === "en" ? "Computing efficiency, routing and burn-rate metrics..." : "Calcul du cockpit d'efficacité, routage et burn rate en cours..."}</div>`;
  }

  if (!efficiencyData || efficiencyData.error) {
    const errTxt = (efficiencyData && efficiencyData.error) || (lang === "en" ? "Unavailable" : "Indisponible");
    return `${baseBar}${stepSubBar}<div class="empty-box">${esc(errTxt)} <button type="button" class="btn btn-sm" id="efRetryBtn">${lang === "en" ? "Retry" : "Réessayer"}</button></div>`;
  }

  const k = efficiencyData.kpis || {};
  const alerts = Array.isArray(efficiencyData.drift_alerts) ? efficiencyData.drift_alerts : [];
  const capNote = efficiencyData.step_capped_note
    ? `<div class="ef-note-banner">${esc(efficiencyData.step_capped_note)}</div>`
    : "";

  const alertsHtml = alerts.length
    ? `<div class="ef-alerts">
        ${alerts.map((a) => `<div class="ef-alert ef-alert-${esc(a.severity || "warn")}">
          <div class="ef-alert-main">
            <strong>${esc(a.title)}</strong>
            <div class="ef-alert-detail">${esc(a.detail)}</div>
            <div class="ef-alert-hint">${esc(a.action_hint)}</div>
          </div>
          <button type="button" class="btn btn-sm" data-ef-open-introspection="1">${lang === "en" ? "Open Introspection 24h" : "Introspection 24 h"}</button>
        </div>`).join("")}
      </div>`
    : "";

  const yldCls = k.useful_yield_pct !== null && k.useful_yield_pct >= 90 ? " ua-kpi-ok" : (k.useful_yield_pct !== null && k.useful_yield_pct < 75 ? " ef-kpi-bad" : "");
  const wasteCls = k.waste_pct !== null && k.waste_pct <= 5 ? " ua-kpi-ok" : (k.waste_pct !== null && k.waste_pct >= 15 ? " ef-kpi-bad" : " ef-kpi-warn");
  const sCls = k.class_s_task_pct > 25 ? " ef-kpi-warn" : " ua-kpi-ok";
  const fbCls = k.fallback_pct !== null && k.fallback_pct >= 30 ? " ef-kpi-warn" : "";

  const kpiCards = [
    {
      label: lang === "en" ? "Useful yield" : "Rendement utile",
      val: fmtPct(k.useful_yield_pct),
      sub: `${fmtInt(k.completed_ok, lang)} ok · ${fmtInt(k.failed, lang)} échec · ${fmtInt(k.cancelled, lang)} annul.`,
      cls: yldCls,
    },
    {
      label: lang === "en" ? `Throughput (${k.throughput_unit || "/j"})` : `Débit (${k.throughput_unit || "/j"})`,
      val: `${Number(k.throughput_per_step || 0).toFixed(1)} ${k.throughput_unit || ""}`,
      sub: `${fmtInt(k.total_tasks, lang)} tâches · médiane ${fmtDuration(k.median_duration_secs)}`,
      cls: "",
    },
    {
      label: lang === "en" ? "API waste" : "Gaspillage API",
      val: fmtPct(k.waste_pct),
      sub: `${fmtUsd(k.wasted_api_usd, lang)} perdus / ${fmtUsd(k.total_api_usd, lang)}`,
      cls: wasteCls,
    },
    {
      label: lang === "en" ? "Class S weight" : "Poids Classe S",
      val: `${Number(k.class_s_cost_pct || 0).toFixed(0)} % coût`,
      sub: `pour ${Number(k.class_s_task_pct || 0).toFixed(0)} % des tâches`,
      cls: sCls,
    },
    {
      label: lang === "en" ? "Router fallback" : "Taux de repli (fallback)",
      val: fmtPct(k.fallback_pct),
      sub: `Autonomie directe : ${fmtPct(k.autonomy_pct)}`,
      cls: fbCls,
    },
    {
      label: lang === "en" ? "First pass & alerts" : "Premier coup & signalements",
      val: fmtPct(k.first_pass_pct),
      sub: `${fmtInt(k.convergence_steps, lang)} étapes · ${fmtInt(k.signals_count, lang)} signalement${k.signals_count > 1 ? "s" : ""}`,
      cls: "",
    },
  ];

  const kpiHtml = `<div class="ua-kpi-grid ef-kpi-grid">
    ${kpiCards.map((c) => `<div class="ua-kpi">
      <div class="ua-kpi-lbl">${esc(c.label)}</div>
      <div class="ua-kpi-val mono${c.cls}">${esc(c.val)}</div>
      <div class="ua-kpi-sub">${esc(c.sub)}</div>
    </div>`).join("")}
  </div>`;

  const timelineHtml = renderTimelineChart(efficiencyData.series || [], activeStep, lang, light);
  const burnChartHtml = renderBurnChart(efficiencyData.series || [], lang, light);

  // Tableau burn rate % quotas
  const qRows = Array.isArray(efficiencyData.quota_burn) ? efficiencyData.quota_burn : [];
  const qCov = efficiencyData.quota_coverage_days;
  const qCovTxt = qCov !== null && qCov !== undefined
    ? (lang === "en" ? `Recorded coverage: ${qCov} d` : `Couverture mesurée : ${qCov} j`)
    : (lang === "en" ? "No quota history on this window" : "Aucun historique de quota sur cette fenêtre");

  const quotaTableHtml = qRows.length
    ? `<div class="ef-table-wrap">
        <table class="ef-table">
          <thead>
            <tr>
              <th>${lang === "en" ? "Account" : "Compte"}</th>
              <th>${lang === "en" ? "Window" : "Fenêtre"}</th>
              <th class="num">${lang === "en" ? "Left" : "Reste"}</th>
              <th class="num">%/h</th>
              <th class="num">%/j</th>
              <th class="num">${lang === "en" ? "Runway" : "Autonomie"}</th>
            </tr>
          </thead>
          <tbody>
            ${qRows.slice(0, 10).map((q) => {
              const hot = q.burn_per_hour >= 3.0 && q.current_remaining_pct <= 60;
              const runTxt = q.estimated_hours_left !== null && q.estimated_hours_left !== undefined
                ? (q.estimated_hours_left >= 48 ? `${(q.estimated_hours_left / 24).toFixed(1)} j` : `${q.estimated_hours_left.toFixed(0)} h`)
                : "-";
              return `<tr class="${hot ? "ef-row-warn" : ""}">
                <td><span class="ef-eng-tag">${esc(q.engine)}</span> ${esc(q.account_label)}</td>
                <td class="mono">${esc(q.window)}</td>
                <td class="num mono">${Number(q.current_remaining_pct).toFixed(0)} %</td>
                <td class="num mono">${Number(q.burn_per_hour).toFixed(2)}</td>
                <td class="num mono">${Number(q.burn_per_day).toFixed(1)}</td>
                <td class="num mono">${esc(runTxt)}</td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>`
    : `<div class="ua-muted-box">${esc(qCovTxt)}</div>`;

  // Paradoxe S / A / B / C
  const byClass = Array.isArray(efficiencyData.by_class) ? efficiencyData.by_class : [];
  const classBarsHtml = byClass.map((c) => {
    const col = cols[c.class_code] || cols.other;
    return `<div class="ef-cls-row">
      <div class="ef-cls-head">
        <span><strong>Classe ${esc(c.class_code)}</strong> <span class="ef-muted">(${esc(c.models_label)})</span></span>
        <span class="mono ef-cls-nums">${Number(c.task_share_pct).toFixed(0)} % tâches · ${Number(c.cost_share_pct).toFixed(1)} % coût · ${fmtPct(c.yield_pct)} ok</span>
      </div>
      ${svgDualBar(c.task_share_pct, c.cost_share_pct, cols.A, col)}
    </div>`;
  }).join("");

  // Matrice role x classe
  const roleRows = Array.isArray(efficiencyData.role_class_matrix) ? efficiencyData.role_class_matrix : [];
  const roleTableHtml = roleRows.length
    ? `<div class="ef-table-wrap">
        <table class="ef-table">
          <thead>
            <tr>
              <th>${lang === "en" ? "Role" : "Rôle"}</th>
              <th class="num">S</th>
              <th class="num">A</th>
              <th class="num">B</th>
              <th class="num">C</th>
              <th class="num">% S</th>
              <th class="num">${lang === "en" ? "Yield" : "Utile"}</th>
              <th class="num">${lang === "en" ? "API $" : "Coût API"}</th>
            </tr>
          </thead>
          <tbody>
            ${roleRows.map((r) => `<tr class="${r.role === "produce" && r.s_share_pct >= 35 ? "ef-row-warn" : ""}">
              <td>${esc(r.role_label)}</td>
              <td class="num mono">${r.cls_s}</td>
              <td class="num mono">${r.cls_a}</td>
              <td class="num mono">${r.cls_b}</td>
              <td class="num mono">${r.cls_c}</td>
              <td class="num mono">${Number(r.s_share_pct).toFixed(0)} %</td>
              <td class="num mono">${fmtPct(r.yield_pct)}</td>
              <td class="num mono">${fmtUsd(r.api_usd, lang)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>`
    : `<div class="ua-muted-box">${lang === "en" ? "No role breakdown." : "Aucune répartition par rôle."}</div>`;

  // Top S consumers
  const topS = Array.isArray(efficiencyData.top_s_consumers) ? efficiencyData.top_s_consumers : [];
  const topSHtml = topS.length
    ? `<div class="ef-top-s">
        <div class="ef-sub-title">${lang === "en" ? "Top Class S consumers" : "Principaux postes en Classe S"}</div>
        <div class="ef-table-wrap">
          <table class="ef-table">
            <thead><tr><th>Projet</th><th>Rôle</th><th>Modèle</th><th class="num">Tâches</th><th class="num">Coût API</th></tr></thead>
            <tbody>
              ${topS.slice(0, 5).map((s) => `<tr>
                <td>${esc(s.project)}</td>
                <td>${esc(s.role)}</td>
                <td class="mono">${esc(s.model)}</td>
                <td class="num mono">${s.tasks}</td>
                <td class="num mono">${fmtUsd(s.api_usd, lang)}</td>
              </tr>`).join("")}
            </tbody>
          </table>
        </div>
      </div>`
    : "";

  // Simulateur hors-ligne
  const sp = simParams || { produce_s_to_a_pct: 80, standalone_s_to_a_pct: 50, verify_s_to_a_pct: 100, escalation_to_s_pct: 20, preverify_a_to_b: true };
  const simSaved = simResult ? Number(simResult.saved_api_usd || 0) : 0;
  const simSavedPct = simResult ? Number(simResult.saved_pct || 0) : 0;
  const simDeltaCls = simSaved >= 0 ? "ua-kpi-ok" : "ef-kpi-bad";
  const simDeltaTxt = simSaved >= 0
    ? `-${fmtUsd(simSaved, lang)} (-${simSavedPct.toFixed(1)} %)`
    : `+${fmtUsd(Math.abs(simSaved), lang)} (+${Math.abs(simSavedPct).toFixed(1)} % surcoût)`;
  const simOutHtml = simLoading
    ? `<div class="ef-sim-result">${lang === "en" ? "Simulating on historical tasks..." : "Simulation en cours sur l'historique réel..."}</div>`
    : simResult
      ? `<div class="ef-sim-result">
          <div class="ef-sim-kpis">
            <div><span class="ef-muted">${lang === "en" ? "Current cost" : "Coût actuel"}</span><strong class="mono">${fmtUsd(simResult.baseline_api_usd, lang)}</strong></div>
            <div><span class="ef-muted">${lang === "en" ? "Simulated cost" : "Coût simulé"}</span><strong class="mono ${simDeltaCls}">${fmtUsd(simResult.simulated_api_usd, lang)}</strong></div>
            <div><span class="ef-muted">${simSaved >= 0 ? (lang === "en" ? "Estimated savings" : "Économie estimée") : (lang === "en" ? "Estimated extra cost" : "Surcoût estimé")}</span><strong class="mono ${simDeltaCls}">${esc(simDeltaTxt)}</strong></div>
            <div><span class="ef-muted">${lang === "en" ? "Class S share" : "Part Classe S"}</span><strong class="mono">${Number(simResult.baseline_s_task_pct).toFixed(0)} % -> ${Number(simResult.simulated_s_task_pct).toFixed(0)} %</strong></div>
          </div>
          <div class="ef-sim-note">${esc(simResult.assumptions_note)} (${fmtInt(simResult.migrated_tasks_count, lang)} tâches migrées, ${fmtInt(simResult.escalated_back_to_s_count, lang)} escaladées vers S).</div>
        </div>`
      : `<div class="ef-sim-note">${lang === "en" ? "Pick a preset or adjust sliders to replay this window without changing live settings." : "Choisissez un préréglage ou ajustez les curseurs pour rejouer cette fenêtre sans toucher aux réglages actifs."}</div>`;

  const simHtml = `<section class="ef-card">
    <div class="ef-card-head">
      <div>
        <h3 class="ua-section-title">${lang === "en" ? "Offline policy simulator (0 tokens)" : "Simulateur de politique de classes sur l'historique (0 jeton)"}</h3>
        <div class="ef-muted">${lang === "en" ? "Estimates savings before applying any rule in Introspection 24h." : "Estime l'économie réelle sur les tâches passées avant d'appliquer un réglage dans Introspection 24 h."}</div>
      </div>
      <div class="ef-preset-row">
        <button type="button" class="btn btn-sm" data-ef-preset="prudent">Prudent</button>
        <button type="button" class="btn btn-sm" data-ef-preset="equilibre">Équilibré</button>
        <button type="button" class="btn btn-sm" data-ef-preset="strict_a">Strict A par défaut</button>
        <button type="button" class="btn btn-sm btn-primary" id="efRunSimBtn">${lang === "en" ? "Run simulation" : "Simuler"}</button>
      </div>
    </div>
    <div class="ef-sim-grid">
      <label class="ef-slider-lbl">
        <span>Producteurs S -> A : <strong class="mono" id="efLblProd">${sp.produce_s_to_a_pct} %</strong></span>
        <input type="range" min="0" max="100" step="10" value="${sp.produce_s_to_a_pct}" id="efSliderProd"/>
      </label>
      <label class="ef-slider-lbl">
        <span>Autonomes S -> A : <strong class="mono" id="efLblStand">${sp.standalone_s_to_a_pct} %</strong></span>
        <input type="range" min="0" max="100" step="10" value="${sp.standalone_s_to_a_pct}" id="efSliderStand"/>
      </label>
      <label class="ef-slider-lbl">
        <span>Escalade A -> S sur échec : <strong class="mono" id="efLblEsc">${sp.escalation_to_s_pct} %</strong></span>
        <input type="range" min="0" max="60" step="5" value="${sp.escalation_to_s_pct}" id="efSliderEsc"/>
      </label>
      <label class="ef-check-lbl">
        <input type="checkbox" id="efCheckPreverify"${sp.preverify_a_to_b ? " checked" : ""}/>
        <span>Basculer les pré-vérifications A vers B</span>
      </label>
    </div>
    ${simOutHtml}
  </section>`;

  return `${baseBar}${stepSubBar}${capNote}
  <div class="ua-panel ef-panel">
    ${alertsHtml}
    ${kpiHtml}
    ${timelineHtml}
    <div class="ef-two-col">
      <section class="ef-card">
        <div class="ef-card-head">
          <h3 class="ua-section-title">${lang === "en" ? "Burn rate (API value & quota %)" : "Burn rate (valeur API & % quotas)"}</h3>
          <span class="ef-muted">${esc(qCovTxt)}</span>
        </div>
        ${burnChartHtml}
        <div class="ef-sub-title">${lang === "en" ? "Net quota burn per account (oscillation-filtered)" : "Rythme net par compte d'abonnement (filtré anti-oscillation)"}</div>
        ${quotaTableHtml}
      </section>
      <section class="ef-card">
        <div class="ef-card-head">
          <h3 class="ua-section-title">${lang === "en" ? "Class discipline & routing matrix" : "Discipline des classes et matrice de routage"}</h3>
          <span class="ef-legend">
            <span class="ef-leg">${svgDot(cols.A, 7)}% tâches</span>
            <span class="ef-leg">${svgDot(cols.S, 7)}% coût API</span>
          </span>
        </div>
        <div class="ef-cls-list">${classBarsHtml}</div>
        <div class="ef-sub-title">${lang === "en" ? "Role x Class matrix" : "Matrice Rôle x Classe"}</div>
        ${roleTableHtml}
        ${topSHtml}
      </section>
    </div>
    ${simHtml}
  </div>`;
}

export function wireEfficiencyCockpitHandlers(root, ctx) {
  wireUsageModeBarHandlers(root, ctx);
  if (!root) return;

  const projSel = root.querySelector("#efProjectSelect");
  if (projSel) {
    projSel.onchange = () => {
      if (typeof ctx.onEfficiencyProject === "function") ctx.onEfficiencyProject(projSel.value || "all");
    };
  }
  for (const btn of root.querySelectorAll("[data-ef-step]")) {
    btn.onclick = () => {
      const s = btn.getAttribute("data-ef-step");
      if (s && typeof ctx.onEfficiencyStep === "function") ctx.onEfficiencyStep(s);
    };
  }
  const retryBtn = root.querySelector("#efRetryBtn");
  if (retryBtn) {
    retryBtn.onclick = () => {
      if (typeof ctx.onEfficiencyRetry === "function") ctx.onEfficiencyRetry();
    };
  }
  for (const btn of root.querySelectorAll("[data-ef-open-introspection]")) {
    btn.onclick = () => {
      if (typeof ctx.onOpenIntrospection === "function") ctx.onOpenIntrospection();
    };
  }

  // Simulateur
  const readSliders = () => ({
    produce_s_to_a_pct: Number(root.querySelector("#efSliderProd")?.value || 80),
    standalone_s_to_a_pct: Number(root.querySelector("#efSliderStand")?.value || 50),
    verify_s_to_a_pct: 100,
    escalation_to_s_pct: Number(root.querySelector("#efSliderEsc")?.value || 20),
    preverify_a_to_b: Boolean(root.querySelector("#efCheckPreverify")?.checked),
  });
  for (const [id, lblId] of [["#efSliderProd", "#efLblProd"], ["#efSliderStand", "#efLblStand"], ["#efSliderEsc", "#efLblEsc"]]) {
    const inp = root.querySelector(id);
    const lbl = root.querySelector(lblId);
    if (inp && lbl) {
      inp.oninput = () => {
        lbl.textContent = `${inp.value} %`;
        if (typeof ctx.onUpdateSimParams === "function") ctx.onUpdateSimParams(readSliders());
      };
    }
  }
  const preChk = root.querySelector("#efCheckPreverify");
  if (preChk) {
    preChk.onchange = () => {
      if (typeof ctx.onUpdateSimParams === "function") ctx.onUpdateSimParams(readSliders());
    };
  }
  const presets = {
    prudent: { produce_s_to_a_pct: 70, standalone_s_to_a_pct: 30, verify_s_to_a_pct: 80, escalation_to_s_pct: 25, preverify_a_to_b: true },
    equilibre: { produce_s_to_a_pct: 85, standalone_s_to_a_pct: 60, verify_s_to_a_pct: 100, escalation_to_s_pct: 20, preverify_a_to_b: true },
    strict_a: { produce_s_to_a_pct: 100, standalone_s_to_a_pct: 90, verify_s_to_a_pct: 100, escalation_to_s_pct: 15, preverify_a_to_b: true },
  };
  for (const btn of root.querySelectorAll("[data-ef-preset]")) {
    btn.onclick = () => {
      const p = presets[btn.getAttribute("data-ef-preset")];
      if (p && typeof ctx.onRunSimulation === "function") ctx.onRunSimulation(p);
    };
  }
  const runSimBtn = root.querySelector("#efRunSimBtn");
  if (runSimBtn) {
    runSimBtn.onclick = () => {
      if (typeof ctx.onRunSimulation === "function") ctx.onRunSimulation(readSliders());
    };
  }

  // Hover interactif graphe principal
  if (lastTimelineState && lastTimelineState.series.length) {
    const svg = root.querySelector("#efTimelineSvg");
    const hit = root.querySelector("#efTimelineHitbox");
    const cross = root.querySelector("#efTimelineCross");
    const out = root.querySelector("#efTimelineReadout");
    if (svg && hit && cross && out) {
      const st = lastTimelineState;
      const defTxt = out.textContent;
      hit.onpointermove = (ev) => {
        const rect = svg.getBoundingClientRect();
        if (!rect.width) return;
        const svgX = ((ev.clientX - rect.left) / rect.width) * st.W;
        const ratio = Math.max(0, Math.min(1, (svgX - st.padL) / Math.max(1, st.plotW)));
        const idx = Math.min(st.series.length - 1, Math.floor(ratio * st.series.length));
        const b = st.series[idx];
        const stepX = st.plotW / st.series.length;
        const cx = st.padL + idx * stepX + stepX / 2;
        cross.setAttribute("x1", cx.toFixed(1));
        cross.setAttribute("x2", cx.toFixed(1));
        cross.setAttribute("visibility", "visible");
        const yTxt = b.yield_pct !== null && b.yield_pct !== undefined ? `${Number(b.yield_pct).toFixed(0)} % utile` : "0 terminée";
        const bld = Array.isArray(b.builds_deployed) && b.builds_deployed.length
          ? ` · Build ${b.builds_deployed.map((m) => String(m.build_id).slice(0, 8)).join(",")}`
          : "";
        out.textContent = `${b.label} : ${b.total} tâches (S:${b.cls_s} A:${b.cls_a} B:${b.cls_b} C:${b.cls_c}) · ${yTxt} · ${fmtUsd(b.api_usd, st.lang)}${bld}`;
      };
      hit.onpointerleave = () => {
        cross.setAttribute("visibility", "hidden");
        out.textContent = defTxt;
      };
    }
  }

  // Hover interactif burn rate
  if (lastBurnChartState && lastBurnChartState.series.length) {
    const svg = root.querySelector("#efBurnSvg");
    const hit = root.querySelector("#efBurnHitbox");
    const cross = root.querySelector("#efBurnCross");
    const out = root.querySelector("#efBurnReadout");
    if (svg && hit && cross && out) {
      const st = lastBurnChartState;
      const defTxt = out.textContent;
      hit.onpointermove = (ev) => {
        const rect = svg.getBoundingClientRect();
        if (!rect.width) return;
        const svgX = ((ev.clientX - rect.left) / rect.width) * st.W;
        const ratio = Math.max(0, Math.min(1, (svgX - st.padL) / Math.max(1, st.plotW)));
        const idx = Math.min(st.series.length - 1, Math.floor(ratio * st.series.length));
        const b = st.series[idx];
        const stepX = st.plotW / st.series.length;
        const cx = st.padL + idx * stepX + stepX / 2;
        cross.setAttribute("x1", cx.toFixed(1));
        cross.setAttribute("x2", cx.toFixed(1));
        cross.setAttribute("visibility", "visible");
        out.textContent = `${b.label} : ${fmtUsd(b.api_usd, st.lang)} total · ${fmtUsd(b.wasted_usd, st.lang)} gaspillé`;
      };
      hit.onpointerleave = () => {
        cross.setAttribute("visibility", "hidden");
        out.textContent = defTxt;
      };
    }
  }
}
