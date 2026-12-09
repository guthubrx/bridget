// Poste Couts, Jetons et Limites dans Energie & Routage (Spec 325).
// Rendu 100 % natif (SVG + DOM), sans dependance externe ni style inline (CSP stricte).

import { vendorLogoSvg } from "../logos.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

const PROVIDER_ORDER = ["codex", "claude", "antigravity", "gemini", "glm", "cursor", "other"];
// Taux indicatif EUR -> USD utilise pour estimer le multiplicateur d'abonnement quand un forfait est saisi en EUR.
const EUR_TO_USD_INDICATIVE = 1.08;

function providerLabel(key, lang) {
  const k = String(key || "other").toLowerCase();
  if (k === "codex") return "Codex";
  if (k === "claude") return "Claude";
  if (k === "antigravity") return "Antigravity";
  if (k === "gemini") return "Gemini";
  if (k === "glm") return "GLM";
  if (k === "cursor") return "Cursor";
  return lang === "en" ? "Other" : "Autres";
}

function providerColor(key, light) {
  const k = String(key || "other").toLowerCase();
  if (light) {
    if (k === "codex") return "#1f2937";
    if (k === "claude") return "#c96442";
    if (k === "antigravity") return "#5b4fe0";
    if (k === "gemini") return "#2563eb";
    if (k === "glm") return "#0284c7";
    if (k === "cursor") return "#0d9488";
    return "#64748b";
  }
  if (k === "codex") return "#e5e7eb";
  if (k === "claude") return "#e07a52";
  if (k === "antigravity") return "#8b7cf6";
  if (k === "gemini") return "#60a5fa";
  if (k === "glm") return "#38bdf8";
  if (k === "cursor") return "#2dd4bf";
  return "#94a3b8";
}

function isLightTheme() {
  return document.documentElement.getAttribute("data-theme") === "light";
}

function formatUsd(val, lang) {
  const n = Number(val) || 0;
  const abs = Math.abs(n);
  const digits = abs > 0 && abs < 0.01 ? 4 : 2;
  try {
    const formatted = n.toLocaleString(lang === "en" ? "en-US" : "fr-FR", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    return `$${formatted}`;
  } catch {
    return `$${n.toFixed(digits)}`;
  }
}

function formatAxisUsd(val) {
  const n = Number(val) || 0;
  if (n >= 1000) return `$${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  if (n >= 10) return `$${Math.round(n)}`;
  if (n > 0) return `$${n.toFixed(2)}`;
  return "$0";
}

function formatTokensCompact(val) {
  const n = Math.max(0, Number(val) || 0);
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 100e9 ? 0 : (n >= 10e9 ? 1 : 2))}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 100e6 ? 0 : (n >= 10e6 ? 1 : 2))}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 100e3 ? 0 : 1)}k`;
  return String(Math.round(n));
}

function formatInt(val, lang) {
  const n = Math.round(Number(val) || 0);
  try {
    return n.toLocaleString(lang === "en" ? "en-US" : "fr-FR");
  } catch {
    return String(n);
  }
}

function formatPct(part, total) {
  if (!total || total <= 0) return "0.0 %";
  const pct = (part / total) * 100;
  if (pct > 0 && pct < 0.1) return "<0.1 %";
  return `${pct.toFixed(1)} %`;
}

function formatShortDay(isoDay, lang) {
  if (!isoDay || isoDay.length < 10) return isoDay || "";
  const [y, m, d] = isoDay.split("-").map((x) => Number(x));
  if (!y || !m || !d) return isoDay;
  try {
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.toLocaleDateString(lang === "en" ? "en-US" : "fr-FR", {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    });
  } catch {
    return isoDay;
  }
}

function buildDayAxis(windowDays, nowSec, buckets) {
  const days = [];
  const win = Math.max(1, Math.min(365, Number(windowDays) || 30));
  const endMs = (Number(nowSec) || Math.floor(Date.now() / 1000)) * 1000;
  const endDate = new Date(endMs);
  const endUtc = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate());
  const seen = new Set();
  for (let i = win - 1; i >= 0; i -= 1) {
    const dt = new Date(endUtc - i * 86400 * 1000);
    const iso = dt.toISOString().slice(0, 10);
    days.push(iso);
    seen.add(iso);
  }
  for (const b of buckets) {
    if (b.day_utc && !seen.has(b.day_utc)) {
      days.push(b.day_utc);
      seen.add(b.day_utc);
    }
  }
  days.sort();
  return days;
}

function computeMonthlyPlansUsd(usageData, arbitrageData, providerFilter) {
  const recs = (arbitrageData && arbitrageData.recommendations)
    || (usageData && usageData.arbitrage)
    || [];
  const seen = new Map();
  for (const r of recs) {
    const eng = String(r && r.engine || "").toLowerCase();
    if (providerFilter && providerFilter !== "all" && eng !== providerFilter) continue;
    for (const acc of (r && r.ranking) || []) {
      const price = Number(acc && acc.monthly_price);
      if (!Number.isFinite(price) || price <= 0) continue;
      const key = `${eng}:${acc.account_key || acc.account_label || ""}`;
      if (seen.has(key)) continue;
      // Conversion indicative EUR -> USD si le forfait est saisi en EUR.
      const cur = String(acc.currency || "$").toUpperCase();
      const usd = (cur === "EUR" || cur === "€") ? price * EUR_TO_USD_INDICATIVE : price;
      seen.set(key, usd);
    }
  }
  let sum = 0;
  for (const v of seen.values()) sum += v;
  return { monthlyUsd: sum, planCount: seen.size };
}

function buildSmoothPath(points, baseY) {
  if (!points.length) return { line: "", area: "" };
  if (points.length === 1) {
    const p = points[0];
    return {
      line: `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}`,
      area: `M ${p.x.toFixed(1)} ${baseY.toFixed(1)} L ${p.x.toFixed(1)} ${p.y.toFixed(1)} L ${p.x.toFixed(1)} ${baseY.toFixed(1)} Z`,
    };
  }
  let line = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(points.length - 1, i + 2)];
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = Math.min(baseY, Math.max(8, p1.y + (p2.y - p0.y) / 6));
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = Math.min(baseY, Math.max(8, p2.y - (p3.y - p1.y) / 6));
    line += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  const first = points[0];
  const last = points[points.length - 1];
  const area = `${line} L ${last.x.toFixed(1)} ${baseY.toFixed(1)} L ${first.x.toFixed(1)} ${baseY.toFixed(1)} Z`;
  return { line, area };
}

function svgDot(color, size = 8) {
  const r = (size / 2) - 0.5;
  const c = size / 2;
  return `<svg class="ua-dot" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle cx="${c}" cy="${c}" r="${r.toFixed(1)}" fill="${esc(color)}"/></svg>`;
}

function svgStackedBar(segments) {
  const total = segments.reduce((acc, s) => acc + Math.max(0, Number(s.value) || 0), 0);
  if (total <= 0) {
    return `<svg class="ua-stack-svg" viewBox="0 0 1000 10" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="1000" height="10" rx="5" class="ua-bar-empty"/></svg>`;
  }
  let cursor = 0;
  const rects = [];
  const active = segments.filter((s) => (Number(s.value) || 0) > 0);
  active.forEach((seg, idx) => {
    const rawW = (seg.value / total) * 1000;
    const w = idx === active.length - 1 ? Math.max(0, 1000 - cursor) : Math.max(4, rawW);
    const gap = idx < active.length - 1 ? 2 : 0;
    const drawW = Math.max(1, w - gap);
    rects.push(`<rect x="${cursor.toFixed(1)}" y="0" width="${drawW.toFixed(1)}" height="10" fill="${esc(seg.color)}"><title>${esc(seg.label)}: ${esc(seg.formatted)}</title></rect>`);
    cursor += w;
  });
  return `<svg class="ua-stack-svg" viewBox="0 0 1000 10" preserveAspectRatio="none" role="img" aria-label="Repartition">${rects.join("")}</svg>`;
}

function svgMicroBar(pct, color) {
  const w = Math.max(1.5, Math.min(100, Number(pct) || 0));
  return `<svg class="ua-micro-svg" viewBox="0 0 100 3" preserveAspectRatio="none" aria-hidden="true"><rect x="0" y="0" width="100" height="3" rx="1.5" class="ua-micro-bg"/><rect x="0" y="0" width="${w.toFixed(1)}" height="3" rx="1.5" fill="${esc(color)}"/></svg>`;
}

function kairnItemUrl(baseUrl, projectId, itemId) {
  if (!baseUrl || !projectId || !itemId) return "";
  const clean = String(baseUrl).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(clean)) return "";
  return `${clean}/#${encodeURIComponent(projectId)}/graphe/${encodeURIComponent(itemId)}`;
}

