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
    ? { S: "#3b5bdb", A: "#0ca678", B: "#e67700", C: "#7950f2", other: "#64748b", ok: "#15803d", waste: "#dc2626", cost: "#d97706", build: "#0f766e", info: "#0284c7", accent: "#3655b3" }
    : { S: "#4f7cff", A: "#2dd4bf", B: "#f59e0b", C: "#a78bfa", other: "#94a3b8", ok: "#4ade80", waste: "#f87171", cost: "#f59e0b", build: "#22d3ee", info: "#38bdf8", accent: "#6c88e8" };
}

function sevColor(sev, cols) {
  if (sev === "bad") return cols.waste;
  if (sev === "info") return cols.info;
  return cols.cost;
}

function svgDot(color, size = 8) {
  const r = (size / 2) - 0.5;
  const c = size / 2;
  return `<svg class="ua-dot" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle cx="${c}" cy="${c}" r="${r.toFixed(1)}" fill="${esc(color)}"/></svg>`;
}

function renderLegendItem(color, label, title, desc, size = 8) {
  return `<span class="ef-leg ef-leg-help" tabindex="0">
    <span class="ef-leg-head">${svgDot(color, size)}<span>${esc(label)}</span></span>
    <span class="ef-tip-pop" role="tooltip"><strong>${esc(title)}</strong><span>${esc(desc)}</span></span>
  </span>`;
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

// Conversion exacte coordonnees ecran -> repere viewBox SVG (immunisee contre max-height/letterboxing)
function clientXToSvgX(svg, clientX, fallbackW) {
  if (svg && typeof svg.createSVGPoint === "function" && typeof svg.getScreenCTM === "function") {
    const ctm = svg.getScreenCTM();
    if (ctm && typeof ctm.inverse === "function") {
      const pt = svg.createSVGPoint();
      pt.x = clientX;
      pt.y = 0;
      const local = pt.matrixTransform(ctm.inverse());
      if (Number.isFinite(local.x)) return local.x;
    }
  }
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return 0;
  return ((clientX - rect.left) / rect.width) * fallbackW;
}

function selectNonOverlappingXLabels(series, padL, plotW, approxLabelW, minGap = 12, maxLabels = 12) {
  const n = series.length;
  if (n === 0) return [];
  const stepX = plotW / n;
  const cxOf = (i) => padL + i * stepX + stepX / 2;
  const half = approxLabelW / 2;
  const placed = [];

  const firstCx = cxOf(0);
  const firstStart = firstCx - half < padL;
  const firstBox = firstStart
    ? { i: 0, x: padL, anchor: "start", left: padL, right: padL + approxLabelW }
    : { i: 0, x: firstCx, anchor: "middle", left: firstCx - half, right: firstCx + half };
  placed.push(firstBox);

  let lastBox = null;
  if (n > 1) {
    const lastCx = cxOf(n - 1);
    const lastEnd = lastCx + half > padL + plotW;
    const cand = lastEnd
      ? { i: n - 1, x: padL + plotW, anchor: "end", left: padL + plotW - approxLabelW, right: padL + plotW }
      : { i: n - 1, x: lastCx, anchor: "middle", left: lastCx - half, right: lastCx + half };
    if (cand.left >= firstBox.right + minGap) {
      lastBox = cand;
    }
  }

  const labelEvery = Math.max(1, Math.ceil(n / maxLabels));
  let prevRight = firstBox.right;
  for (let i = labelEvery; i < n - 1; i += labelEvery) {
    const cx = cxOf(i);
    const left = cx - half;
    const right = cx + half;
    if (left < prevRight + minGap) continue;
    if (lastBox && right + minGap > lastBox.left) continue;
    placed.push({ i, x: cx, anchor: "middle", left, right });
    prevRight = right;
  }
  if (lastBox) placed.push(lastBox);
  return placed;
}

function deployCountText(n, en) {
  return en ? `${n} deploy${n > 1 ? "s" : ""}` : `${n} déploiement${n > 1 ? "s" : ""}`;
}

function renderDeployMarkers(series, padL, plotW, topT, botEnd, buildColor, en) {
  const stepX = plotW / series.length;
  const deploySlots = [];
  series.forEach((b, i) => {
    if (Array.isArray(b.builds_deployed) && b.builds_deployed.length > 0) {
      const shortIds = b.builds_deployed.map((m) => String(m.build_id || "").slice(0, 8)).filter(Boolean);
      if (shortIds.length) {
        deploySlots.push({
          i,
          cx: padL + i * stepX + stepX / 2,
          shortIds,
          text: deployCountText(shortIds.length, en),
        });
      }
    }
  });
  if (!deploySlots.length) return [];

  const dense = deploySlots.length > 12;
  const lineOpacity = dense ? "0.30" : "0.62";
  const out = [];
  for (const s of deploySlots) {
    out.push(`<line x1="${s.cx.toFixed(1)}" x2="${s.cx.toFixed(1)}" y1="${topT - 4}" y2="${botEnd}" stroke="${buildColor}" stroke-opacity="${lineOpacity}" stroke-width="1.15" stroke-dasharray="3 3"/>`);
    out.push(`<circle cx="${s.cx.toFixed(1)}" cy="${topT - 4}" r="1.9" fill="${buildColor}" fill-opacity="0.85"/>`);
  }

  const placedBoxes = [];
  const minGap = 10;
  const tryPlace = (s) => {
    const w = Math.max(46, s.text.length * 5.6 + 6);
    const half = w / 2;
    let x = s.cx;
    let anchor = "middle";
    let left = x - half;
    let right = x + half;
    if (right > padL + plotW) {
      x = Math.min(padL + plotW, Math.max(padL + w, s.cx));
      anchor = "end";
      right = x;
      left = x - w;
    } else if (left < padL) {
      x = Math.max(padL, s.cx);
      anchor = "start";
      left = x;
      right = x + w;
    }
    for (const b of placedBoxes) {
      if (!(right + minGap <= b.left || left >= b.right + minGap)) return;
    }
    placedBoxes.push({ left, right });
    out.push(`<text x="${x.toFixed(1)}" y="${topT - 10}" text-anchor="${anchor}" fill="${buildColor}" class="ef-build-lbl">${esc(s.text)}</text>`);
  };

  tryPlace(deploySlots[deploySlots.length - 1]);
  if (deploySlots.length > 1) tryPlace(deploySlots[0]);
  for (let k = deploySlots.length - 2; k >= 1; k -= 1) {
    tryPlace(deploySlots[k]);
  }
  return out;
}

// Etat interactif local du graphe miroir (bascules sans nouvel appel API)
const mirrorUiState = {
  taskMode: "class",   // "class" | "outcome"
  costMode: "total",   // "total" | "unit"
  activeDiag: null,    // code diagnostic clique pour surlignage
};
let lastMirrorState = null;

function bucketHasDiag(b, code) {
  return Array.isArray(b.diagnostics) && b.diagnostics.some((d) => d.code === code);
}

function renderMirrorSvgMarkup(series, step, lang, light) {
  const cols = classColors(light);
  const W = 860;
  const padL = 48;
  const padR = 44;
  const topT = 26;
  const topH = 132;
  const zeroY = topT + topH;
  const botH = 92;
  const botEnd = zeroY + botH;
  const dotY = botEnd + 11;
  const lblY = botEnd + 27;
  const H = lblY + 8;
  const plotW = W - padL - padR;

  const maxTot = Math.max(4, ...series.map((b) => Number(b.total) || 0));
  const niceMaxT = maxTot <= 10 ? 10 : Math.ceil(maxTot / 10) * 10;

  const costVals = series.map((b) => {
    const tot = Math.max(0, Number(b.api_usd) || 0);
    const w = Math.max(0, Math.min(tot, Number(b.wasted_usd) || 0));
    const u = Math.max(0, tot - w);
    const ok = Number(b.ok) || 0;
    if (mirrorUiState.costMode === "unit") {
      if (ok > 0) return { u: u / ok, w: w / ok, tot: tot / ok };
      return { u: 0, w: 0, tot: 0 };
    }
    return { u, w, tot };
  });
  const rawMaxC = Math.max(mirrorUiState.costMode === "unit" ? 1 : 2, ...costVals.map((c) => c.tot));
  const niceMaxC = mirrorUiState.costMode === "unit"
    ? Math.ceil(rawMaxC * 2) / 2
    : (rawMaxC <= 10 ? 10 : Math.ceil(rawMaxC / 10) * 10);

  const stepX = plotW / series.length;
  const barW = Math.max(2.2, Math.min(28, stepX * 0.66));
  const activeDiag = mirrorUiState.activeDiag;
  const en = lang === "en";

  const gridLines = [];
  gridLines.push(`<text x="${padL - 6}" y="12" text-anchor="end" class="ef-axis-unit">${en ? "Tasks ↑" : "Tâches ↑"}</text>`);
  gridLines.push(`<text x="${padL + plotW + 6}" y="12" text-anchor="start" class="ef-axis-ok">${en ? "Yield %" : "Utile %"}</text>`);
  gridLines.push(`<text x="${padL - 6}" y="${(botEnd + 16).toFixed(1)}" text-anchor="end" class="ef-axis-cost">${mirrorUiState.costMode === "unit" ? "$/ok ↓" : "API $ ↓"}</text>`);

  for (const frac of [0.5, 1]) {
    const val = Math.round(niceMaxT * frac);
    const y = zeroY - frac * topH;
    gridLines.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" class="ef-grid-line"/>`);
    gridLines.push(`<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="ef-axis-lbl">${val}</text>`);
  }
  for (const pct of [50, 100]) {
    const y = zeroY - (pct / 100) * topH;
    gridLines.push(`<text x="${padL + plotW + 6}" y="${(y + 3).toFixed(1)}" text-anchor="start" class="ef-axis-ok">${pct}%</text>`);
  }
  for (const frac of [0.5, 1]) {
    const v = niceMaxC * frac;
    const y = zeroY + frac * botH;
    const lbl = v >= 1000 ? `${(v / 1000).toFixed(1)}k$` : (mirrorUiState.costMode === "unit" ? `${v.toFixed(1)}$` : `${Math.round(v)}$`);
    gridLines.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" class="ef-grid-line"/>`);
    gridLines.push(`<text x="${padL - 6}" y="${(y + 3).toFixed(1)}" text-anchor="end" class="ef-axis-cost">${lbl}</text>`);
  }
  gridLines.push(`<line x1="${padL}" x2="${padL + plotW}" y1="${zeroY.toFixed(1)}" y2="${zeroY.toFixed(1)}" class="ef-zero-line"/>`);
  gridLines.push(`<text x="${padL - 6}" y="${(zeroY + 3).toFixed(1)}" text-anchor="end" class="ef-axis-lbl">0</text>`);

  const highlights = [];
  const bars = [];
  const yieldPts = [];
  const diagDots = [];

  series.forEach((b, i) => {
    const cx = padL + i * stepX + stepX / 2;
    const x = cx - barW / 2;
    const matched = !activeDiag || bucketHasDiag(b, activeDiag);
    const dim = activeDiag && !matched ? 0.22 : 1.0;

    if (activeDiag && matched) {
      highlights.push(`<rect x="${(padL + i * stepX + 0.5).toFixed(1)}" y="${topT}" width="${Math.max(2, stepX - 1).toFixed(1)}" height="${(botEnd - topT).toFixed(1)}" rx="2" fill="${cols.accent}" fill-opacity="0.13"/>`);
    }

    // Moitie haute : barres taches (par classe OU reussies/echecs/annulees)
    let acc = 0;
    const topStack = mirrorUiState.taskMode === "outcome"
      ? [
          [Number(b.ok) || 0, cols.A],
          [Number(b.failed) || 0, cols.waste],
          [Number(b.cancelled) || 0, cols.B],
          [Number(b.running) || 0, cols.other],
        ]
      : [
          [Number(b.cls_s) || 0, cols.S],
          [Number(b.cls_a) || 0, cols.A],
          [Number(b.cls_b) || 0, cols.B],
          [Number(b.cls_c) || 0, cols.C],
          [Number(b.cls_other) || 0, cols.other],
        ];
    for (const [cnt, col] of topStack) {
      if (cnt > 0) {
        const y0 = zeroY - ((acc + cnt) / niceMaxT) * topH;
        const bh = Math.max(1.2, (cnt / niceMaxT) * topH);
        bars.push(`<rect x="${x.toFixed(1)}" y="${y0.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="1.2" fill="${col}" fill-opacity="${(0.88 * dim).toFixed(2)}"/>`);
        acc += cnt;
      }
    }

    if (b.yield_pct !== null && b.yield_pct !== undefined) {
      const py = zeroY - (Math.max(0, Math.min(100, Number(b.yield_pct))) / 100) * topH;
      yieldPts.push({ cx, py });
    }

    // Moitie basse en miroir : cout utile + gaspille (Total $ ou $/tache reussie)
    const cv = costVals[i];
    const uh = Math.min(botH, (cv.u / niceMaxC) * botH);
    const wh = Math.min(botH - uh, (cv.w / niceMaxC) * botH);
    if (uh > 0) {
      bars.push(`<rect x="${x.toFixed(1)}" y="${(zeroY + 1).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.2, uh).toFixed(1)}" rx="1.2" fill="${cols.cost}" fill-opacity="${(0.74 * dim).toFixed(2)}"/>`);
    }
    if (wh > 0) {
      bars.push(`<rect x="${x.toFixed(1)}" y="${(zeroY + 1 + uh).toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.4, wh).toFixed(1)}" rx="1.2" fill="${cols.waste}" fill-opacity="${(0.92 * dim).toFixed(2)}"/>`);
    }

    // Pastille de diagnostic algorithmique sous l'axe
    if (Array.isArray(b.diagnostics) && b.diagnostics.length > 0) {
      const topSev = b.diagnostics.some((d) => d.severity === "bad")
        ? "bad"
        : (b.diagnostics.some((d) => d.severity === "warn") ? "warn" : "info");
      const r = activeDiag && matched ? 3.8 : 2.7;
      diagDots.push(`<circle cx="${cx.toFixed(1)}" cy="${dotY.toFixed(1)}" r="${r}" fill="${sevColor(topSev, cols)}" fill-opacity="${dim.toFixed(2)}"/>`);
    }
  });

  const buildLines = renderDeployMarkers(series, padL, plotW, topT, botEnd, cols.build, en);
  const xLabels = selectNonOverlappingXLabels(series, padL, plotW, 64, 14, 10).map(
    (p) => `<text x="${p.x.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="${p.anchor}" class="ef-axis-lbl">${esc(series[p.i].label)}</text>`,
  );

  let pathD = "";
  const dots = [];
  yieldPts.forEach((pt, idx) => {
    pathD += `${idx === 0 ? "M" : "L"}${pt.cx.toFixed(1)},${pt.py.toFixed(1)} `;
    if (series.length <= 48) {
      dots.push(`<circle cx="${pt.cx.toFixed(1)}" cy="${pt.py.toFixed(1)}" r="2.6" class="ef-yield-dot" stroke="${cols.ok}"/>`);
    }
  });

  return {
    W, H, padL, plotW, topT, botEnd,
    svgInner: `${gridLines.join("")}
      ${highlights.join("")}
      ${buildLines.join("")}
      ${bars.join("")}
      ${pathD ? `<path d="${pathD}" fill="none" stroke="${cols.ok}" stroke-width="${series.length > 48 ? "1.6" : "2"}" stroke-opacity="${activeDiag ? "0.55" : "1"}"/>` : ""}
      ${dots.join("")}
      ${diagDots.join("")}
      ${xLabels.join("")}
      <line id="efMirrorCross" x1="${padL}" x2="${padL}" y1="${topT}" y2="${botEnd}" class="ef-crosshair" visibility="hidden"/>
      <rect id="efMirrorHitbox" x="${padL}" y="${topT}" width="${plotW}" height="${(botEnd - topT + 18).toFixed(1)}" fill="transparent" class="ef-hitbox"/>`,
  };
}

function renderMirrorLegendHtml(cols, en) {
  const topLeg = mirrorUiState.taskMode === "outcome"
    ? [
        renderLegendItem(cols.A, en ? "Succeeded" : "Réussies", en ? "Succeeded tasks" : "Tâches réussies", en ? "Tasks that finished with a usable result." : "Tâches terminées ayant livré un résultat exploitable."),
        renderLegendItem(cols.waste, en ? "Failed" : "Échecs", en ? "Failed tasks" : "Tâches en échec", en ? "Tasks stopped by an error, quota limit or timeout." : "Tâches arrêtées sur une erreur, une limite d'abonnement ou un délai dépassé."),
        renderLegendItem(cols.B, en ? "Cancelled" : "Annulées", en ? "Cancelled tasks" : "Tâches annulées", en ? "Tasks cancelled before completion." : "Tâches interrompues avant leur fin sans livrer de résultat."),
      ]
    : [
        renderLegendItem(cols.S, en ? "Class S" : "Classe S", en ? "Class S (top models)" : "Classe S (modèles les plus puissants)", en ? "Reserved for critical or complex work, or retries after failure. Highest cost per task." : "Modèles les plus puissants et les plus coûteux, réservés aux tâches critiques, complexes ou aux reprises après échec."),
        renderLegendItem(cols.A, en ? "Class A" : "Classe A", en ? "Class A (default models)" : "Classe A (modèles par défaut)", en ? "Recommended default for development, bug fixes and standard reviews. Best balance of quality and cost." : "Modèles principaux recommandés par défaut pour le développement, les corrections et les revues courantes. Meilleur équilibre qualité et coût."),
        renderLegendItem(cols.B, en ? "Class B" : "Classe B", en ? "Class B (fast models)" : "Classe B (modèles rapides)", en ? "Lightweight models for simple tasks, repetitive batches and pre-checks." : "Modèles rapides et légers pour les tâches simples, les lots répétitifs et les pré-vérifications."),
        renderLegendItem(cols.C, en ? "Class C" : "Classe C", en ? "Class C (economy models)" : "Classe C (modèles très économiques)", en ? "Ultra-light models for quick, basic checks." : "Modèles très économiques réservés aux vérifications rapides et opérations basiques."),
      ];
  return [
    ...topLeg,
    renderLegendItem(cols.ok, en ? "Useful yield %" : "Rendement utile %", en ? "Useful yield" : "Rendement utile", en ? "Share of finished tasks that delivered a usable result instead of failing or being cancelled. Running tasks are excluded until finished." : "Part des tâches terminées qui ont livré un résultat exploitable, par opposition aux tâches en échec ou annulées. Les tâches encore en cours ne sont pas comptées tant qu'elles ne sont pas finies."),
    renderLegendItem(cols.cost, en ? "Useful cost" : "Coût utile", en ? "Useful API spend" : "Dépense utile (bas)", en ? "Estimated API value of tasks that completed with a usable result, shown downward in mirror (total or per succeeded task)." : "Valeur API estimée des tâches terminées avec un résultat exploitable, affichée vers le bas en miroir (en total ou rapportée à chaque tâche réussie)."),
    renderLegendItem(cols.waste, en ? "Wasted" : "Gaspillé", en ? "Wasted API spend" : "Dépense gaspillée (bas)", en ? "Estimated API value of failed or cancelled tasks without a result (errors, quota hits, timeouts or cancellations)." : "Valeur API estimée des tâches terminées en échec ou annulées sans livrer de résultat. En mode $/tâche réussie, elle montre le surcoût ajouté à chaque livraison réussie."),
    renderLegendItem(cols.build, en ? "Build deploy" : "Déploiement", en ? "Bridget deployment" : "Mise en production Bridget", en ? "Vertical dashed line marking a new Bridget release so you can compare yield and cost right before and after." : "Trait vertical signalant la mise en production d'une nouvelle version de Bridget pour comparer rendement et coût juste avant et après."),
  ].join("");
}

function renderPeriodDiagnosticsBar(periodDiags, cols, en) {
  if (!Array.isArray(periodDiags) || !periodDiags.length) {
    return `<div class="ef-diag-bar"><span class="ef-diag-lbl">${en ? "Detected bottlenecks:" : "Freins détectés :"}</span><span class="ef-muted">${en ? "No recurring incident detected on this window." : "Aucun incident récurrent détecté sur cette fenêtre."}</span></div>`;
  }
  const pills = periodDiags.map((d) => {
    const active = mirrorUiState.activeDiag === d.code;
    return `<button type="button" class="ef-diag-pill${active ? " active" : ""}" data-ef-diag="${esc(d.code)}">
      ${svgDot(sevColor(d.severity, cols), 7)}<span>${esc(d.label)}</span><span class="ef-diag-cnt mono">${d.events_count} (${d.buckets_count} cr.)</span>
    </button>`;
  }).join("");
  return `<div class="ef-diag-bar">
    <span class="ef-diag-lbl">${en ? "Detected bottlenecks (click to highlight):" : "Freins détectés (cliquer pour surligner) :"}</span>
    ${pills}
  </div>`;
}

function renderUnifiedMirrorCard(series, periodDiags, step, lang, light) {
  const cols = classColors(light);
  const en = lang === "en";
  if (!series || !series.length || series.every((b) => (Number(b.total) || 0) === 0)) {
    lastMirrorState = null;
    return `<section class="ef-card"><div class="ua-muted-box">${en ? "No task activity in this window." : "Aucune tâche sur cette fenêtre."}</div></section>`;
  }

  const m = renderMirrorSvgMarkup(series, step, lang, light);
  lastMirrorState = { series, periodDiags, W: m.W, padL: m.padL, plotW: m.plotW, step, lang, light };
  const stepLabel = step === "hour"
    ? (en ? "Hourly" : "Horaire")
    : step === "month"
      ? (en ? "Monthly" : "Mensuel")
      : (en ? "Daily" : "Quotidien");

  return `<section class="ef-card" id="efMirrorCard">
    <div class="ef-card-head">
      <div>
        <h3 class="ua-section-title">${en ? `Production, useful yield & cost mirror (${stepLabel})` : `Miroir production, rendement utile et coût (${stepLabel})`}</h3>
        <div class="ef-readout mono" id="efMirrorReadout">${en ? "Hover any slot for full breakdown & automatic diagnostics" : "Survolez un créneau pour le détail complet et les diagnostics automatiques"}</div>
      </div>
      <div class="ef-mirror-ctrls">
        <div class="ua-seg" role="group" aria-label="${en ? "Top bars mode" : "Affichage des tâches"}">
          <button type="button" class="ua-seg-btn${mirrorUiState.taskMode === "class" ? " active" : ""}" data-ef-task-mode="class">${en ? "Classes S/A/B/C" : "Classes S/A/B/C"}</button>
          <button type="button" class="ua-seg-btn${mirrorUiState.taskMode === "outcome" ? " active" : ""}" data-ef-task-mode="outcome">${en ? "Succeeded / Lost" : "Réussies / Perdues"}</button>
        </div>
        <div class="ua-seg" role="group" aria-label="${en ? "Bottom cost mode" : "Affichage du coût"}">
          <button type="button" class="ua-seg-btn${mirrorUiState.costMode === "total" ? " active" : ""}" data-ef-cost-mode="total">${en ? "Cost: Total ($)" : "Bas : Total ($)"}</button>
          <button type="button" class="ua-seg-btn${mirrorUiState.costMode === "unit" ? " active" : ""}" data-ef-cost-mode="unit">${en ? "Cost: $/ok task" : "Bas : $/tâche réussie"}</button>
        </div>
      </div>
    </div>
    <div class="ef-legend ef-mirror-legend" id="efMirrorLegend">${renderMirrorLegendHtml(cols, en)}</div>
    <div class="ef-chart-stage" id="efMirrorStage">
      <svg id="efMirrorSvg" class="ef-svg-mirror" viewBox="0 0 ${m.W} ${m.H}" role="img" aria-label="${en ? "Unified tasks, yield and cost mirror chart" : "Graphe miroir unifié tâches, rendement et coût"}">
        ${m.svgInner}
      </svg>
      <div class="ef-hover-pop" id="efMirrorPop" role="status" aria-live="polite"></div>
    </div>
    <div id="efDiagBarWrap">${renderPeriodDiagnosticsBar(periodDiags, cols, en)}</div>
  </section>`;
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
  const costPerOk = (Number(k.completed_ok) || 0) > 0 ? (Number(k.total_api_usd) || 0) / Number(k.completed_ok) : null;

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
      label: lang === "en" ? "API waste & $/ok" : "Gaspillage & $/tâche",
      val: fmtPct(k.waste_pct),
      sub: `${fmtUsd(k.wasted_api_usd, lang)} perdus${costPerOk !== null ? ` · ${fmtUsd(costPerOk, lang)}/ok` : ""}`,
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

  const mirrorHtml = renderUnifiedMirrorCard(
    efficiencyData.series || [],
    efficiencyData.period_diagnostics || [],
    activeStep,
    lang,
    light,
  );

  // Tableau burn rate % quotas par compte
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
            ${qRows.slice(0, 12).map((q) => {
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
    ${mirrorHtml}
    <div class="ef-two-col">
      <section class="ef-card">
        <div class="ef-card-head">
          <h3 class="ua-section-title">${lang === "en" ? "Net quota burn per subscription account" : "Rythme net par compte d'abonnement"}</h3>
          <span class="ef-muted">${esc(qCovTxt)}</span>
        </div>
        ${quotaTableHtml}
      </section>
      <section class="ef-card">
        <div class="ef-card-head">
          <h3 class="ua-section-title">${lang === "en" ? "Class discipline & routing matrix" : "Discipline des classes et matrice de routage"}</h3>
          <span class="ef-legend">
            ${renderLegendItem(cols.A, lang === "en" ? "% tasks" : "% tâches", lang === "en" ? "Share of tasks" : "Part des tâches", lang === "en" ? "Percentage of all tasks in this window handled by this model class." : "Pourcentage du nombre total de tâches confiées à cette classe sur la période.", 7)}
            ${renderLegendItem(cols.S, lang === "en" ? "% API cost" : "% coût API", lang === "en" ? "Share of API cost" : "Part du coût API", lang === "en" ? "Percentage of estimated API spend absorbed by this class. If much higher than the task share, this class weighs heavily on budget." : "Pourcentage de la dépense API estimée absorbée par cette classe. Si cette barre dépasse nettement celle des tâches, cette classe pèse lourd dans le budget.", 7)}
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

function wireMirrorInteractions(root) {
  if (!lastMirrorState || !lastMirrorState.series.length) return;
  const st = lastMirrorState;
  const cols = classColors(st.light);
  const en = st.lang === "en";

  const bindHover = () => {
    const svg = root.querySelector("#efMirrorSvg");
    const hit = root.querySelector("#efMirrorHitbox");
    const cross = root.querySelector("#efMirrorCross");
    const out = root.querySelector("#efMirrorReadout");
    const pop = root.querySelector("#efMirrorPop");
    if (!svg || !hit || !cross || !out || !pop) return;
    const defTxt = out.textContent;

    hit.onpointermove = (ev) => {
      const svgX = clientXToSvgX(svg, ev.clientX, st.W);
      const ratio = Math.max(0, Math.min(1, (svgX - st.padL) / Math.max(1, st.plotW)));
      const idx = Math.min(st.series.length - 1, Math.floor(ratio * st.series.length));
      const b = st.series[idx];
      const stepX = st.plotW / st.series.length;
      const cx = st.padL + idx * stepX + stepX / 2;
      cross.setAttribute("x1", cx.toFixed(1));
      cross.setAttribute("x2", cx.toFixed(1));
      cross.setAttribute("visibility", "visible");

      const ok = Number(b.ok) || 0;
      const tot = Number(b.total) || 0;
      const apiUsd = Number(b.api_usd) || 0;
      const wastedUsd = Number(b.wasted_usd) || 0;
      const perOk = ok > 0 ? apiUsd / ok : null;
      const yTxt = b.yield_pct !== null && b.yield_pct !== undefined
        ? `${Number(b.yield_pct).toFixed(0)} % ${en ? "useful" : "utile"}`
        : (en ? "0 finished" : "0 terminée");
      const blds = Array.isArray(b.builds_deployed) ? b.builds_deployed.map((m) => String(m.build_id || "").slice(0, 8)).filter(Boolean) : [];
      const bldLine = blds.length ? ` · ${deployCountText(blds.length, en)}` : "";
      out.textContent = `${b.label} : ${ok}/${tot} ok · ${yTxt} · ${fmtUsd(apiUsd, st.lang)} (${fmtUsd(wastedUsd, st.lang)} ${en ? "wasted" : "gaspillé"})${perOk !== null ? ` · ${fmtUsd(perOk, st.lang)}/ok` : ""}${bldLine}`;

      const yCls = b.yield_pct !== null && b.yield_pct >= 80 ? "ef-hp-ok" : (b.yield_pct !== null && b.yield_pct < 60 ? "ef-hp-bad" : "ef-hp-warn");
      const diags = Array.isArray(b.diagnostics) ? b.diagnostics : [];
      const diagItems = diags.map((d) => `<div class="ef-hp-diag">${svgDot(sevColor(d.severity, cols), 7)}<span>${esc(d.detail)}</span></div>`);
      // À partir de deux, le diagnostic serveur dit déjà le nombre de versions déployées.
      if (blds.length === 1) {
        diagItems.push(`<div class="ef-hp-diag">${svgDot(cols.build, 7)}<span>${esc(deployCountText(1, en))}${en ? " in this slot" : " sur ce créneau"}</span></div>`);
      }
      const diagHtml = diagItems.length
        ? diagItems.join("")
        : (tot > 0
          ? `<div class="ef-hp-nominal">${en ? "Nominal slot: no anomaly detected." : "Créneau nominal : aucune anomalie détectée."}</div>`
          : `<div class="ef-muted">${en ? "No activity in this slot." : "Aucune activité sur ce créneau."}</div>`);

      pop.innerHTML = `<div class="ef-hp-head"><span>${esc(b.label)}</span><span class="${yCls}">${esc(yTxt)}</span></div>
        <div class="ef-hp-grid">
          <div><span class="ef-hp-k">${en ? "Succeeded" : "Tâches réussies"}</span>${ok} / ${tot}</div>
          <div><span class="ef-hp-k">${en ? "API & wasted" : "Coût API & gaspillé"}</span>${fmtUsd(apiUsd, st.lang)} (${fmtUsd(wastedUsd, st.lang)})</div>
          <div><span class="ef-hp-k">${en ? "Cost / ok task" : "Coût / tâche réussie"}</span>${perOk !== null ? `${fmtUsd(perOk, st.lang)} / ok` : "-"}</div>
          <div><span class="ef-hp-k">Classes S / A / B / C</span>${Number(b.cls_s) || 0} / ${Number(b.cls_a) || 0} / ${Number(b.cls_b) || 0} / ${Number(b.cls_c) || 0}</div>
        </div>
        <div class="ef-hp-sub">${Number(b.failed) || 0} ${en ? "failed" : "en échec"} · ${Number(b.cancelled) || 0} ${en ? "cancelled" : "annulées"}</div>
        <div class="ef-hp-diags">${diagHtml}</div>`;

      pop.classList.toggle("ef-hp-left", idx >= st.series.length / 2);
      pop.classList.toggle("ef-hp-right", idx < st.series.length / 2);
      pop.classList.add("is-visible");
    };

    hit.onpointerleave = () => {
      cross.setAttribute("visibility", "hidden");
      pop.classList.remove("is-visible");
      out.textContent = defTxt;
    };
  };

  const redrawMirror = () => {
    const svg = root.querySelector("#efMirrorSvg");
    const leg = root.querySelector("#efMirrorLegend");
    const diagWrap = root.querySelector("#efDiagBarWrap");
    const pop = root.querySelector("#efMirrorPop");
    if (pop) pop.classList.remove("is-visible");
    if (svg) {
      const m = renderMirrorSvgMarkup(st.series, st.step, st.lang, st.light);
      svg.setAttribute("viewBox", `0 0 ${m.W} ${m.H}`);
      svg.innerHTML = m.svgInner;
    }
    if (leg) leg.innerHTML = renderMirrorLegendHtml(cols, en);
    if (diagWrap) {
      diagWrap.innerHTML = renderPeriodDiagnosticsBar(st.periodDiags, cols, en);
      bindDiagPills();
    }
    bindHover();
  };

  const bindDiagPills = () => {
    for (const btn of root.querySelectorAll("[data-ef-diag]")) {
      btn.onclick = () => {
        const code = btn.getAttribute("data-ef-diag");
        mirrorUiState.activeDiag = mirrorUiState.activeDiag === code ? null : code;
        redrawMirror();
      };
    }
  };

  for (const btn of root.querySelectorAll("[data-ef-task-mode]")) {
    btn.onclick = () => {
      mirrorUiState.taskMode = btn.getAttribute("data-ef-task-mode") || "class";
      for (const b of root.querySelectorAll("[data-ef-task-mode]")) {
        b.classList.toggle("active", b === btn);
      }
      redrawMirror();
    };
  }
  for (const btn of root.querySelectorAll("[data-ef-cost-mode]")) {
    btn.onclick = () => {
      mirrorUiState.costMode = btn.getAttribute("data-ef-cost-mode") || "total";
      for (const b of root.querySelectorAll("[data-ef-cost-mode]")) {
        b.classList.toggle("active", b === btn);
      }
      redrawMirror();
    };
  }
  bindDiagPills();
  bindHover();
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

  wireMirrorInteractions(root);
}