function aggregateFiltered(analytics, machineFilter, providerFilter) {
  const allBuckets = Array.isArray(analytics && analytics.buckets) ? analytics.buckets : [];
  const machinesSet = new Set();
  const providersSet = new Set();
  for (const b of allBuckets) {
    if (b.machine) machinesSet.add(b.machine);
    if (b.provider) providersSet.add(b.provider);
  }
  const machines = [...machinesSet].sort((a, b) => a.localeCompare(b));
  const providers = [...providersSet].sort((a, b) => {
    const ia = PROVIDER_ORDER.indexOf(a);
    const ib = PROVIDER_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  const filtered = allBuckets.filter((b) => {
    if (machineFilter !== "all" && b.machine !== machineFilter) return false;
    if (providerFilter !== "all" && b.provider !== providerFilter) return false;
    return true;
  });

  const totals = {
    processed_tokens: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    unpriced_tokens: 0,
    total_usd: 0,
    cache_savings_usd: 0,
    input_usd: 0,
    output_usd: 0,
    cache_write_usd: 0,
    cache_read_usd: 0,
    standard_usd: 0,
    fast_usd: 0,
    fast_premium_usd: 0,
    samples_count: 0,
    sessions_count: 0,
  };

  const byProvider = new Map();
  const byDayProvider = new Map();
  const byModel = new Map();
  const byDay = new Map();
  const byProject = new Map();

  for (const b of filtered) {
    const processed = Number(b.processed_tokens) || 0;
    const inp = Number(b.input_tokens) || 0;
    const out = Number(b.output_tokens) || 0;
    const cw = Number(b.cache_creation_tokens) || 0;
    const cr = Number(b.cache_read_tokens) || 0;
    const usd = b.priced ? (Number(b.total_usd) || 0) : 0;
    const sav = b.priced ? (Number(b.cache_savings_usd) || 0) : 0;
    const inUsd = b.priced ? (Number(b.input_usd) || 0) : 0;
    const outUsd = b.priced ? (Number(b.output_usd) || 0) : 0;
    const cwUsd = b.priced ? (Number(b.cache_write_usd) || 0) : 0;
    const crUsd = b.priced ? (Number(b.cache_read_usd) || 0) : 0;
    const prem = b.priced ? (Number(b.fast_premium_usd) || 0) : 0;
    const sess = Number(b.sessions) || 0;
    const samp = Number(b.samples) || 0;

    totals.processed_tokens += processed;
    totals.input_tokens += inp;
    totals.output_tokens += out;
    totals.cache_creation_tokens += cw;
    totals.cache_read_tokens += cr;
    totals.samples_count += samp;
    totals.sessions_count += sess;
    if (b.priced) {
      totals.total_usd += usd;
      totals.cache_savings_usd += sav;
      totals.input_usd += inUsd;
      totals.output_usd += outUsd;
      totals.cache_write_usd += cwUsd;
      totals.cache_read_usd += crUsd;
      if (b.speed === "fast") {
        totals.fast_usd += usd;
        totals.fast_premium_usd += prem;
      } else {
        totals.standard_usd += usd;
      }
    } else {
      totals.unpriced_tokens += processed;
    }

    const prov = b.provider || "other";
    const pRec = byProvider.get(prov) || {
      provider: prov,
      sessions: 0,
      samples: 0,
      processed_tokens: 0,
      total_usd: 0,
      priced: false,
    };
    pRec.sessions += sess;
    pRec.samples += samp;
    pRec.processed_tokens += processed;
    pRec.total_usd += usd;
    pRec.priced = pRec.priced || Boolean(b.priced);
    byProvider.set(prov, pRec);

    const dpKey = `${b.day_utc}|${prov}`;
    const dpRec = byDayProvider.get(dpKey) || { cost: 0, tokens: 0 };
    dpRec.cost += usd;
    dpRec.tokens += processed;
    byDayProvider.set(dpKey, dpRec);

    const mKey = `${prov}|${b.model || "inconnu"}`;
    const mRec = byModel.get(mKey) || {
      key: mKey,
      label: b.model || "inconnu",
      provider: prov,
      total_usd: 0,
      processed_tokens: 0,
      sessions: 0,
      priced: false,
    };
    mRec.total_usd += usd;
    mRec.processed_tokens += processed;
    mRec.sessions += sess;
    mRec.priced = mRec.priced || Boolean(b.priced);
    byModel.set(mKey, mRec);

    const dKey = b.day_utc || "inconnu";
    const dRec = byDay.get(dKey) || {
      key: dKey,
      label: dKey,
      provider: "other",
      total_usd: 0,
      processed_tokens: 0,
      sessions: 0,
      priced: false,
      topProvTokens: 0,
    };
    dRec.total_usd += usd;
    dRec.processed_tokens += processed;
    dRec.sessions += sess;
    dRec.priced = dRec.priced || Boolean(b.priced);
    if (processed > dRec.topProvTokens) {
      dRec.topProvTokens = processed;
      dRec.provider = prov;
    }
    byDay.set(dKey, dRec);

    const prjKey = b.project || "hors-projet";
    const prjRec = byProject.get(prjKey) || {
      key: prjKey,
      label: prjKey,
      provider: "other",
      total_usd: 0,
      processed_tokens: 0,
      sessions: 0,
      priced: false,
      topProvTokens: 0,
    };
    prjRec.total_usd += usd;
    prjRec.processed_tokens += processed;
    prjRec.sessions += sess;
    prjRec.priced = prjRec.priced || Boolean(b.priced);
    if (processed > prjRec.topProvTokens) {
      prjRec.topProvTokens = processed;
      prjRec.provider = prov;
    }
    byProject.set(prjKey, prjRec);
  }

  // Conservation exacte du nombre d'agents distincts (SQLite) sur chaque axe filtre.
  const sessByProv = (analytics && analytics.sessions_by_provider) || {};
  const sessByMach = (analytics && analytics.sessions_by_machine) || {};
  const sessByMP = (analytics && analytics.sessions_by_machine_provider) || {};
  if (machineFilter === "all" && providerFilter === "all") {
    if (analytics && typeof analytics.sessions_count === "number") {
      totals.sessions_count = analytics.sessions_count;
    }
  } else if (machineFilter !== "all" && providerFilter === "all") {
    if (typeof sessByMach[machineFilter] === "number") {
      totals.sessions_count = sessByMach[machineFilter];
    }
  } else if (machineFilter === "all" && providerFilter !== "all") {
    if (typeof sessByProv[providerFilter] === "number") {
      totals.sessions_count = sessByProv[providerFilter];
    }
  } else {
    const mpKey = `${machineFilter}|${providerFilter}`;
    if (typeof sessByMP[mpKey] === "number") {
      totals.sessions_count = sessByMP[mpKey];
    }
  }
  for (const [prov, pRec] of byProvider.entries()) {
    if (machineFilter === "all") {
      if (typeof sessByProv[prov] === "number") pRec.sessions = sessByProv[prov];
    } else {
      const mpKey = `${machineFilter}|${prov}`;
      if (typeof sessByMP[mpKey] === "number") pRec.sessions = sessByMP[mpKey];
    }
  }

  return {
    machines,
    providers,
    filtered,
    totals,
    byProvider: [...byProvider.values()],
    byDayProvider,
    byModel: [...byModel.values()],
    byDay: [...byDay.values()],
    byProject: [...byProject.values()],
  };
}

let lastChartState = null;
let lastBurnState = null;
let burnUiState = {
  scope: "both", // "both" | "global" | "engines"
  metric: "all", // "all" | "uncached"
  selectedBuildId: null,
};

function formatBurnRateCompact(val) {
  const n = Math.max(0, Number(val) || 0);
  if (n <= 0) return "0/h";
  return `${formatTokensCompact(n)}/h`;
}

function formatSlotTime(unixSec, bucketSecs, lang) {
  if (!unixSec) return "";
  try {
    const dt = new Date(unixSec * 1000);
    const locale = lang === "en" ? "en-US" : "fr-FR";
    if (bucketSecs <= 3600) {
      return dt.toLocaleString(locale, {
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    if (bucketSecs < 86400) {
      return dt.toLocaleString(locale, {
        day: "numeric",
        month: "short",
        hour: "2-digit",
      });
    }
    return dt.toLocaleDateString(locale, {
      day: "numeric",
      month: "short",
    });
  } catch {
    return String(unixSec);
  }
}

function formatAxisTime(unixSec, bucketSecs, lang) {
  if (!unixSec) return "";
  try {
    const dt = new Date(unixSec * 1000);
    const locale = lang === "en" ? "en-US" : "fr-FR";
    if (bucketSecs <= 3600) {
      return dt.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
    }
    return dt.toLocaleDateString(locale, { day: "numeric", month: "short" });
  } catch {
    return String(unixSec);
  }
}

function shortBuildId(id) {
  const s = String(id || "").trim();
  return s.length > 8 ? s.slice(0, 8) : s;
}

function renderBurnRateCard(analytics, machineFilter, providerFilter, lang, light) {
  const br = analytics && analytics.burn_rate ? analytics.burn_rate : null;
  const bucketSecs = Math.max(3600, Number(br && br.bucket_secs) || 3600);
  const rawBuckets = Array.isArray(br && br.buckets) ? br.buckets : [];
  const rawDeliveries = Array.isArray(analytics && analytics.deliveries) ? analytics.deliveries : [];
  const nowSec = Number((br && br.now) || (analytics && analytics.now) || Math.floor(Date.now() / 1000));
  const sinceSec = Number((br && br.since_ts) || (analytics && analytics.since_ts) || (nowSec - 86400));

  const startSlot = Math.floor(sinceSec / bucketSecs) * bucketSecs;
  const endSlot = Math.floor(nowSec / bucketSecs) * bucketSecs;
  const slots = [];
  for (let t = startSlot; t <= endSlot; t += bucketSecs) {
    slots.push(t);
  }
  if (!slots.length) slots.push(endSlot);

  const hoursPerBucket = bucketSecs / 3600;
  const slotDurationHours = (slotTs) => {
    // Pour la tranche en cours, proratiser sur la duree ecoulee (plancher 25 % du pas pour eviter un pic artificiel).
    if (slotTs === endSlot && nowSec > slotTs && nowSec < slotTs + bucketSecs) {
      const elapsed = Math.max(bucketSecs * 0.25, nowSec - slotTs);
      return elapsed / 3600;
    }
    return hoursPerBucket;
  };

  const metricKey = burnUiState.metric === "uncached" ? "uncached_tokens" : "processed_tokens";
  const provTotals = new Map();
  const bySlotProv = new Map();
  const globalBySlot = new Map();

  for (const b of rawBuckets) {
    if (machineFilter !== "all" && b.machine !== machineFilter) continue;
    if (providerFilter !== "all" && b.provider !== providerFilter) continue;
    const ts = Number(b.bucket_ts) || 0;
    const prov = b.provider || "other";
    const val = Number(b[metricKey]) || 0;
    const hrs = slotDurationHours(ts);
    const rate = val / hrs;
    globalBySlot.set(ts, (globalBySlot.get(ts) || 0) + rate);
    const key = `${ts}|${prov}`;
    bySlotProv.set(key, (bySlotProv.get(key) || 0) + rate);
    provTotals.set(prov, (provTotals.get(prov) || 0) + val);
  }

  const activeProviders = [...provTotals.entries()]
    .filter(([, tot]) => tot > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([p]) => p)
    .slice(0, 6);

  const showGlobal = burnUiState.scope === "both" || burnUiState.scope === "global";
  const showEngines = burnUiState.scope === "both" || burnUiState.scope === "engines";

  const W = 920;
  const H = 248;
  const padL = 62;
  const padR = 16;
  const padT = 26;
  const padB = 28;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

  let maxRate = 0;
  for (const ts of slots) {
    if (showGlobal) {
      const gv = globalBySlot.get(ts) || 0;
      if (gv > maxRate) maxRate = gv;
    }
    if (showEngines) {
      for (const p of activeProviders) {
        const pv = bySlotProv.get(`${ts}|${p}`) || 0;
        if (pv > maxRate) maxRate = pv;
      }
    }
  }
  if (maxRate <= 0) maxRate = 1000;
  const niceMax = (() => {
    const exp = Math.pow(10, Math.floor(Math.log10(maxRate)));
    const frac = maxRate / exp;
    const step = frac <= 1 ? 1 : (frac <= 2 ? 2 : (frac <= 5 ? 5 : 10));
    return step * exp;
  })();

  const minAxisTs = slots[0];
  const maxAxisTs = Math.max(minAxisTs + bucketSecs, slots[slots.length - 1] + bucketSecs);
  const xForTs = (ts) => padL + (Math.max(0, Math.min(1, (ts - minAxisTs) / Math.max(1, maxAxisTs - minAxisTs)))) * plotW;
  const xForSlot = (idx) => (slots.length <= 1 ? padL + plotW / 2 : padL + ((idx + 0.5) / slots.length) * plotW);
  const yAt = (val) => baseY - (Math.max(0, val) / niceMax) * plotH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const val = niceMax * f;
    const y = yAt(val);
    const lbl = val === 0 ? "0" : formatBurnRateCompact(val);
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="ua-grid-line"/>`
      + `<text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="ua-axis-txt">${esc(lbl)}</text>`;
  }).join("");

  const xTickCount = Math.min(6, slots.length);
  const xTickIdxs = [];
  for (let i = 0; i < xTickCount; i += 1) {
    xTickIdxs.push(xTickCount <= 1 ? 0 : Math.round((i / (xTickCount - 1)) * (slots.length - 1)));
  }
  const xTicks = [...new Set(xTickIdxs)].map((idx) => {
    const x = xForSlot(idx);
    const anchor = idx === 0 ? "start" : (idx === slots.length - 1 ? "end" : "middle");
    return `<text x="${x.toFixed(1)}" y="${H - 7}" text-anchor="${anchor}" class="ua-axis-txt">${esc(formatAxisTime(slots[idx], bucketSecs, lang))}</text>`;
  }).join("");

  // Regroupement anti-chevauchement des barres verticales de livraisons (< 14 px sur l'axe X).
  const delivMarkers = [];
  for (const d of rawDeliveries) {
    const ts = Number(d.deployed_at) || 0;
    if (ts < minAxisTs || ts > maxAxisTs) continue;
    const x = xForTs(ts);
    const prev = delivMarkers[delivMarkers.length - 1];
    if (prev && Math.abs(x - prev.x) < 14) {
      prev.items.push(d);
      prev.deployed_at = ts;
      prev.x = x;
      prev.build_id = d.build_id;
    } else {
      delivMarkers.push({
        x,
        deployed_at: ts,
        build_id: d.build_id,
        items: [d],
      });
    }
  }

  // Choix par defaut de la livraison comparee : la plus recente ayant des tranches avant ET apres.
  if (burnUiState.selectedBuildId && !delivMarkers.some((m) => m.items.some((it) => it.build_id === burnUiState.selectedBuildId))) {
    burnUiState.selectedBuildId = null;
  }
  let selectedMarker = burnUiState.selectedBuildId
    ? delivMarkers.find((m) => m.items.some((it) => it.build_id === burnUiState.selectedBuildId))
    : null;
  if (!selectedMarker && delivMarkers.length) {
    for (let i = delivMarkers.length - 1; i >= 0; i -= 1) {
      const m = delivMarkers[i];
      const hasBefore = slots.some((t) => t < m.deployed_at);
      const hasAfter = slots.some((t) => t >= m.deployed_at - bucketSecs);
      if (hasBefore && hasAfter) {
        selectedMarker = m;
        break;
      }
    }
    if (!selectedMarker) selectedMarker = delivMarkers[delivMarkers.length - 1];
  }

  const defs = [];
  const paths = [];
  const hoverDots = [];
  const seriesMeta = [];
  const globalColor = light ? "#111827" : "#f8fafc";

  if (showEngines) {
    activeProviders.forEach((prov, idx) => {
      const col = providerColor(prov, light);
      const pts = slots.map((ts, si) => {
        const v = bySlotProv.get(`${ts}|${prov}`) || 0;
        return { x: xForSlot(si), y: yAt(v), v };
      });
      const { line } = buildSmoothPath(pts, baseY);
      paths.push(`<path d="${line}" fill="none" stroke="${esc(col)}" stroke-width="${showGlobal ? "1.6" : "2.1"}" stroke-linejoin="round" stroke-linecap="round"/>`);
      hoverDots.push(`<circle class="ua-hover-dot" data-ub-dot="${esc(prov)}" cx="0" cy="0" r="3.4" fill="${esc(col)}" stroke="var(--surface)" stroke-width="1.4" visibility="hidden"/>`);
      seriesMeta.push({ key: prov, label: providerLabel(prov, lang), color: col, pts, isGlobal: false });
    });
  }

  if (showGlobal) {
    defs.push(`<linearGradient id="ubGradGlobal" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${esc(globalColor)}" stop-opacity="0.18"/><stop offset="100%" stop-color="${esc(globalColor)}" stop-opacity="0.01"/></linearGradient>`);
    const pts = slots.map((ts, si) => {
      const v = globalBySlot.get(ts) || 0;
      return { x: xForSlot(si), y: yAt(v), v };
    });
    const { line, area } = buildSmoothPath(pts, baseY);
    paths.push(`<path d="${area}" fill="url(#ubGradGlobal)"/>`);
    paths.push(`<path d="${line}" fill="none" stroke="${esc(globalColor)}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`);
    hoverDots.push(`<circle class="ua-hover-dot" data-ub-dot="__global__" cx="0" cy="0" r="4.2" fill="${esc(globalColor)}" stroke="var(--surface)" stroke-width="1.6" visibility="hidden"/>`);
    seriesMeta.unshift({
      key: "__global__",
      label: lang === "en" ? "Total" : "Total flotte",
      color: globalColor,
      pts,
      isGlobal: true,
    });
  }

  let lastLabelX = -100;
  const delivLinesSvg = delivMarkers.map((m) => {
    const isSel = selectedMarker && selectedMarker.build_id === m.build_id;
    const tip = m.items.map((it) => `${shortBuildId(it.build_id)} (v${it.package_version || "?"} · ${formatSlotTime(it.deployed_at, 3600, lang)})`).join(" | ");
    let tagSvg = "";
    if (isSel || m.x - lastLabelX >= 68) {
      const tagTxt = m.items.length > 1 ? `${m.items.length} livr.` : shortBuildId(m.build_id);
      const anchor = m.x > W - padR - 42 ? "end" : (m.x < padL + 42 ? "start" : "middle");
      tagSvg = `<text x="${m.x.toFixed(1)}" y="${(padT - 8).toFixed(1)}" text-anchor="${anchor}" class="ua-deliv-tag" data-ub-deliv="${esc(m.build_id)}">${esc(tagTxt)}</text>`;
      lastLabelX = m.x;
    }
    return `<g data-ub-deliv-group="${esc(m.build_id)}">`
      + `<line x1="${m.x.toFixed(1)}" y1="${padT}" x2="${m.x.toFixed(1)}" y2="${baseY}" class="ua-deliv-line${isSel ? " active" : ""}"/>`
      + `${tagSvg}`
      + `<rect x="${(m.x - 6).toFixed(1)}" y="${padT - 16}" width="12" height="${plotH + 16}" class="ua-deliv-hit" data-ub-deliv="${esc(m.build_id)}"><title>${esc(tip)}</title></rect>`
      + `</g>`;
  }).join("");

  // Calcul Avant / Apres pour la livraison selectionnee.
  let compareHtml = "";
  const avgWindowRate = slots.length
    ? slots.reduce((acc, ts) => acc + (globalBySlot.get(ts) || 0), 0) / slots.length
    : 0;
  if (selectedMarker) {
    const cutTs = selectedMarker.deployed_at;
    const beforeSlots = slots.filter((ts) => ts + bucketSecs <= cutTs);
    const afterSlots = slots.filter((ts) => ts + bucketSecs > cutTs);
    const avgBefore = beforeSlots.length
      ? beforeSlots.reduce((acc, ts) => acc + (globalBySlot.get(ts) || 0), 0) / beforeSlots.length
      : null;
    const avgAfter = afterSlots.length
      ? afterSlots.reduce((acc, ts) => acc + (globalBySlot.get(ts) || 0), 0) / afterSlots.length
      : null;
    let deltaHtml = "";
    if (avgBefore !== null && avgBefore > 0 && avgAfter !== null) {
      const pct = ((avgAfter - avgBefore) / avgBefore) * 100;
      const sign = pct > 0 ? "+" : "";
      const cls = pct <= 0 ? "ua-burn-delta-down" : "ua-burn-delta-up";
      deltaHtml = ` <span class="${cls} mono">(${sign}${pct.toFixed(1)} %)</span>`;
    }
    const buildTxt = selectedMarker.items.length > 1
      ? `${shortBuildId(selectedMarker.build_id)} (+${selectedMarker.items.length - 1})`
      : shortBuildId(selectedMarker.build_id);
    const whenTxt = formatSlotTime(cutTs, 3600, lang);
    const beforeTxt = avgBefore !== null ? formatBurnRateCompact(avgBefore) : "-";
    const afterTxt = avgAfter !== null ? formatBurnRateCompact(avgAfter) : "-";
    compareHtml = `<div class="ua-burn-compare">
      <span><strong>${lang === "en" ? "Delivery" : "Livraison"} <span class="mono">${esc(buildTxt)}</span></strong> (${esc(whenTxt)}) : ${lang === "en" ? "before" : "avant"} <strong class="mono">${esc(beforeTxt)}</strong> -> ${lang === "en" ? "after" : "après"} <strong class="mono">${esc(afterTxt)}</strong>${deltaHtml}</span>
      <span class="ua-muted">${lang === "en" ? "Window avg:" : "Moyenne fenêtre :"} <strong class="mono">${esc(formatBurnRateCompact(avgWindowRate))}</strong> · ${delivMarkers.length} ${lang === "en" ? "deliveries (click a bar to compare)" : "repères livraison (cliquez une barre pour comparer)"}</span>
    </div>`;
  } else {
    compareHtml = `<div class="ua-burn-compare">
      <span>${lang === "en" ? "Window average burn rate:" : "Rythme moyen sur la fenêtre :"} <strong class="mono">${esc(formatBurnRateCompact(avgWindowRate))}</strong></span>
      <span class="ua-muted">${lang === "en" ? "No Bridget delivery recorded in this window." : "Aucune livraison Bridget enregistrée sur cette fenêtre."}</span>
    </div>`;
  }

  lastBurnState = {
    slots,
    bucketSecs,
    padL,
    plotW,
    W,
    lang,
    seriesMeta,
    delivMarkers,
    analytics,
    machineFilter,
    providerFilter,
    light,
  };

  const stepTxt = bucketSecs <= 3600
    ? (lang === "en" ? "1h buckets" : "Tranches de 1 h")
    : (bucketSecs < 86400
      ? (lang === "en" ? "6h buckets" : "Tranches de 6 h")
      : (lang === "en" ? "24h buckets" : "Tranches de 24 h"));
  const title = lang === "en"
    ? "Token burn rate & deliveries"
    : "Rythme de consommation (jetons / h) et livraisons";

  const scopeBtns = [
    ["both", lang === "en" ? "Total + engines" : "Global + moteurs"],
    ["global", lang === "en" ? "Total" : "Global"],
    ["engines", lang === "en" ? "Engines" : "Par moteur"],
  ];
  const metricBtns = [
    ["all", lang === "en" ? "All tokens" : "Tous jetons"],
    ["uncached", lang === "en" ? "Uncached" : "Hors cache"],
  ];

  const legendHtml = seriesMeta.map((s) => `<span class="ua-leg-item">${svgDot(s.color, 7)}<span>${esc(s.label)}</span></span>`).join("")
    + (delivMarkers.length ? `<span class="ua-leg-item"><span class="ua-badge-commit">|</span><span>${lang === "en" ? "Bridget delivery" : "Livraison Bridget"}</span></span>` : "");

  return `<section class="ua-burn-card" id="uaBurnSection">
    <div class="ua-burn-head">
      <div>
        <span class="ua-section-title">${esc(title)}</span>
        <span class="ua-burn-sub">${esc(stepTxt)}</span>
      </div>
      <div class="ua-burn-controls">
        <div class="ua-seg" role="group" aria-label="${lang === "en" ? "Burn rate series" : "Séries du burn rate"}">
          ${scopeBtns.map(([id, lbl]) => `<button type="button" class="ua-seg-btn${burnUiState.scope === id ? " active" : ""}" data-ub-scope="${id}">${esc(lbl)}</button>`).join("")}
        </div>
        <div class="ua-seg" role="group" aria-label="${lang === "en" ? "Token metric" : "Mesure des jetons"}">
          ${metricBtns.map(([id, lbl]) => `<button type="button" class="ua-seg-btn${burnUiState.metric === id ? " active" : ""}" data-ub-metric="${id}">${esc(lbl)}</button>`).join("")}
        </div>
      </div>
    </div>
    ${compareHtml}
    <div class="ua-chart-head">
      <div class="ua-burn-legend">${legendHtml}</div>
      <span class="ua-chart-readout" id="uaBurnReadout">${lang === "en" ? "Hover curve for hourly burn rate" : "Survolez la courbe pour le débit horaire"}</span>
    </div>
    <svg class="ua-chart-svg" id="uaBurnChartSvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(title)}">
      <defs>${defs.join("")}</defs>
      ${yTicks}
      ${paths.join("")}
      <line id="uaBurnCrosshair" class="ua-crosshair" x1="0" y1="${padT}" x2="0" y2="${baseY}" visibility="hidden"/>
      ${hoverDots.join("")}
      ${xTicks}
      <rect id="uaBurnHitbox" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent"/>
      ${delivLinesSvg}
    </svg>
  </section>`;
}

function renderDailyChart(days, providerList, byDayProvider, mode, lang, light) {
  const W = 700;
  const H = 220;
  const padL = 56;
  const padR = 14;
  const padT = 14;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const baseY = padT + plotH;

  const seriesProviders = providerList.slice(0, 6);
  let maxVal = 0;
  for (const d of days) {
    for (const p of seriesProviders) {
      const rec = byDayProvider.get(`${d}|${p.provider}`);
      const v = rec ? (mode === "cost" ? rec.cost : rec.tokens) : 0;
      if (v > maxVal) maxVal = v;
    }
  }
  if (maxVal <= 0) maxVal = mode === "cost" ? 1 : 1000;
  const niceMax = (() => {
    const exp = Math.pow(10, Math.floor(Math.log10(maxVal)));
    const frac = maxVal / exp;
    const step = frac <= 1 ? 1 : (frac <= 2 ? 2 : (frac <= 5 ? 5 : 10));
    return step * exp;
  })();

  const xAt = (idx) => (days.length <= 1 ? padL + plotW / 2 : padL + (idx / (days.length - 1)) * plotW);
  const yAt = (val) => baseY - (Math.max(0, val) / niceMax) * plotH;

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const val = niceMax * f;
    const y = yAt(val);
    const lbl = mode === "cost" ? formatAxisUsd(val) : (val === 0 ? "0" : formatTokensCompact(val));
    return `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" class="ua-grid-line"/>`
      + `<text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" class="ua-axis-txt">${esc(lbl)}</text>`;
  }).join("");

  const xTickIdxs = days.length <= 1
    ? [0]
    : (days.length <= 3
      ? days.map((_, i) => i)
      : [0, Math.floor((days.length - 1) / 2), days.length - 1]);
  const xTicks = [...new Set(xTickIdxs)].map((idx) => {
    const x = xAt(idx);
    const anchor = idx === 0 ? "start" : (idx === days.length - 1 ? "end" : "middle");
    return `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" class="ua-axis-txt">${esc(formatShortDay(days[idx], lang).toUpperCase())}</text>`;
  }).join("");

  const defs = [];
  const paths = [];
  const hoverDots = [];
  const seriesMeta = [];

  seriesProviders.forEach((p, idx) => {
    const col = providerColor(p.provider, light);
    const gid = `uaGrad_${idx}_${p.provider.replace(/[^a-z0-9]/gi, "")}`;
    defs.push(`<linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${esc(col)}" stop-opacity="0.22"/><stop offset="100%" stop-color="${esc(col)}" stop-opacity="0.01"/></linearGradient>`);
    const pts = days.map((d, di) => {
      const rec = byDayProvider.get(`${d}|${p.provider}`);
      const v = rec ? (mode === "cost" ? rec.cost : rec.tokens) : 0;
      return { x: xAt(di), y: yAt(v), v };
    });
    const { line, area } = buildSmoothPath(pts, baseY);
    paths.push(`<path d="${area}" fill="url(#${gid})"/>`);
    paths.push(`<path d="${line}" fill="none" stroke="${esc(col)}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>`);
    hoverDots.push(`<circle class="ua-hover-dot" data-ua-dot="${esc(p.provider)}" cx="0" cy="0" r="3.6" fill="${esc(col)}" stroke="var(--surface)" stroke-width="1.5" visibility="hidden"/>`);
    seriesMeta.push({ provider: p.provider, label: providerLabel(p.provider, lang), color: col, pts });
  });

  lastChartState = {
    days,
    padL,
    plotW,
    W,
    mode,
    lang,
    seriesMeta,
  };

  const title = mode === "cost"
    ? (lang === "en" ? "Daily cost" : "Coût journalier")
    : (lang === "en" ? "Daily processed tokens" : "Jetons traités par jour");

  return `<div class="ua-chart-card">
    <div class="ua-chart-head">
      <span class="ua-section-title">${esc(title)}</span>
      <span class="ua-chart-readout" id="uaChartReadout">${lang === "en" ? "Hover chart for daily detail" : "Survolez la courbe pour le détail du jour"}</span>
    </div>
    <svg class="ua-chart-svg" id="uaDailyChartSvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="${esc(title)}">
      <defs>${defs.join("")}</defs>
      ${yTicks}
      ${paths.join("")}
      <line id="uaCrosshair" class="ua-crosshair" x1="0" y1="${padT}" x2="0" y2="${baseY}" visibility="hidden"/>
      ${hoverDots.join("")}
      ${xTicks}
      <rect id="uaChartHitbox" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent"/>
    </svg>
  </div>`;
}

function renderBreakdownTable(agg, analytics, kairnItems, baseUrl, breakdownTab, mode, lang, light, machineFilter, providerFilter) {
  const isCost = mode === "cost";
  const hasScopeFilter = (machineFilter || "all") !== "all" || (providerFilter || "all") !== "all";
  const showKairn = Boolean(kairnItems.showTab);
  const activeTab = (breakdownTab === "kairn" && !showKairn) ? "model" : breakdownTab;

  const tabs = [
    ["model", lang === "en" ? "Models" : "Modèles"],
    ["commits", lang === "en" ? "Commits & WIP" : "Commits & en cours"],
    ["deliveries", lang === "en" ? "Deliveries" : "Livraisons"],
    ["day", lang === "en" ? "Days" : "Jours"],
    ["project", lang === "en" ? "Projects" : "Projets"],
  ];
  if (showKairn) {
    tabs.push(["kairn", lang === "en" ? "Kairn items" : "Lots Kairn"]);
  }

  let rows = [];
  let totalMetric = 0;
  let colTitle = lang === "en" ? "Model" : "Modèle";
  let coverageNote = "";

  if (activeTab === "model") {
    colTitle = lang === "en" ? "Model" : "Modèle";
    rows = [...agg.byModel].sort((a, b) => isCost
      ? ((b.total_usd - a.total_usd) || (b.processed_tokens - a.processed_tokens))
      : (b.processed_tokens - a.processed_tokens));
    totalMetric = isCost ? agg.totals.total_usd : agg.totals.processed_tokens;
  } else if (activeTab === "commits") {
    colTitle = lang === "en" ? "Commit or in-progress work" : "Commit ou travail en cours";
    const rawCommits = Array.isArray(analytics && analytics.by_commit) ? analytics.by_commit : [];
    rows = rawCommits
      .filter((c) => {
        if (machineFilter && machineFilter !== "all" && c.machine !== machineFilter) return false;
        if (providerFilter && providerFilter !== "all" && c.provider !== providerFilter) return false;
        return true;
      })
      .map((c) => {
        const isCommit = c.kind === "commit" && c.commit_sha;
        const isWip = c.kind === "wip";
        const badge = isCommit
          ? `<span class="ua-badge-commit mono">${esc(shortBuildId(c.commit_sha))}</span>`
          : (isWip
            ? `<span class="ua-badge-wip">${lang === "en" ? "In progress" : "En cours"}</span>`
            : `<span class="ua-badge-commit">${lang === "en" ? "Task" : "Tâche"}</span>`);
        const label = c.subject || c.step_id || c.branch || c.key;
        const subParts = [];
        if (c.project) subParts.push(c.project);
        if (isWip && c.branch) subParts.push(c.branch);
        if (c.step_id && c.step_id !== label) subParts.push(c.step_id);
        if (c.build_id) subParts.push(`build ${shortBuildId(c.build_id)}`);
        return {
          key: c.key,
          badgeHtml: badge,
          label,
          sub: subParts.join(" · "),
          provider: c.provider || "other",
          total_usd: Number(c.total_usd) || 0,
          processed_tokens: Number(c.processed_tokens) || 0,
          uncached_tokens: Number(c.uncached_tokens) || 0,
          priced: Boolean(c.priced),
        };
      })
      .sort((a, b) => isCost
        ? ((b.total_usd - a.total_usd) || (b.processed_tokens - a.processed_tokens))
        : (b.processed_tokens - a.processed_tokens));
    totalMetric = isCost ? agg.totals.total_usd : agg.totals.processed_tokens;
    const cov = analytics && analytics.attribution_coverage;
    if (cov && cov.total_tokens > 0) {
      const pDeliv = formatPct(cov.delivery_tokens, cov.total_tokens);
      const pCommit = formatPct(cov.commit_or_wip_tokens, cov.total_tokens);
      coverageNote = `<div class="ua-kairn-note">${lang === "en"
        ? `Procedural attribution (0 AI): ${pDeliv} by delivery · ${pCommit} by commit or active branch.`
        : `Attribution procédurale (0 IA) : ${pDeliv} par livraison · ${pCommit} par commit ou branche en cours.`}</div>`;
    }
  } else if (activeTab === "deliveries") {
    colTitle = lang === "en" ? "Bridget delivery" : "Livraison Bridget";
    const rawDu = Array.isArray(analytics && analytics.delivery_usage) ? analytics.delivery_usage : [];
    const byBuild = new Map();
    for (const d of rawDu) {
      if (machineFilter && machineFilter !== "all" && d.machine !== machineFilter) continue;
      if (providerFilter && providerFilter !== "all" && d.provider !== providerFilter) continue;
      const bid = d.build_id || "inconnu";
      const rec = byBuild.get(bid) || {
        key: bid,
        build_id: bid,
        package_version: d.package_version || "",
        deployed_at: Number(d.deployed_at) || 0,
        active_secs: Number(d.active_secs) || 0,
        provider: d.provider || "other",
        topProvTokens: 0,
        total_usd: 0,
        processed_tokens: 0,
        uncached_tokens: 0,
        sessions: 0,
        commits_count: 0,
        priced: false,
      };
      const tok = Number(d.processed_tokens) || 0;
      rec.processed_tokens += tok;
      rec.uncached_tokens += Number(d.uncached_tokens) || 0;
      rec.total_usd += d.priced ? (Number(d.total_usd) || 0) : 0;
      rec.sessions += Number(d.sessions) || 0;
      rec.commits_count += Number(d.commits_count) || 0;
      rec.priced = rec.priced || Boolean(d.priced);
      if (tok > rec.topProvTokens) {
        rec.topProvTokens = tok;
        rec.provider = d.provider || "other";
      }
      byBuild.set(bid, rec);
    }
    rows = [...byBuild.values()]
      .sort((a, b) => (b.deployed_at - a.deployed_at) || (b.processed_tokens - a.processed_tokens))
      .map((r) => {
        const hrs = Math.max(0.25, r.active_secs / 3600);
        const rateTxt = formatBurnRateCompact(r.processed_tokens / hrs);
        const subParts = [];
        if (r.deployed_at > 0) subParts.push(formatSlotTime(r.deployed_at, 3600, lang));
        subParts.push(rateTxt);
        if (r.commits_count > 0) subParts.push(`${r.commits_count} commit${r.commits_count > 1 ? "s" : ""}`);
        subParts.push(`${r.sessions} sess.`);
        return {
          key: r.key,
          badgeHtml: `<span class="ua-badge-commit mono">${esc(shortBuildId(r.build_id))}</span>`,
          label: r.package_version ? `v${r.package_version}` : r.build_id,
          sub: subParts.join(" · "),
          provider: r.provider,
          total_usd: r.total_usd,
          processed_tokens: r.processed_tokens,
          uncached_tokens: r.uncached_tokens,
          priced: r.priced,
        };
      });
    totalMetric = isCost ? agg.totals.total_usd : agg.totals.processed_tokens;
  } else if (activeTab === "day") {
    colTitle = lang === "en" ? "Day" : "Jour";
    rows = [...agg.byDay].sort((a, b) => b.key.localeCompare(a.key));
    totalMetric = isCost ? agg.totals.total_usd : agg.totals.processed_tokens;
  } else if (activeTab === "project") {
    colTitle = lang === "en" ? "Project" : "Projet";
    rows = [...agg.byProject].sort((a, b) => isCost
      ? ((b.total_usd - a.total_usd) || (b.processed_tokens - a.processed_tokens))
      : (b.processed_tokens - a.processed_tokens));
    totalMetric = isCost ? agg.totals.total_usd : agg.totals.processed_tokens;
  } else if (activeTab === "kairn") {
    colTitle = lang === "en" ? "Kairn item" : "Lot Kairn";
    const items = kairnItems.list || [];
    rows = items.map((it) => {
      const tokens = Number(it.total_tokens)
        || ((Number(it.input_tokens ?? it.tokens_in) || 0)
          + (Number(it.output_tokens ?? it.tokens_out) || 0)
          + (Number(it.cache_creation_tokens) || 0)
          + (Number(it.cache_read_tokens) || 0));
      const usd = Number(it.estimated_api_equiv_usd ?? it.cost_usd) || 0;
      const proj = it.roadmap_project || "";
      const itemId = it.roadmap_item || it.roadmap_item_id || "";
      const steps = Number(it.steps ?? it.tasks) || 0;
      return {
        key: `${proj}:${itemId}`,
        label: itemId || "-",
        sub: proj ? `${proj} · ${steps} étape${steps > 1 ? "s" : ""}` : "",
        url: kairnItemUrl(baseUrl, proj, itemId),
        provider: "other",
        total_usd: usd,
        processed_tokens: tokens,
        priced: usd > 0 || tokens === 0,
      };
    }).sort((a, b) => isCost ? (b.total_usd - a.total_usd) : (b.processed_tokens - a.processed_tokens));
    totalMetric = rows.reduce((acc, r) => acc + (isCost ? r.total_usd : r.processed_tokens), 0);
  }

  const kairnFilterNote = (activeTab === "kairn" && hasScopeFilter)
    ? `<div class="ua-kairn-note">${lang === "en" ? "Kairn item totals cover the full fleet over the selected window." : "Les totaux par lot Kairn couvrent toute la flotte sur la fenêtre sélectionnée."}</div>`
    : "";

  const maxRowMetric = rows.reduce((m, r) => Math.max(m, isCost ? r.total_usd : r.processed_tokens), 0);

  const bodyHtml = rows.length
    ? rows.slice(0, 60).map((r, idx) => {
      const valMetric = isCost ? r.total_usd : r.processed_tokens;
      const barPct = maxRowMetric > 0 ? (valMetric / maxRowMetric) * 100 : 0;
      const sharePct = formatPct(valMetric, totalMetric);
      const col = providerColor(r.provider, light);
      const logo = (activeTab === "model" || activeTab === "commits" || activeTab === "deliveries") ? vendorLogoSvg(r.provider, 14) : "";
      const badgeHtml = r.badgeHtml || "";
      const labelMain = activeTab === "day"
        ? esc(formatShortDay(r.label, lang))
        : (activeTab === "kairn" && r.url
          ? `<a class="kairn-table-link" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">${esc(r.label)}</a>`
          : esc(r.label));
      const subHtml = activeTab === "day"
        ? `<span class="ua-row-sub mono">${esc(r.key)}</span>`
        : (r.sub ? `<span class="ua-row-sub">${esc(r.sub)}</span>` : "");
      const costCell = r.priced
        ? `<span class="mono">${esc(formatUsd(r.total_usd, lang))}</span>`
        : `<span class="ua-unpriced">${lang === "en" ? "Unpriced" : "Tarif inconnu"}</span>`;
      const tokTip = typeof r.uncached_tokens === "number" && r.uncached_tokens > 0
        ? ` title="${esc(`${lang === "en" ? "Uncached:" : "Hors cache :"} ${formatTokensCompact(r.uncached_tokens)}`)}"`
        : "";
      return `<tr>
        <td class="ua-rank">${idx + 1}</td>
        <td class="ua-col-name">
          <div class="ua-name-line">${logo}${badgeHtml}<span class="ua-name-txt">${labelMain}</span>${subHtml}</div>
          ${svgMicroBar(barPct, col)}
        </td>
        <td class="ua-num">${costCell}</td>
        <td class="ua-num ua-muted">${esc(sharePct)}</td>
        <td class="ua-num mono"${tokTip}>${esc(formatTokensCompact(r.processed_tokens))}</td>
      </tr>`;
    }).join("")
    : `<tr><td colspan="5" class="ua-empty-cell">${
      activeTab === "kairn"
        ? (lang === "en" ? "No delegated tasks linked to a Kairn item in this window." : "Aucune tâche déléguée rattachée à un lot Kairn sur cette période.")
        : (lang === "en" ? "No usage data recorded in this window." : "Aucune consommation enregistrée sur cette fenêtre.")
    }</td></tr>`;

  return `<section class="ua-breakdown">
    <div class="ua-breakdown-head">
      <h3 class="ua-section-title">${lang === "en" ? "Breakdown" : "Répartition"}</h3>
      <div class="ua-seg" role="tablist" aria-label="${lang === "en" ? "Breakdown axis" : "Axe de répartition"}">
        ${tabs.map(([id, lbl]) => `<button type="button" class="ua-seg-btn${activeTab === id ? " active" : ""}" data-ua-breakdown="${esc(id)}">${esc(lbl)}</button>`).join("")}
      </div>
    </div>
    ${kairnFilterNote}${coverageNote}
    <div class="ua-table-wrap">
      <table class="ua-table">
        <thead>
          <tr>
            <th class="ua-rank">#</th>
            <th>${esc(colTitle)}</th>
            <th class="ua-num">${lang === "en" ? "Cost" : "Coût"}</th>
            <th class="ua-num">${lang === "en" ? "Share" : "Part"}</th>
            <th class="ua-num">${lang === "en" ? "Tokens" : "Jetons"}</th>
          </tr>
        </thead>
        <tbody>${bodyHtml}</tbody>
      </table>
    </div>
  </section>`;
}

export function renderUsageModeBar({
  mode,
  windowDays,
  machineFilter,
  providerFilter,
  machines,
  providers,
  lang,
  showAnalyticsFilters,
}) {
  const modes = [
    ["cost", lang === "en" ? "Cost" : "Coûts"],
    ["tokens", lang === "en" ? "Tokens" : "Jetons"],
    ["efficiency", lang === "en" ? "Efficiency" : "Efficacité"],
    ["limits", lang === "en" ? "Limits" : "Limites"],
  ];
  const windows = [
    [1, lang === "en" ? "Past 24h" : "24 h"],
    [7, lang === "en" ? "7 days" : "7 j"],
    [30, lang === "en" ? "30 days" : "30 j"],
    [90, lang === "en" ? "90 days" : "90 j"],
  ];

  const machList = [...(machines || [])];
  if (machineFilter && machineFilter !== "all" && !machList.includes(machineFilter)) {
    machList.unshift(machineFilter);
  }
  const provList = [...(providers || [])];
  if (providerFilter && providerFilter !== "all" && !provList.includes(providerFilter)) {
    provList.unshift(providerFilter);
  }
  const leftFilters = showAnalyticsFilters
    ? `<div class="ua-bar-filters">
        <label class="sr-only" for="uaMachineSelect">${lang === "en" ? "Machine" : "Machine"}</label>
        <select class="ua-select" id="uaMachineSelect">
          <option value="all"${machineFilter === "all" ? " selected" : ""}>${lang === "en" ? "All machines" : "Toutes les machines"}</option>
          ${machList.map((m) => `<option value="${esc(m)}"${machineFilter === m ? " selected" : ""}>${esc(m)}</option>`).join("")}
        </select>
        <label class="sr-only" for="uaProviderSelect">${lang === "en" ? "Provider" : "Fournisseur"}</label>
        <select class="ua-select" id="uaProviderSelect">
          <option value="all"${providerFilter === "all" ? " selected" : ""}>${lang === "en" ? "All providers" : "Tous les fournisseurs"}</option>
          ${provList.map((p) => `<option value="${esc(p)}"${providerFilter === p ? " selected" : ""}>${esc(providerLabel(p, lang))}</option>`).join("")}
        </select>
      </div>`
    : `<div class="ua-bar-title">
        <span class="ua-bar-heading">${lang === "en" ? "Live quotas & routing headroom" : "Quotas en direct et marge de routage"}</span>
      </div>`;

  const winSeg = showAnalyticsFilters
    ? `<div class="ua-seg" role="group" aria-label="${lang === "en" ? "Window" : "Fenêtre"}">
        ${windows.map(([d, lbl]) => `<button type="button" class="ua-seg-btn${Number(windowDays) === d ? " active" : ""}" data-ua-window="${d}">${esc(lbl)}</button>`).join("")}
      </div>`
    : "";

  return `<div class="ua-topbar">
    ${leftFilters}
    <div class="ua-bar-right">
      ${winSeg}
      <div class="ua-seg" role="tablist" aria-label="${lang === "en" ? "Energy mode" : "Mode Énergie"}">
        ${modes.map(([id, lbl]) => `<button type="button" class="ua-seg-btn${mode === id ? " active" : ""}" role="tab" aria-selected="${mode === id ? "true" : "false"}" data-ua-mode="${id}">${esc(lbl)}</button>`).join("")}
      </div>
    </div>
  </div>`;
}

export function renderUsageAnalyticsPanel({
  analyticsData,
  analyticsLoading,
  analyticsLoadedWindow,
  usageData,
  arbitrageData,
  mode,
  windowDays,
  machineFilter,
  providerFilter,
  breakdownTab,
  lang,
}) {
  const light = isLightTheme();
  const analytics = analyticsData && analyticsData.analytics ? analyticsData.analytics : null;
  const agg = aggregateFiltered(analytics, machineFilter || "all", providerFilter || "all");
  const topBar = renderUsageModeBar({
    mode,
    windowDays,
    machineFilter: machineFilter || "all",
    providerFilter: providerFilter || "all",
    machines: agg.machines,
    providers: agg.providers,
    lang,
    showAnalyticsFilters: true,
  });

  if (analyticsLoading && (!analyticsData || Number(analyticsLoadedWindow) !== Number(windowDays))) {
    return `${topBar}<div class="empty-box">${lang === "en" ? "Computing fleet costs and token analytics..." : "Calcul des coûts et jetons de la flotte en cours..."}</div>`;
  }

  if (analyticsData && analyticsData.degraded && !analytics) {
    const reason = analyticsData.degraded_reason || (lang === "en" ? "master unreachable" : "maître injoignable");
    return `${topBar}<div class="ua-error-box">
      <div class="ua-error-title">${lang === "en" ? "Analytics unavailable" : "Données indisponibles"}</div>
      <div class="ua-error-reason">${esc(reason)}</div>
      <button type="button" class="btn sm" id="uaRetryBtn">${lang === "en" ? "Retry" : "Réessayer"}</button>
    </div>`;
  }

  const degradedNote = analyticsData && analyticsData.degraded
    ? `<div class="ua-degraded">${esc(lang === "en" ? "Partial analytics" : "Données partielles")} : ${esc(analyticsData.degraded_reason || "indisponible")}</div>`
    : "";

  const isCost = mode === "cost";
  const totals = agg.totals;
  const sortedProviders = [...agg.byProvider].sort((a, b) => isCost
    ? ((b.total_usd - a.total_usd) || (b.processed_tokens - a.processed_tokens))
    : (b.processed_tokens - a.processed_tokens));

  const heroValue = isCost ? formatUsd(totals.total_usd, lang) : formatTokensCompact(totals.processed_tokens);
  const sessionsTxt = `${formatInt(totals.sessions_count, lang)} ${totals.sessions_count > 1 ? "sessions" : "session"}`;
  const apiEstTip = lang === "en"
    ? "Estimated equivalent at public API token rates (2026 reference grid), including runs covered by flat subscriptions. Unrecognized models show Unpriced."
    : "Équivalent estimé au tarif API public par jeton (grille de référence 2026), y compris pour les exécutions couvertes par un forfait. Les modèles sans grille publique affichent Tarif inconnu.";
  const heroSub = isCost
    ? `${esc(sessionsTxt)} · <span class="ua-est-hint" title="${esc(apiEstTip)}">${lang === "en" ? "API estimate" : "Estimation API"}</span>`
    : esc(sessionsTxt);
  const unpricedNote = (isCost && totals.unpriced_tokens > 0)
    ? `<div class="ua-hero-note">+ ${esc(formatTokensCompact(totals.unpriced_tokens))} ${lang === "en" ? "unpriced tokens (e.g. GLM)" : "jetons sans tarif public (ex. GLM)"}</div>`
    : "";

  const provRowsHtml = sortedProviders.length
    ? sortedProviders.map((p) => {
      const col = providerColor(p.provider, light);
      const primary = isCost
        ? (p.priced ? formatUsd(p.total_usd, lang) : (lang === "en" ? "Unpriced" : "Tarif inconnu"))
        : formatTokensCompact(p.processed_tokens);
      const share = isCost
        ? formatPct(p.total_usd, totals.total_usd)
        : formatPct(p.processed_tokens, totals.processed_tokens);
      const secondary = isCost
        ? `${share} · ${formatTokensCompact(p.processed_tokens)} ${lang === "en" ? "tokens" : "jetons"}`
        : `${share} · ${p.priced ? formatUsd(p.total_usd, lang) : (lang === "en" ? "Unpriced" : "Tarif inconnu")}`;
      const isSelected = providerFilter === p.provider;
      const sessLabel = `${formatInt(p.sessions, lang)} ${p.sessions > 1 ? "sessions" : "session"}`;
      return `<div class="ua-prov-row${isSelected ? " active" : ""}" role="option" tabindex="0" aria-selected="${isSelected ? "true" : "false"}" data-ua-pick-provider="${esc(p.provider)}">
        <div class="ua-prov-top">
          <span class="ua-prov-id">${svgDot(col, 8)}${vendorLogoSvg(p.provider, 15)}<span class="ua-prov-name">${esc(providerLabel(p.provider, lang))}</span><span class="ua-prov-sess">· ${esc(sessLabel)}</span></span>
          <span class="ua-prov-val mono">${esc(primary)}</span>
        </div>
        <div class="ua-prov-sub">${esc(secondary)}</div>
      </div>`;
    }).join("")
    : `<div class="ua-muted-box">${lang === "en" ? "No provider activity in this window." : "Aucune activité fournisseur sur cette fenêtre."}</div>`;

  const days = buildDayAxis(windowDays, analytics && analytics.now, agg.filtered);
  const chartHtml = renderDailyChart(days, sortedProviders, agg.byDayProvider, mode, lang, light);

  // Calcul du multiplicateur d'abonnement (valeur API / cout mensuel proratise).
  // Masque quand un filtre machine est actif car les forfaits couvrent toute la flotte.
  const { monthlyUsd, planCount } = computeMonthlyPlansUsd(usageData, arbitrageData, providerFilter || "all");
  const prorataPlanUsd = monthlyUsd * (Math.max(1, Number(windowDays) || 30) / 30);
  const hasMultiplier = (machineFilter || "all") === "all" && prorataPlanUsd > 0 && totals.total_usd > 0;
  const multVal = hasMultiplier ? (totals.total_usd / prorataPlanUsd) : 0;

  const uncachedInput = totals.input_tokens + totals.cache_creation_tokens;
  const kpiCards = [
    {
      label: lang === "en" ? "Processed tokens" : "Jetons traités",
      value: formatTokensCompact(totals.processed_tokens),
      cls: "",
    },
    {
      label: lang === "en" ? "Cached input" : "Entrée en cache",
      value: formatTokensCompact(totals.cache_read_tokens),
      cls: "",
    },
    {
      label: lang === "en" ? "Uncached input" : "Entrée hors cache",
      tip: lang === "en" ? "Direct input + cache creation tokens" : "Entrée directe + écriture de cache",
      value: formatTokensCompact(uncachedInput),
      cls: "",
    },
    {
      label: lang === "en" ? "Output" : "Sortie",
      value: formatTokensCompact(totals.output_tokens),
      cls: "",
    },
    {
      label: lang === "en" ? "Cache savings" : "Économie de cache",
      value: formatUsd(totals.cache_savings_usd, lang),
      cls: " ua-kpi-ok",
    },
  ];
  if (hasMultiplier) {
    kpiCards.push({
      label: lang === "en" ? "Plan multiplier" : "Multiplicateur abo.",
      value: `x${multVal.toFixed(multVal >= 10 ? 0 : 1)}`,
      sub: `${planCount} forfait${planCount > 1 ? "s" : ""} · ${formatUsd(prorataPlanUsd, lang)}`,
      cls: " ua-kpi-accent",
    });
  }

  const totalsHtml = `<section class="ua-totals">
    <h3 class="ua-section-title">${lang === "en" ? "Totals" : "Totaux"}</h3>
    <div class="ua-kpi-grid">
      ${kpiCards.map((k) => `<div class="ua-kpi"${k.tip ? ` title="${esc(k.tip)}"` : ""}>
        <div class="ua-kpi-lbl">${esc(k.label)}</div>
        <div class="ua-kpi-val mono${k.cls}">${esc(k.value)}</div>
        ${k.sub ? `<div class="ua-kpi-sub">${esc(k.sub)}</div>` : ""}
      </div>`).join("")}
    </div>
  </section>`;

  // Barres empilees par type (et par vitesse uniquement si Fast/Priority > 0 en mode Cout).
  const typeColors = light
    ? { in: "#475569", cr: "#0284c7", cw: "#d97706", out: "#16a34a" }
    : { in: "#94a3b8", cr: "#60a5fa", cw: "#f59e0b", out: "#4ade80" };
  const typeSegs = isCost
    ? [
      { label: lang === "en" ? "Input" : "Entrée", value: totals.input_usd, formatted: formatUsd(totals.input_usd, lang), color: typeColors.in },
      { label: lang === "en" ? "Cache read" : "Lecture cache", value: totals.cache_read_usd, formatted: formatUsd(totals.cache_read_usd, lang), color: typeColors.cr },
      { label: lang === "en" ? "Cache write" : "Écriture cache", value: totals.cache_write_usd, formatted: formatUsd(totals.cache_write_usd, lang), color: typeColors.cw },
      { label: lang === "en" ? "Output" : "Sortie", value: totals.output_usd, formatted: formatUsd(totals.output_usd, lang), color: typeColors.out },
    ]
    : [
      { label: lang === "en" ? "Input" : "Entrée", value: totals.input_tokens, formatted: formatTokensCompact(totals.input_tokens), color: typeColors.in },
      { label: lang === "en" ? "Cache read" : "Lecture cache", value: totals.cache_read_tokens, formatted: formatTokensCompact(totals.cache_read_tokens), color: typeColors.cr },
      { label: lang === "en" ? "Cache write" : "Écriture cache", value: totals.cache_creation_tokens, formatted: formatTokensCompact(totals.cache_creation_tokens), color: typeColors.cw },
      { label: lang === "en" ? "Output" : "Sortie", value: totals.output_tokens, formatted: formatTokensCompact(totals.output_tokens), color: typeColors.out },
    ];

  const showSpeedCard = isCost && totals.fast_usd > 0;
  const speedSegs = [
    { label: "Standard", value: totals.standard_usd, formatted: formatUsd(totals.standard_usd, lang), color: light ? "#475569" : "#94a3b8" },
    { label: lang === "en" ? "Fast" : "Rapide", value: totals.fast_usd, formatted: formatUsd(totals.fast_usd, lang), color: light ? "#c96442" : "#e07a52" },
  ];

  const renderBarCard = (title, segs, rightMeta) => `<div class="ua-bar-card">
    <div class="ua-bar-head">
      <span class="ua-section-title">${esc(title)}</span>
      ${rightMeta ? `<span class="ua-bar-meta mono">${esc(rightMeta)}</span>` : ""}
    </div>
    ${svgStackedBar(segs)}
    <div class="ua-bar-legend">
      ${segs.map((s) => `<span class="ua-leg-item">${svgDot(s.color, 7)}<span>${esc(s.label)} :</span><strong class="mono">${esc(s.formatted)}</strong></span>`).join("")}
    </div>
  </div>`;

  const barsHtml = `<div class="ua-bars-grid${showSpeedCard ? "" : " single"}">
    ${renderBarCard(
      isCost ? (lang === "en" ? "Cost by type" : "Coût par type") : (lang === "en" ? "Tokens by type" : "Jetons par type"),
      typeSegs,
      "",
    )}
    ${showSpeedCard ? renderBarCard(
      lang === "en" ? "Cost by speed" : "Coût par vitesse",
      speedSegs,
      `${lang === "en" ? "Premium" : "Surcoût"} : ${formatUsd(totals.fast_premium_usd, lang)}`,
    ) : ""}
  </div>`;

  const kairnList = Array.isArray(analyticsData && analyticsData.by_roadmap_item)
    ? analyticsData.by_roadmap_item
    : [];
  const kairnTabVisible = Boolean(
    (analyticsData && analyticsData.kairn_configured) || kairnList.length > 0,
  );
  const burnHtml = renderBurnRateCard(analytics, machineFilter || "all", providerFilter || "all", lang, light);
  const breakdownHtml = renderBreakdownTable(
    agg,
    analytics,
    { showTab: kairnTabVisible, list: kairnList },
    analyticsData && analyticsData.base_url ? analyticsData.base_url : "",
    breakdownTab || "model",
    mode,
    lang,
    light,
    machineFilter || "all",
    providerFilter || "all",
  );

  return `${topBar}${degradedNote}
  <div class="ua-panel">
    <section class="ua-hero">
      <div class="ua-hero-left">
        <div class="ua-hero-num mono">${esc(heroValue)}</div>
        <div class="ua-hero-sub">${heroSub}</div>
        ${unpricedNote}
        <div class="ua-prov-list" role="listbox" aria-label="${lang === "en" ? "Providers" : "Fournisseurs"}">${provRowsHtml}</div>
      </div>
      <div class="ua-hero-right">${chartHtml}</div>
    </section>
    ${burnHtml}
    ${totalsHtml}
    ${barsHtml}
    ${breakdownHtml}
  </div>`;
}

export function wireUsageModeBarHandlers(root, {
  onUsageTab,
  onAnalyticsWindow,
  onAnalyticsMachine,
  onAnalyticsProvider,
}) {
  if (!root) return;
  for (const btn of root.querySelectorAll("[data-ua-mode]")) {
    btn.onclick = () => {
      const m = btn.getAttribute("data-ua-mode");
      if (m && typeof onUsageTab === "function") onUsageTab(m);
    };
  }
  for (const btn of root.querySelectorAll("[data-ua-window]")) {
    btn.onclick = () => {
      const d = Number(btn.getAttribute("data-ua-window"));
      if (d && typeof onAnalyticsWindow === "function") onAnalyticsWindow(d);
    };
  }
  const machSel = root.querySelector("#uaMachineSelect");
  if (machSel) {
    machSel.onchange = () => {
      if (typeof onAnalyticsMachine === "function") onAnalyticsMachine(machSel.value || "all");
    };
  }
  const provSel = root.querySelector("#uaProviderSelect");
  if (provSel) {
    provSel.onchange = () => {
      if (typeof onAnalyticsProvider === "function") onAnalyticsProvider(provSel.value || "all");
    };
  }
}

export function wireUsageAnalyticsHandlers(root, ctx) {
  wireUsageModeBarHandlers(root, ctx);
  if (!root) return;

  const retryBtn = root.querySelector("#uaRetryBtn");
  if (retryBtn) {
    retryBtn.onclick = () => {
      if (typeof ctx.onAnalyticsRetry === "function") ctx.onAnalyticsRetry();
    };
  }

  for (const btn of root.querySelectorAll("[data-ua-breakdown]")) {
    btn.onclick = () => {
      const tab = btn.getAttribute("data-ua-breakdown");
      if (tab && typeof ctx.onAnalyticsBreakdown === "function") ctx.onAnalyticsBreakdown(tab);
    };
  }
  for (const row of root.querySelectorAll("[data-ua-pick-provider]")) {
    const activate = () => {
      const prov = row.getAttribute("data-ua-pick-provider");
      if (!prov || typeof ctx.onAnalyticsProvider !== "function") return;
      ctx.onAnalyticsProvider(ctx.providerFilter === prov ? "all" : prov);
    };
    row.onclick = activate;
    row.onkeydown = (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        activate();
      }
    };
  }

  wireBurnRateHandlers(root);

  // Survol interactif du graphe journalier (attributs SVG uniquement, zero inline style).
  const svg = root.querySelector("#uaDailyChartSvg");
  const hitbox = root.querySelector("#uaChartHitbox");
  const cross = root.querySelector("#uaCrosshair");
  const readout = root.querySelector("#uaChartReadout");
  if (!svg || !hitbox || !cross || !readout || !lastChartState || !lastChartState.days.length) return;

  const st = lastChartState;
  const defaultReadout = readout.textContent;
  const hideHover = () => {
    cross.setAttribute("visibility", "hidden");
    for (const dot of svg.querySelectorAll("[data-ua-dot]")) {
      dot.setAttribute("visibility", "hidden");
    }
    readout.textContent = defaultReadout;
  };

  const clientXToSvgX = (clientX) => {
    if (typeof svg.createSVGPoint === "function" && typeof svg.getScreenCTM === "function") {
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
    return rect.width ? ((clientX - rect.left) / rect.width) * st.W : 0;
  };

  hitbox.onpointermove = (ev) => {
    const svgX = clientXToSvgX(ev.clientX);
    const ratio = Math.max(0, Math.min(1, (svgX - st.padL) / Math.max(1, st.plotW)));
    const idx = st.days.length <= 1 ? 0 : Math.round(ratio * (st.days.length - 1));
    const dayIso = st.days[idx];
    const xPos = st.seriesMeta[0] && st.seriesMeta[0].pts[idx] ? st.seriesMeta[0].pts[idx].x : st.padL;
    cross.setAttribute("x1", xPos.toFixed(1));
    cross.setAttribute("x2", xPos.toFixed(1));
    cross.setAttribute("visibility", "visible");

    const parts = [];
    for (const s of st.seriesMeta) {
      const pt = s.pts[idx];
      const dot = svg.querySelector(`[data-ua-dot="${CSS.escape(s.provider)}"]`);
      if (dot && pt) {
        dot.setAttribute("cx", pt.x.toFixed(1));
        dot.setAttribute("cy", pt.y.toFixed(1));
        dot.setAttribute("visibility", pt.v > 0 ? "visible" : "hidden");
      }
      if (pt && pt.v > 0) {
        const valTxt = st.mode === "cost" ? formatUsd(pt.v, st.lang) : formatTokensCompact(pt.v);
        parts.push(`${s.label} ${valTxt}`);
      }
    }
    const dayTxt = formatShortDay(dayIso, st.lang);
    readout.textContent = parts.length ? `${dayTxt} : ${parts.join(" · ")}` : `${dayTxt} : 0`;
  };
  hitbox.onpointerleave = hideHover;
}

function wireBurnRateHandlers(root) {
  if (!root || !lastBurnState) return;
  const sec = root.querySelector("#uaBurnSection");
  if (!sec) return;
  const rerenderBurn = () => {
    if (!lastBurnState) return;
    const html = renderBurnRateCard(
      lastBurnState.analytics,
      lastBurnState.machineFilter,
      lastBurnState.providerFilter,
      lastBurnState.lang,
      lastBurnState.light,
    );
    const wrap = document.createElement("div");
    wrap.innerHTML = html;
    const fresh = wrap.firstElementChild;
    if (fresh && sec.parentNode) {
      sec.parentNode.replaceChild(fresh, sec);
      wireBurnRateHandlers(root);
    }
  };
  for (const btn of sec.querySelectorAll("[data-ub-scope]")) {
    btn.onclick = () => {
      const s = btn.getAttribute("data-ub-scope");
      if (s && s !== burnUiState.scope) {
        burnUiState.scope = s;
        rerenderBurn();
      }
    };
  }
  for (const btn of sec.querySelectorAll("[data-ub-metric]")) {
    btn.onclick = () => {
      const m = btn.getAttribute("data-ub-metric");
      if (m && m !== burnUiState.metric) {
        burnUiState.metric = m;
        rerenderBurn();
      }
    };
  }
  for (const el of sec.querySelectorAll("[data-ub-deliv]")) {
    el.onclick = () => {
      const bid = el.getAttribute("data-ub-deliv");
      if (bid) {
        burnUiState.selectedBuildId = bid;
        rerenderBurn();
      }
    };
  }

  const svg = sec.querySelector("#uaBurnChartSvg");
  const hitbox = sec.querySelector("#uaBurnHitbox");
  const cross = sec.querySelector("#uaBurnCrosshair");
  const readout = sec.querySelector("#uaBurnReadout");
  const st = lastBurnState;
  if (!svg || !hitbox || !cross || !readout || !st.slots.length) return;

  const defaultReadout = readout.textContent;
  const hideHover = () => {
    cross.setAttribute("visibility", "hidden");
    for (const dot of svg.querySelectorAll("[data-ub-dot]")) {
      dot.setAttribute("visibility", "hidden");
    }
    readout.textContent = defaultReadout;
  };
  const clientXToSvgXSlot = (clientX) => {
    if (typeof svg.createSVGPoint === "function" && typeof svg.getScreenCTM === "function") {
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
    return rect.width ? ((clientX - rect.left) / rect.width) * st.W : 0;
  };

  hitbox.onpointermove = (ev) => {
    const svgX = clientXToSvgXSlot(ev.clientX);
    const ratio = Math.max(0, Math.min(1, (svgX - st.padL) / Math.max(1, st.plotW)));
    const idx = st.slots.length <= 1 ? 0 : Math.min(st.slots.length - 1, Math.floor(ratio * st.slots.length));
    const slotTs = st.slots[idx];
    const firstSeries = st.seriesMeta[0];
    const xPos = firstSeries && firstSeries.pts[idx] ? firstSeries.pts[idx].x : st.padL;
    cross.setAttribute("x1", xPos.toFixed(1));
    cross.setAttribute("x2", xPos.toFixed(1));
    cross.setAttribute("visibility", "visible");

    const parts = [];
    for (const s of st.seriesMeta) {
      const pt = s.pts[idx];
      const dot = svg.querySelector(`[data-ub-dot="${CSS.escape(s.key)}"]`);
      if (dot && pt) {
        dot.setAttribute("cx", pt.x.toFixed(1));
        dot.setAttribute("cy", pt.y.toFixed(1));
        dot.setAttribute("visibility", pt.v > 0 ? "visible" : "hidden");
      }
      if (pt && pt.v > 0) {
        parts.push(`${s.label} ${formatBurnRateCompact(pt.v)}`);
      }
    }
    const slotDelivs = st.delivMarkers
      .flatMap((m) => m.items)
      .filter((d) => d.deployed_at >= slotTs && d.deployed_at < slotTs + st.bucketSecs);
    if (slotDelivs.length) {
      const bStr = slotDelivs.map((d) => shortBuildId(d.build_id)).join(", ");
      parts.push(`${st.lang === "en" ? "Delivery" : "Livraison"} ${bStr}`);
    }
    const whenTxt = formatSlotTime(slotTs, st.bucketSecs, st.lang);
    readout.textContent = parts.length ? `${whenTxt} : ${parts.join(" · ")}` : `${whenTxt} : 0/h`;
  };
  hitbox.onpointerleave = hideHover;
}
