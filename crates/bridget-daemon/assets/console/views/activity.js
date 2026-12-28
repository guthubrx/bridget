import { vendorLogoSvg } from "../logos.js";
import {
  bandeauBlocageHtml,
  humaniserTexteVisible,
  pastilleEtatHtml,
  pctLeftCls,
  pctWidthCls,
  shortHumanId,
} from "../grammaire.js";
import { renderEntityBadge } from "./project_identity.js";

function setLeftPctCls(el, pct) {
  const positions = [...el.classList].filter((cls) => cls.startsWith("gk-l-"));
  el.classList.remove(...positions);
  el.classList.add(pctLeftCls(pct));
}

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function fmtSecs(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  return m < 60 ? `${m}m ${r}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
const fmtDuration = (s, e, n) => (s ? fmtSecs((e || n || Math.floor(Date.now() / 1000)) - s) : "-");
function fmtTime(ts) {
  if (!ts) return "-";
  try { return new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); } catch { return String(ts); }
}
const fmtTokens = (n) => { const v = Number(n) || 0; return !v ? "-" : (v >= 1e6 ? `${(v / 1e6).toFixed(2)} M` : (v >= 1e3 ? `${(v / 1e3).toFixed(1)} k` : String(v))); };
const fmtCost = (usd) => (usd == null || Number.isNaN(Number(usd)) ? "" : (Number(usd) < 0.01 ? `~$${Number(usd).toFixed(4)}` : `~$${Number(usd).toFixed(2)}`));

const STATE_MAP = {
  running: ["En cours", "actif"], launching: ["Lancement", "demarrage"], working: ["En cours", "actif"], starting: ["Démarrage", "demarrage"],
  mission_pending: ["Remise en attente", "en_attente"], confirming: ["Confirmation en attente", "en_attente"], queued: ["En file", "en_attente"], admitted: ["Admise", "en_attente"], waiting_dependencies: ["En attente", "en_attente"],
  waiting_for_children: ["Attente enfants", "actif"], cancelling: ["Annulation…", "attention"], completed: ["Terminé", "termine_ok"], result_available: ["Terminée", "termine_ok"],
  partial_failure: ["Partiel", "attention"], failed: ["En échec", "echec"], cancelled: ["Annulé", "annule"],
  skipped_condition_not_met: ["Branche écartée", "ecarte"], skipped_dependency_failed: ["Sautée (dép.)", "ecarte"],
};
const stateBadge = (st) => {
  const [label, statut] = STATE_MAP[st] || [humaniserTexteVisible(st || "En file"), "en_attente"];
  return pastilleEtatHtml({ statut, libelleOverride: label });
};
const CIRCLED = ["①","②","③","④","⑤","⑥","⑦","⑧","⑨","⑩","⑪","⑫","⑬","⑭","⑮","⑯","⑰","⑱","⑲","⑳"];
const stepNumTag = (n) => CIRCLED[n - 1] || `#${n}`;
const engColorCls = (e) => ({ claude: "eng-claude", codex: "eng-codex", antigravity: "eng-agy", cursor: "eng-cursor", gemini: "eng-gemini" }[String(e || "").toLowerCase()] || "eng-other");

function segProgressBar(p) {
  const states = (p && Array.isArray(p.step_states) && p.step_states.length) ? p.step_states : null;
  const toCls = (st) => st === "completed" ? "ok" : (st === "running" || st === "launching" ? "run" : (st === "failed" || st === "cancelled" ? "err" : (String(st || "").startsWith("skipped") ? "skip" : "wait")));
  let list = [];
  if (states) list = states.slice(0, 16).map(toCls);
  else {
    const pushN = (c, n) => { for (let i = 0; i < Math.min(16 - list.length, Number(n) || 0); i += 1) list.push(c); };
    pushN("ok", p && p.completed); pushN("run", p && p.running); pushN("err", p && p.failed);
    pushN("skip", (Number(p && p.skipped) || 0) + (Number(p && p.cancelled) || 0));
    pushN("wait", Math.max(0, (Number(p && p.total) || 1) - list.length));
  }
  return `<div class="step-segs" title="${esc(`1 tiret = 1 étape (${(p && p.label) || list.length})`)}">${list.map((c) => `<span class="step-seg ${c}"></span>`).join("")}</div>`;
}
const whenLabel = (w, o) => w === "any_failed" ? "Plan B" : (w === "always" ? "toujours" : (w === "on_outcome" ? ((o || []).includes("failed") ? "si échec" : "condition") : ""));
const fmtShortDate = (ts, nowTs) => {
  if (!ts) return "";
  try {
    const d = new Date(ts * 1000), n = new Date((nowTs || Math.floor(Date.now() / 1000)) * 1000);
    const hm = d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
    return d.toDateString() === n.toDateString() ? hm : `${d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" })} ${hm}`;
  } catch { return ""; }
};
const phaseLabelFr = (p) => ({ waiting: "Attente", producing: "Production", pending_gate: "Prêt gate", running_gate: "Gate", pending_verify: "Prêt vérif.", launching_verify: "Lancement vérif.", verifying: "Vérification", pending_produce: "Révision", launching_produce: "Lancement révision", escalating_candidates: "Escalade Best-of-N", done: "Clôturée" }[p] || p || "-");
const outcomeLabelFr = (o) => ({ approved: "Approuvée (approve)", escalated: "Escaladée", stagnated: "Stagnation détectée", max_iterations_reached: "Plafond atteint", gate_unavailable: "Gate indisponible", verdict_unparseable: "Verdict illisible", budget_exhausted: "Budget épuisé", failed: "Échec d'exécution", cancelled: "Annulée" }[o] || o || "En cours");
const relRange = (s, e, g, n) => (!s ? "" : (!g ? `${fmtTime(s)} → ${fmtTime(e || n || s)}` : `${fmtSecs(Math.max(0, s - g))} → ${fmtSecs(Math.max(0, (e || n || s) - g))}`));

function reconstructReplayState(graph, replay) {
  if (!replay || !replay.enabled) return null;
  const tl = graph.timeline || [], idx = Math.max(0, Math.min(tl.length - 1, replay.index || 0));
  const stepStates = Object.create(null);
  for (let i = 0; i <= idx && i < tl.length; i += 1) {
    const ev = tl[i];
    if (!ev.step_id) continue;
    if (["step_started", "iteration_started", "map_item_started", "escalation_candidate"].includes(ev.kind)) stepStates[ev.step_id] = "running";
    else if (ev.kind === "step_finished" && ev.state) stepStates[ev.step_id] = ev.state;
  }
  return { stepStates, currentEvent: tl[idx] || null, index: idx, total: tl.length };
}
function orderedSteps(graph) {
  const steps = graph.steps || [], byId = new Map(steps.map((s) => [s.step_id, s]));
  const ids = (graph.topological_order && graph.topological_order.length ? graph.topological_order : steps.map((s) => s.step_id)).filter((id) => byId.has(id));
  for (const s of steps) { if (!ids.includes(s.step_id)) ids.push(s.step_id); }
  return ids.map((id) => byId.get(id));
}

const awaiting = (item) => item?.state === "running" && item.delivery?.state === "mission_pending";
const pendingLabel = (confirmation) => confirmation ? "Confirmation en attente" : "Remise en attente";
function deliveryLabel(step) {
  if (awaiting(step)) return pendingLabel(step.delivery.awaiting_confirmation);
  const held = step.state === "running" && step.map?.items?.filter(awaiting);
  return held?.length ? (held.length === 1 ? pendingLabel(held[0].delivery.awaiting_confirmation) : String(held.length) + " en attente") : "";
}
function buildStepSegments(step, st, nowTs, gStart, pending) {
  if (pending) return { segs: [{ cls: "p3-rev-amber", pct: 100, tone: "warn", title: pending, badge: "En attente", meta: "Remise", desc: "Consultez le détail de cette étape avant toute nouvelle instruction." }], summary: pending, rightTag: "" };
  const cs = step.convergence;
  const isRun = st === "running" || st === "launching";
  const isFail = st === "failed" || st === "cancelled";
  const isSkip = st.startsWith("skipped") || st === "waiting_dependencies";
  const durS = step.started_at ? Math.max(1, (step.finished_at || (isRun ? nowTs : step.started_at)) - step.started_at) : 0;
  const eng = step.engine || "auto", mach = step.machine_id || "auto";
  const iters = cs && Array.isArray(cs.iterations) ? cs.iterations : [];

  if (iters.length) {
    const segs = [], maxIt = cs.total_max_iterations || cs.max_iterations || iters.length;
    const rawW = iters.map((it) => Math.max(15, ((it.finished_at || (isRun ? nowTs : it.started_at) || 0) - (it.started_at || 0)) || 60));
    const totW = rawW.reduce((a, b) => a + b, 0) || 1;
    iters.forEach((it, idx) => {
      const isLast = idx === iters.length - 1;
      const share = (rawW[idx] / totW) * 100;
      const hasGate = it.gate_passed != null;
      const hasVer = Boolean(it.verifier_engine || ["approve", "revise", "escalate", "unparseable"].includes(it.verdict) || (isLast && isRun && cs.phase === "verifying"));
      const gatePct = hasGate ? Math.max(3, Math.min(6, share * 0.1)) : 0;
      const verPct = hasVer ? (share - gatePct) * 0.42 : 0;
      const codePct = Math.max(6, share - gatePct - verPct);
      const itDur = it.started_at ? fmtDuration(it.started_at, it.finished_at || (isLast && isRun ? nowTs : step.finished_at), nowTs) : "-";
      const rng = relRange(it.started_at, it.finished_at || (isLast && isRun ? nowTs : step.finished_at), gStart, nowTs);
      const pEng = it.producer_engine || eng, vEng = it.verifier_engine || "vérif.";
      const codeCls = (isLast && isRun && !hasGate && !hasVer) ? "p3-code-run" : ((isLast && isFail && !hasGate && !hasVer) ? "p3-fail-red" : "p3-code-ok");
      const codeTone = codeCls === "p3-fail-red" ? "err" : (codeCls === "p3-code-run" ? "run" : "ok");
      const sha = it.producer_commit ? `Commit ${it.producer_commit.slice(0, 7)}` : "";
      segs.push({
        cls: codeCls, pct: codePct, tone: codeTone,
        title: `Écriture · Itération ${it.iteration}/${maxIt}${it.tier > 0 ? ` (P${it.tier})` : ""}`,
        badge: codeTone === "err" ? "✕ Échec" : (codeTone === "run" ? "● En cours" : (sha ? `✓ ${sha}` : "✓ Terminé")),
        meta: `${itDur}${rng ? ` · ${rng}` : ""} · ${pEng} @ ${mach}`,
        desc: it.tier > 0 ? `Reprise sur palier supérieur (${pEng}).` : (idx > 0 ? "Correction appliquée sur le worktree suite à la révision précédente." : "Production initiale de l'étape sur son worktree isolé."),
      });
      if (hasGate) {
        const gOk = it.gate_passed === true;
        const gResolved = !gOk && (!isLast || !isFail);
        const gCls = gOk ? "p3-gate-ok" : (gResolved ? "p3-gate-warn" : "p3-gate-err");
        const gMs = it.gate_duration_ms != null ? (it.gate_duration_ms < 1000 ? `${it.gate_duration_ms} ms` : fmtSecs(it.gate_duration_ms / 1000)) : "rapide";
        segs.push({
          cls: gCls, pct: gatePct, tone: gOk ? "ok" : (gResolved ? "warn" : "err"),
          title: "Test automatique (Gate)",
          badge: gOk ? `✓ Exit ${it.gate_exit_code ?? 0}` : (gResolved ? `↺ Exit ${it.gate_exit_code ?? "?"}` : `✕ Exit ${it.gate_exit_code ?? "?"}`),
          meta: `${gMs} · 0 jeton LLM · ${mach}`,
          desc: it.gate_output_excerpt ? String(it.gate_output_excerpt).slice(0, 140) : (gOk ? "Porte déterministe passée sans erreur." : (gResolved ? "Porte échouée puis corrigée à l'itération suivante." : "Porte déterministe en échec.")),
        });
      }
      if (hasVer) {
        const v = it.verdict || "";
        const vOk = v === "approve";
        const vRun = !v && isLast && isRun;
        const vResolved = (v === "revise" || v === "unparseable") && (!isLast || !isFail);
        const vCls = vOk ? "p3-ver-ok" : (vRun ? "p3-ver-run" : (vResolved ? "p3-rev-amber" : "p3-ver-err"));
        const vTone = vOk ? "ok" : (vRun ? "run" : (vResolved ? "warn" : "err"));
        const bpCount = (it.blocking_points || []).length;
        const vBadge = vOk ? "✓ Approuvé" : (vRun ? "● Relecture" : (vResolved ? (bpCount ? `↺ ${bpCount} ${bpCount > 1 ? "points" : "point"}` : "↺ Révision") : `✕ ${v || "Refusé"}`));
        const vDesc = it.reason || (bpCount ? it.blocking_points[0] : (vOk ? "Contre-revue orthogonale validée, aucun point bloquant." : "Vérification en cours."));
        segs.push({
          cls: vCls, pct: verPct, tone: vTone,
          title: vResolved ? `Relecture · Révision demandée` : `Vérification · Itération ${it.iteration}/${maxIt}`,
          badge: vBadge,
          meta: `${itDur} · ${vEng}${it.verifier_orthogonal ? " (orthogonal)" : ""} @ ${mach}`,
          desc: String(vDesc).slice(0, 155),
        });
      }
    });
    const revCount = iters.filter((it) => it.verdict === "revise" || it.gate_passed === false).length;
    const summary = revCount ? `Code · ${revCount} ${revCount > 1 ? "révisions" : "révision"} · Vérif` : (iters.some((it) => it.gate_passed != null) ? "Code · Test ✓ · Vérif" : "Code · Vérif");
    return { segs, summary, rightTag: `It. ${cs.current_iteration || iters.length}/${maxIt}` };
  }

  const cls = st === "completed" ? "p3-code-ok" : (isRun ? "p3-code-run" : (isFail ? "p3-fail-red" : "p3-skip"));
  const tone = st === "completed" ? "ok" : (isRun ? "run" : (isFail ? "err" : "muted"));
  const rng = relRange(step.started_at, step.finished_at, gStart, nowTs);
  const durTxt = durS ? fmtSecs(durS) : (isSkip ? "sautée" : "en attente");
  const title = isFail ? "Admission / Exécution · Échec" : (isSkip ? "Étape non exécutée" : (isRun ? "Étape en cours" : "Exécution de l’étape"));
  const badge = st === "completed" ? "✓ Terminé" : (isRun ? "● En cours" : (isFail ? "✕ Échec" : (st.startsWith("skipped") ? "Sautée" : "En attente")));
  const desc = step.error ? String(step.error).slice(0, 160) : (step.factual_summary ? String(step.factual_summary).slice(0, 160) : (isSkip ? "Condition d'entrée non remplie ou dépendance amont en échec." : "Étape unitaire sans boucle de convergence."));
  return {
    segs: [{ cls, pct: 100, tone, title, badge, meta: `${durTxt}${rng ? ` · ${rng}` : ""} · ${eng} @ ${mach}`, desc }],
    summary: isFail ? `Échec · ${durTxt}` : (isSkip ? (st.startsWith("skipped") ? "Branche sautée" : "En attente") : `Durée · ${durTxt}`),
    rightTag: step.map && step.map.items ? `Lot ${step.map.items.filter((i) => i.state === "completed").length}/${step.map.items.length}` : "",
  };
}

let dagZoomMode = (() => { try { return localStorage.getItem("bridget_dag_zoom_mode") === "full" ? "full" : "fit"; } catch { return "fit"; } })();
export function resetActivityDagZoom() {
  dagZoomMode = "fit";
  try { localStorage.removeItem("bridget_dag_zoom_mode"); } catch {}
}

function renderS2AGraph(graph, steps, selectedStepId, replaySnap, nowTs, compact) {
  if (!steps.length) return { html: `<div class="empty-card">Ce graphe ne contient aucune étape.</div>`, ptrPct: 50 };
  const idxMap = new Map(steps.map((s, i) => [s.step_id, i + 1]));
  const effState = (s) => (replaySnap ? (replaySnap.stepStates[s.step_id] || "waiting_dependencies") : s.state);
  const rank = new Map();
  for (const s of steps) {
    const deps = (s.depends_on || []).filter((d) => rank.has(d));
    rank.set(s.step_id, deps.length ? 1 + Math.max(...deps.map((d) => rank.get(d))) : 0);
  }
  const cols = new Map();
  for (const s of steps) {
    const r = rank.get(s.step_id) || 0;
    if (!cols.has(r)) cols.set(r, []);
    cols.get(r).push(s);
  }
  const gStart = graph.created_at || Math.min(...steps.map((s) => s.started_at || nowTs));
  const durMap = new Map(steps.map((s) => {
    const st = effState(s), run = st === "running" || st === "launching";
    const d = s.started_at ? Math.max(1, (s.finished_at || (run ? nowTs : s.started_at)) - s.started_at) : 5;
    return [s.step_id, d];
  }));
  const maxDur = Math.max(10, ...durMap.values());
  const allEqual = new Set([...durMap.values()]).size <= 1;
  const minW = compact ? 168 : 182;
  const widthMap = new Map(steps.map((s) => {
    if (allEqual) return [s.step_id, compact ? 212 : 240];
    const ratio = Math.log(1 + durMap.get(s.step_id)) / Math.log(1 + maxDur);
    return [s.step_id, Math.round(minW + (compact ? 84 : 116) * ratio)];
  }));

  const nodeH = 122, gapX = compact ? 32 : 52, gapY = compact ? 18 : 24, padX = compact ? 6 : 8, padY = compact ? 12 : 18;
  const maxR = Math.max(0, ...cols.keys());
  const colMaxW = [];
  for (let r = 0; r <= maxR; r += 1) {
    colMaxW[r] = Math.max(minW, ...(cols.get(r) || []).map((s) => widthMap.get(s.step_id) || 210));
  }
  const colX = [];
  let curX = padX;
  for (let r = 0; r <= maxR; r += 1) { colX[r] = curX; curX += colMaxW[r] + gapX; }
  const W = Math.max(minW + padX * 2, curX - gapX + padX);
  const maxColCount = Math.max(1, ...[...cols.values()].map((c) => c.length));
  const H = Math.max(nodeH + padY * 2, padY * 2 + maxColCount * nodeH + (maxColCount - 1) * gapY);

  const pos = new Map();
  for (const [r, arr] of cols.entries()) {
    const colH = arr.length * nodeH + (arr.length - 1) * gapY;
    const y0 = Math.max(padY, Math.round((H - colH) / 2));
    arr.forEach((s, i) => pos.set(s.step_id, { x: colX[r], y: y0 + i * (nodeH + gapY), w: widthMap.get(s.step_id) || 220 }));
  }

  const edges = [];
  for (const s of steps) {
    const dst = pos.get(s.step_id), st = effState(s);
    const isSkip = st === "skipped_condition_not_met" || st === "skipped_dependency_failed";
    const edgeCls = isSkip ? "dag-edge skipped" : (st === "running" || st === "launching" ? "dag-edge active" : (st === "completed" ? "dag-edge taken" : (st === "failed" ? "dag-edge err" : "dag-edge")));
    const wLbl = whenLabel(s.when, s.when_outcomes);
    for (const dId of (s.depends_on || [])) {
      const src = pos.get(dId);
      if (!src) continue;
      const x1 = src.x + src.w, y1 = src.y + nodeH / 2, x2 = dst.x, y2 = dst.y + nodeH / 2;
      const dx = Math.max(30, (x2 - x1) * 0.48);
      edges.push(`<path class="${edgeCls}" data-edge-from="${esc(dId)}" data-edge-to="${esc(s.step_id)}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" />`);
      if (wLbl) {
        const mx = Math.round((x1 + x2) / 2), my = Math.min(y1, y2) - 10;
        edges.push(`<text class="dag-edge-lbl${isSkip ? " skipped" : ""}" x="${mx}" y="${my}" text-anchor="middle">${esc(wLbl)}</text>`);
      }
    }
  }

  const nodes = steps.map((s) => {
    const p = pos.get(s.step_id), st = effState(s), num = idxMap.get(s.step_id);
    const usage = s.usage || {};
    const pending = !replaySnap && deliveryLabel(s);
    const isRun = !pending && (st === "running" || st === "launching"), isFail = st === "failed" || st === "cancelled", isOk = st === "completed", isSkip = st.startsWith("skipped");
    const stCls = isOk ? "ok" : (isFail ? "err" : (isRun ? "run" : (isSkip ? "skip" : "wait")));
    const durTxt = s.started_at ? fmtDuration(s.started_at, s.finished_at, nowTs) : (isSkip ? "sautée" : "-");
    const pillIcon = isOk ? "✓ " : (isFail ? "✕ " : (isRun ? "● " : ""));
    const pillCls = isOk ? "act-st-ok" : (isFail ? "act-st-err" : (isRun ? "act-st-run" : (isSkip ? "act-st-skip" : "act-st-wait")));
    const costTxt = usage.estimated_cost_usd != null ? fmtCost(usage.estimated_cost_usd) : (isFail ? "Refusé" : (isSkip ? "Sautée" : ""));
    const { segs, summary, rightTag } = buildStepSegments(s, st, nowTs, gStart, pending);
    const segHtml = segs.map((sg) => {
      const ovTone = sg.tone === "ok" ? "act-st-ok" : (sg.tone === "warn" ? "act-st-warn" : (sg.tone === "err" ? "act-st-err" : (sg.tone === "run" ? "act-st-run" : "act-st-muted")));
      return `<div class="p3-seg ${sg.cls} ${pctWidthCls(sg.pct)}" tabindex="0" data-tip-title="${esc(humaniserTexteVisible(sg.title))}" data-tip-badge="${esc(sg.badge)}" data-tip-tone="${ovTone}" data-tip-meta="${esc(sg.meta)}" data-tip-desc="${esc(humaniserTexteVisible(sg.desc))}"></div>`;
    }).join("");
    const sel = s.step_id === selectedStepId;
    return `<foreignObject x="${p.x}" y="${p.y}" width="${p.w}" height="${nodeH}" class="s2a-fo">
      <div xmlns="http://www.w3.org/1999/xhtml" class="wf-node st-${stCls}${sel ? " active-selected" : ""}" data-sync-step="${esc(s.step_id)}" data-flow-node="${esc(s.step_id)}" tabindex="0" role="button" aria-label="Étape ${num} ${esc(s.step_id)}">
        <div class="wf-row-top"><strong class="wf-title" title="${esc(s.step_id)}">${stepNumTag(num)} ${esc(s.step_id)}</strong><span class="act-badge ${pillCls}">${esc(pillIcon + durTxt)}</span></div>
        <div class="wf-row-mid"><span class="eng-tag"><span class="eng-dot ${engColorCls(s.engine)}"></span>${esc(s.engine || "auto")}${s.machine_id ? ` · ${esc(s.machine_id)}` : ""}</span><span class="mono wf-cost${isFail ? " is-err" : ""}">${esc(costTxt)}</span></div>
        <div class="wf-row-bar">
          <div class="wf-bar-meta mono"><span>${esc(summary)}</span>${rightTag ? `<span>${esc(rightTag)}</span>` : ""}</div>
          <div class="p3-bar">${segHtml}</div>
        </div>
      </div>
    </foreignObject>`;
  }).join("");

  const selPos = pos.get(selectedStepId) || pos.get(steps[0].step_id);
  const selCx = selPos ? Math.round(selPos.x + selPos.w / 2) : Math.round(W / 2);
  const ptrPct = selPos ? Math.max(5, Math.min(95, (selCx / W) * 100)) : 50;
  const html = `<div class="s2a-stage-scroll"><svg class="s2a-dag-svg${dagZoomMode === "fit" ? " is-fit" : ""}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" data-nat-w="${W}" data-nat-h="${H}" data-sel-cx="${selCx}">${edges.join("")}${nodes}</svg></div>`;
  return { html, ptrPct };
}

function fitStageToViewport(root) {
  const sc = root && root.querySelector(".s2a-stage-scroll"), svg = root && root.querySelector(".s2a-dag-svg");
  if (!sc || !svg) return;
  const natW = Number(svg.dataset.natW || 0), natH = Number(svg.dataset.natH || 0), avail = Math.max(180, sc.clientWidth - 4);
  if (!natW || !natH) return;
  const fitScale = natW > avail ? Math.max(0.55, avail / natW) : 1;
  const isFit = dagZoomMode === "fit";
  svg.classList.toggle("is-fit", isFit);
  const scale = isFit ? (natW > avail ? avail / natW : 1) : 1;
  const scaledW = Math.ceil(natW * scale);
  sc.classList.toggle("no-hscroll", scaledW <= sc.clientWidth + 2);
  const zBtn = document.getElementById("actZoomBtn");
  if (zBtn) {
    zBtn.classList.toggle("hidden", fitScale >= 0.99);
    const lbl = isFit ? `${Math.round(scale * 100)}% · 100%` : "100% · Ajuster";
    zBtn.textContent = lbl;
    zBtn.setAttribute("aria-label", `Zoom du graphe (${lbl})`);
  }
  const ptr = root.querySelector(".s2a-pointer");
  if (ptr) {
    const px = Math.max(0, (sc.clientWidth - scaledW) / 2) + Number(svg.dataset.selCx || natW / 2) * scale - sc.scrollLeft;
    setLeftPctCls(ptr, Math.max(5, Math.min(95, (px / Math.max(1, sc.clientWidth)) * 100)));
  }
}

function renderLegendPopover() {
  return `<div class="legend-pop-wrap" tabindex="0"><button class="btn subtle legend-btn" type="button" aria-label="Afficher la légende">? Légende</button><div class="legend-pop"><div class="lg-sec"><strong>Couleur = statut</strong><div class="lg-row"><span><strong class="lg-ok">●</strong> Réussi</span><span><strong class="lg-run">●</strong> En cours</span><span><strong class="lg-err">●</strong> Échec</span><span><strong class="lg-skip">●</strong> Sauté</span></div></div><div class="lg-sec"><strong>Motif = nature</strong><div class="lg-row"><span><span class="swatch swatch-solid"></span>Écriture</span><span><span class="swatch swatch-tick"></span>Test (Gate)</span><span><span class="swatch swatch-hatch"></span>Vérification</span><span><span class="swatch swatch-amber"></span>Révision corrigée</span></div></div><div class="row-sub">Largeur des boîtes = durée (échelle logarithmique). Survolez chaque segment pour son détail.</div></div></div>`;
}

function renderReplayBar(graph, replay, replaySnap) {
  const tl = graph.timeline || [];
  const enabled = Boolean(replay && replay.enabled), idx = replaySnap ? replaySnap.index : Math.max(0, tl.length - 1), ev = tl[idx] || tl[tl.length - 1];
  const ctrls = tl.length
    ? (enabled
      ? `<button class="btn subtle" type="button" id="actPrevBtn" aria-label="Jalon précédent" ${idx <= 0 ? "disabled" : ""}>◀</button><button class="btn subtle" type="button" id="actPlayBtn">${replay.playing ? "⏸ Pause" : "▶ Lire"}</button><button class="btn subtle" type="button" id="actNextBtn" aria-label="Jalon suivant" ${idx >= tl.length - 1 ? "disabled" : ""}>▶</button><input id="actReplaySlider" class="replay-slider" type="range" min="0" max="${Math.max(0, tl.length - 1)}" value="${idx}" aria-label="Position dans la chronologie" /><span class="mono row-sub">${idx + 1}/${tl.length}</span>`
      : `<span class="row-sub">${tl.length} jalons</span>`)
    : `<span class="row-sub">Chronologie en direct</span>`;
  return `<div class="replay-bar"><div class="replay-controls">${tl.length ? `<button class="btn subtle${!enabled ? " active-pill" : ""}" type="button" id="actLiveBtn">En direct</button><button class="btn subtle${enabled ? " active-pill" : ""}" type="button" id="actReplayBtn">Replay</button>` : ""}${ctrls}<span class="u-flex-1"></span><button class="btn subtle hidden" type="button" id="actZoomBtn" aria-label="Basculer le zoom du graphe" title="Basculer entre ajustement automatique et taille réelle"></button>${renderLegendPopover()}</div>${enabled && ev ? `<div class="replay-caption"><span class="act-badge act-st-muted">Chronologie</span><span class="mono">${esc(fmtTime(ev.ts))}</span><span>${esc(humaniserTexteVisible(ev.label))}</span>${ev.estimated ? `<span class="act-badge act-st-warn">estimé</span>` : ""}</div>` : ""}</div>`;
}

function safeKairnUrl(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 512 || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === "https:") return trimmed;
    if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) {
      return trimmed;
    }
  } catch {
    return null;
  }
  return null;
}

function roadmapRefBadge(ref, linkable = true) {
  if (!ref || !ref.item_id) return "";
  const label = `Kairn · ${ref.item_id}`;
  const title = `Lot Kairn (${ref.project_id || "?"} / ${ref.item_id})`;
  const safeUrl = linkable ? safeKairnUrl(ref.url) : null;
  if (safeUrl) {
    return `<a class="btn subtle kairn-ref-link" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer" title="${esc(title)}">↗ ${esc(label)}</a>`;
  }
  return `<span class="act-badge kairn-ref-badge" title="${esc(title)}">${esc(label)}</span>`;
}

function renderAnchoredDetail(graph, step, stepNum, nowTs, ptrPct, replay) {
  if (!step) return "";
  const ec = step.exit_conditions || {}, convCfg = ec.convergence, cs = step.convergence, ms = step.map, usage = step.usage || {};
  const logo = vendorLogoSvg(step.engine, 16);
  const stepEnd = step.finished_at || (["completed", "failed", "cancelled"].includes(step.state) ? graph.finished_at : null);
  const isErr = step.state === "failed" || step.state === "cancelled", durTxt = fmtDuration(step.started_at, stepEnd, nowTs);
  const rng = relRange(step.started_at, stepEnd, graph.created_at || step.started_at, nowTs);
  const handoff = (item) => !replay && step.state === "running" && awaiting(item) ? item.delivery.dispatch_refusal?.message || (item.delivery.awaiting_confirmation ? "La remise n’est pas encore confirmée. Ne renvoyez pas la consigne." : "La consigne attend sa remise.") : "";
  const errHtml = handoff(step) ? `<div class="insp-box wrap-text">${esc(humaniserTexteVisible(handoff(step)))}</div>` : step.error
    ? bandeauBlocageHtml({
        titre: `Cause de l'échec (${durTxt}${rng ? ` · ${rng}` : ""})`,
        motif: humaniserTexteVisible(step.error),
        bloquant: true,
      })
    : "";
  const metaCard = `<div class="s2a-meta-card">
    <div class="insp-kv"><span class="row-sub">Prérequis</span><strong>${esc((step.depends_on || []).join(", ") || "Aucun")}</strong></div>
    <div class="insp-kv"><span class="row-sub">Démarrage</span><strong>${esc(ec.when === "on_outcome" ? "Selon le résultat prévu (" + (ec.when_outcomes || []).map(humaniserTexteVisible).join(", ") + ")" : ec.when === "any_failed" ? "Si une étape requise échoue" : (step.depends_on?.length ? "Après réussite des étapes requises" : "Dès que possible"))} · ${ec.on_failure === "cancel_graph" ? "Annuler le graphe en cas d’échec" : "En cas d’échec, poursuivre les étapes indépendantes"}</strong></div>
    <div class="insp-kv"><span class="row-sub">Durée, jetons et coût</span><strong class="mono">${esc(durTxt)}${usage.total_tokens ? ` · ${esc(fmtTokens(usage.total_tokens))}` : ""}${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}</strong></div>
    ${convCfg ? `<div class="insp-kv"><span class="row-sub">Convergence</span><span>${esc(outcomeLabelFr(convCfg.actual_outcome))} · max ${esc(convCfg.total_max_iterations)} it.</span></div>` : ""}
    ${convCfg && convCfg.gate_argv && convCfg.gate_argv.length ? `<div class="insp-kv"><span class="row-sub">Gate</span><code class="wrap-code">${esc(convCfg.gate_argv.join(" "))}</code></div>` : ""}
    ${step.roadmap_ref ? `<div class="insp-kv"><span class="row-sub">Roadmap Kairn</span>${roadmapRefBadge(step.roadmap_ref, true)}</div>` : ""}
  </div>`;
  let iterHtml = "";
  if (cs && cs.iterations && cs.iterations.length) {
    const hasGate = Boolean(convCfg && convCfg.gate_argv && convCfg.gate_argv.length);
    const rows = cs.iterations.map((it) => {
      const isCurrent = it.iteration === cs.current_iteration && !it.finished_at && !stepEnd;
      const gateStr = it.gate_passed === true
        ? `gate ✓ (${it.gate_exit_code ?? 0})`
        : it.gate_passed === false
          ? `gate ✕ (${it.gate_exit_code ?? "?"})`
          : hasGate
            ? (isCurrent && cs.phase === "gating"
                ? "gate en cours"
                : (!it.finished_at && !stepEnd ? "gate en attente" : "gate non exécuté"))
            : "sans gate";
      const verdictLbl = it.verdict || (stepEnd ? (cs.outcome || step.state) : "en cours");
      return `<div class="iter-row"><div class="iter-head"><strong>It. ${esc(it.iteration)}</strong>${it.tier > 0 ? `<span class="act-badge act-st-warn">P${esc(it.tier)}</span>` : ""}<span class="mono">${esc(gateStr)}</span><strong>${esc(verdictLbl)}</strong></div><div class="row-sub">${esc(it.producer_engine || "-")}${it.verifier_engine ? ` → vérif. ${esc(it.verifier_engine)}` : ""} · ${esc(fmtDuration(it.started_at, it.finished_at || stepEnd, nowTs))}</div>${it.reason ? `<div class="row-sub wrap-text">${esc(humaniserTexteVisible(it.reason))}</div>` : ""}</div>`;
    }).join("");
    iterHtml = `<div class="insp-box"><div class="insp-sub">Itérations · ${esc(phaseLabelFr(cs.phase))} (${esc(cs.current_iteration)}/${esc(cs.total_max_iterations || cs.max_iterations)})</div>${rows}</div>`;
  }
  let mapHtml = "";
  if (ms && ms.items && ms.items.length) {
    const done = ms.items.filter((i) => i.state === "completed").length, pct = Math.round((done * 100) / ms.items.length);
    mapHtml = `<div class="insp-box"><div class="insp-sub">Éléments terminés · ${done}/${ms.items.length} (${pct} %)</div><div class="act-bar"><span class="${pctWidthCls(pct)}"></span></div><div class="map-grid">${ms.items.map((it) => `<div class="map-chip st-${handoff(it) ? "waiting_dependencies" : esc(it.state)}" title="${esc(humaniserTexteVisible(handoff(it)))}">#${esc(it.index + 1)} ${esc(humaniserTexteVisible(it.item.slice(0, 16)))}${handoff(it) ? " · " + pendingLabel(it.delivery.awaiting_confirmation) : ""}</div>`).join("")}</div></div>`;
  }
  const bbEntries = Object.entries(graph.blackboard || {});
  const bbHtml = bbEntries.length ? `<details class="insp-details" data-det-key="bb-${esc(graph.graph_id)}"><summary>Tableau noir (${bbEntries.length})</summary>${bbEntries.map(([k, e]) => `<div class="bb-row"><div class="iter-head"><code>${esc(k)}</code><span class="row-sub">${esc(e.updated_by_step || "-")} · ${esc(fmtTime(e.updated_at))}</span></div><pre class="log-pre">${esc(humaniserTexteVisible(JSON.stringify(e.value, null, 2).slice(0, 600)))}</pre></div>`).join("")}</details>` : "";
  const leftCol = errHtml || iterHtml || mapHtml || (step.factual_summary ? `<div class="insp-box"><div class="insp-sub">Résumé factuel</div><div class="wrap-text">${esc(humaniserTexteVisible(step.factual_summary))}</div></div>` : "");
  const extraBelow = (errHtml && (iterHtml || mapHtml)) ? `${iterHtml}${mapHtml}` : "";
  const steerTarget = step.child_agent_id || step.agent_id || step.task_id || "";
  const pending = !replay && deliveryLabel(step);
  const steerHtml = !replay && !pending && step.state === "running" && steerTarget
    ? `<div class="steer-box">
        <input id="actSteerInput" type="text" placeholder="Préciser la consigne en cours" autocomplete="off" />
        <button class="btn primary sm" type="button" id="actSteerSendBtn" data-steer-target="${esc(steerTarget)}">Envoyer</button>
      </div>`
    : "";
  return `<section class="s2a-popover${isErr ? " is-err" : ""}"><div class="s2a-pointer ${pctLeftCls(ptrPct)}"></div>
    <div class="s2a-pop-head"><div class="s2a-pop-title">${pending ? pastilleEtatHtml({ statut: "en_attente", libelleOverride: pending }) : stateBadge(replay?.stepStates[step.step_id] || (replay ? "waiting_dependencies" : step.state))}${logo}<strong class="wrap-text">${stepNumTag(stepNum)} ${esc(step.step_id)}</strong><span class="mono row-sub">${esc(step.engine || "auto")} · ${esc(step.model || "auto")} · ${esc(step.machine_id || "auto")}</span></div></div>
    <div class="s2a-pop-grid${leftCol ? "" : " single"}">${leftCol}${metaCard}</div>${extraBelow}${steerHtml}
    <div class="s2a-pop-details"><details class="insp-details" data-det-key="prompt-${esc(step.step_id)}"><summary>Consigne de l'étape</summary><pre class="log-pre">${esc(humaniserTexteVisible(step.task_prompt_excerpt || "-"))}</pre></details>${step.result_excerpt ? `<details class="insp-details" data-det-key="res-${esc(step.step_id)}"><summary>Résultat de l'étape</summary><pre class="log-pre">${esc(humaniserTexteVisible(step.result_excerpt))}</pre></details>` : ""}${bbHtml}</div>
  </section>`;
}

function renderTaskDetail(task, nowTs, railOpen, embedMode, instSettings) {
  const logo = vendorLogoSvg(task.engine, 18), usage = task.usage || {};
  const phases = (task.phases || []);
  const phaseHtml = phases.map((ph) => {
    const cls = ph.status === "done" ? "p3-code-ok" : (ph.status === "active" ? "p3-code-run" : (ph.status === "failed" ? "p3-fail-red" : "p3-skip"));
    const tone = ph.status === "done" ? "act-st-ok" : (ph.status === "active" ? "act-st-run" : (ph.status === "failed" ? "act-st-err" : "act-st-muted"));
    const badge = ph.status === "done" ? "✓ Atteinte" : (ph.status === "active" ? "● En cours" : (ph.status === "failed" ? "✕ Échec" : "En attente"));
    return `<div class="p3-seg ${cls} u-flex-1" tabindex="0" data-tip-title="Phase · ${esc(ph.label)}" data-tip-badge="${esc(badge)}" data-tip-tone="${tone}" data-tip-meta="${esc(ph.ts ? fmtTime(ph.ts) : "-")} · ${esc(task.engine || "auto")} @ ${esc(task.machine_id || "local")}" data-tip-desc="Tâche unitaire (1 seul agent, sans sous-étapes ni boucle de convergence)."></div>`;
  }).join("");
  const phaseSteps = phases.map((ph) => `<div class="phase-step ph-${esc(ph.status)}"><strong>${esc(ph.label)}</strong><span class="mono">${ph.ts ? esc(fmtTime(ph.ts)) : "-"}</span></div>`).join(`<span class="phase-arrow">→</span>`);
  const tokStr = usage.total_tokens ? `${esc(fmtTokens(usage.total_tokens))}${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}` : "-";
  const durTxt = fmtDuration(task.started_at || task.created_at, task.completed_at, nowTs);
  const fullUrl = task.graph_link && task.graph_link.graph_id
    ? `http://127.0.0.1:4747/?view=activity&graph=${encodeURIComponent(task.graph_link.graph_id)}`
    : `http://127.0.0.1:4747/?view=activity&task=${encodeURIComponent(task.task_id)}`;
  const drawerBtns = embedMode === "drawer"
    ? `<button class="btn subtle" type="button" id="actRefreshInlineBtn" aria-label="Actualiser" title="Actualiser">↻</button><a class="btn subtle" href="${esc(fullUrl)}" target="_blank" rel="noopener noreferrer" title="Ouvrir dans la console Bridget plein écran">↗ Console</a>`
    : "";
  const shortTaskId = shortHumanId(task.task_id);
  const taskErrHtml = task.error
    ? `<div class="u-mt-10">${bandeauBlocageHtml({ titre: "Erreur d'exécution", motif: humaniserTexteVisible(task.error), bloquant: true })}</div>`
    : "";
  return `<div class="b3-unified">
    <div class="b3-uhead"><div class="b3-uhead-left"><button class="btn subtle" type="button" id="actToggleRailBtn">${railOpen ? "⇤ Masquer liste" : "⇥ Liste"}</button>${stateBadge(task.state === "mission_pending" && task.awaiting_confirmation ? "confirming" : task.state)}<div><div class="act-detail-title">${logo} <span>${esc(humaniserTexteVisible(task.title))}</span> ${task.project ? renderEntityBadge("project", task.project, instSettings) : ""}</div><div class="row-sub mono" title="${esc(task.task_id)}">${esc(shortTaskId)}${task.machine_id ? ` · ${esc(task.machine_id)}` : ""}</div></div></div><div class="act-detail-actions">${roadmapRefBadge(task.roadmap_ref, true)}<span class="mono row-sub">${esc(durTxt)}</span>${drawerBtns}${task.is_active && !task.graph_link ? `<button class="btn danger" type="button" id="actCancelTaskBtn">Annuler la tâche</button>` : ""}</div></div>
    <div class="task-body">
      <div class="task-info-note"><span><strong>Tâche unitaire</strong> (1 seul agent, sans graphe multi-étapes ni sous-étapes).</span><button class="btn subtle" type="button" id="actQuickMultiBtn">Filtrer sur les graphes multi-nœuds →</button></div>
      <div class="phase-strip">${phaseSteps}</div>
      ${phases.length ? `<div class="p3-bar u-mt-8">${phaseHtml}</div>` : ""}
      <div class="s2a-meta-card u-mt-12">
        <div class="insp-kv"><span class="row-sub">Moteur / modèle</span><span>${esc(task.engine || "-")} · <code>${esc(task.model || "-")}</code></span></div>
        <div class="insp-kv"><span class="row-sub">Machine / posture / ronde</span><span>${esc(task.machine_id || "local")} · ${esc(task.posture || "-")} · Ronde ${esc(task.rounds || 1)}${task.holds_slot && !task.is_active ? " (gardée)" : ""}</span></div>
        <div class="insp-kv"><span class="row-sub">Durée / Tokens / Coût</span><strong class="mono">${esc(durTxt)} · ${tokStr}</strong></div>
      </div>
      ${task.graph_link ? `<div class="insp-box insp-box-row"><span>Sous-tâche rattachée au graphe <code>${esc(shortHumanId(task.graph_link.graph_id))}</code> (étape <code>${esc(task.graph_link.step_id)}</code>).</span><button class="btn subtle" type="button" data-open-parent-graph="${esc(task.graph_link.graph_id)}">Ouvrir le graphe parent →</button></div>` : ""}
      ${task.is_active && task.state === "working" && (task.child_agent_id || task.agent_id) ? `<div class="steer-box"><input id="actSteerInput" type="text" placeholder="Préciser la consigne en cours" autocomplete="off" /><button class="btn primary sm" type="button" id="actSteerSendBtn" data-steer-target="${esc(task.child_agent_id || task.agent_id)}">Envoyer</button></div>` : ""}
      ${taskErrHtml}
      <div class="s2a-pop-details u-mt-10">
        <details class="insp-details" data-det-key="tprompt-${esc(task.task_id)}"><summary>Consigne de la tâche</summary><pre class="log-pre">${esc(humaniserTexteVisible(task.prompt_excerpt || "-"))}</pre></details>
        ${task.result_excerpt ? `<details class="insp-details" data-det-key="tres-${esc(task.task_id)}"><summary>Résultat</summary><pre class="log-pre">${esc(humaniserTexteVisible(task.result_excerpt))}</pre></details>` : ""}
      </div>
    </div>
  </div>`;
}

function applySyncFocus(root, steps, focusId, selectedStepId) {
  const active = focusId || selectedStepId;
  const rel = new Set([active]);
  const sObj = steps.find((s) => s.step_id === active);
  if (sObj) (sObj.depends_on || []).forEach((d) => rel.add(d));
  for (const s of steps) { if ((s.depends_on || []).includes(active)) rel.add(s.step_id); }
  for (const el of root.querySelectorAll("[data-flow-node]")) {
    const sid = el.getAttribute("data-flow-node");
    el.classList.toggle("is-hover", Boolean(focusId && sid === focusId));
    el.classList.toggle("is-dim", Boolean(focusId && !rel.has(sid)));
  }
  for (const el of root.querySelectorAll("[data-edge-from]")) {
    const f = el.getAttribute("data-edge-from"), t = el.getAttribute("data-edge-to");
    const isRel = Boolean(active && (f === active || t === active));
    el.classList.toggle("is-rel", isRel);
    el.classList.toggle("is-dim", Boolean(focusId && !isRel));
  }
}

function sortItems(rawItems, sortMode, nowTs) {
  const list = [...rawItems];
  const ts = (x) => Number(x.updated_at || x.created_at || 0);
  const dur = (x) => (x.duration_secs != null ? Number(x.duration_secs) : (x.created_at ? (x.finished_at || nowTs) - x.created_at : 0));
  const cost = (x) => (x.estimated_cost_usd != null ? Number(x.estimated_cost_usd) : (Number(x.tokens_total || 0) / 1e8));
  if (sortMode === "oldest") list.sort((a, b) => ts(a) - ts(b));
  else if (sortMode === "active") list.sort((a, b) => Number(Boolean(b.is_active)) - Number(Boolean(a.is_active)) || ts(b) - ts(a));
  else if (sortMode === "duration") list.sort((a, b) => dur(b) - dur(a) || ts(b) - ts(a));
  else if (sortMode === "cost") list.sort((a, b) => cost(b) - cost(a) || ts(b) - ts(a));
  else list.sort((a, b) => ts(b) - ts(a));
  return list;
}

export function renderActivityView(ctx) {
  hideFloatTip();
  const root = document.getElementById("accountsRoot");
  const data = ctx.data, summary = (data && data.summary) || { active_graphs: 0, active_tasks: 0, total_active: 0 };
  const nowTs = (data && data.now) || Math.floor(Date.now() / 1000);
  const sortMode = ctx.sort || "recent";
  const allItems = sortItems((data && data.items) || [], sortMode, nowTs);
  const kairnFilter = ctx.kairnFilter || "all";
  const kairnRefKeys = [];
  const kairnRefSeen = new Set();
  let kairnItemsCount = 0;
  for (const it of allItems) {
    const r = it.roadmap_ref;
    if (r && r.item_id) {
      kairnItemsCount += 1;
      const k = `${r.project_id || ""}/${r.item_id}`;
      if (!kairnRefSeen.has(k)) {
        kairnRefSeen.add(k);
        kairnRefKeys.push([k, `${r.project_id ? `${r.project_id} · ` : ""}${r.item_id}`]);
      }
    }
  }
  const items = allItems.filter((it) => {
    if (kairnFilter === "all") return true;
    const r = it.roadmap_ref;
    if (kairnFilter === "any") return Boolean(r && r.item_id);
    return Boolean(r && `${r.project_id || ""}/${r.item_id}` === kairnFilter);
  });
  const railOpen = ctx.railOpen !== false;

  document.getElementById("viewTitle").textContent = "Activité & Graphes";
  document.getElementById("viewSummary").textContent = data
    ? `${summary.active_graphs} ${summary.active_graphs > 1 ? "graphes actifs" : "graphe actif"} · ${summary.active_tasks} ${summary.active_tasks > 1 ? "tâches actives" : "tâche active"} · ⏱ ${fmtSecs(summary.page_total_duration_secs || 0)} · ${fmtTokens(summary.page_total_tokens || 0)} tok${summary.page_total_cost_usd != null ? ` (${fmtCost(summary.page_total_cost_usd)})` : ""}`
    : (ctx.error ? `Erreur : ${ctx.error}` : "Chargement de l'activité Bridget…");

  const engines = ["all", "claude", "codex", "gemini", "antigravity", "cursor"];
  const sorts = [["recent", "Plus récents ↓"], ["oldest", "Plus anciens ↑"], ["active", "En cours d'abord"], ["duration", "Plus longs ↓"], ["cost", "Plus coûteux ↓"]];
  const chips = [];
  if (ctx.multi) chips.push(["multi", "Multi-nœuds"]);
  if (ctx.kindFilter === "graph") chips.push(["kind", "Graphes"]);
  if (ctx.kindFilter === "task") chips.push(["kind", "Unitaires"]);
  if (ctx.stateFilter === "active") chips.push(["state", "En cours"]);
  if (ctx.stateFilter === "failed") chips.push(["state", "Échecs"]);
  if (ctx.engineFilter && ctx.engineFilter !== "all") chips.push(["engine", ctx.engineFilter]);
  if (kairnFilter !== "all") chips.push(["kairn", kairnFilter === "any" ? "Avec lot Kairn" : `Kairn : ${kairnFilter.split("/").pop()}`]);
  if (ctx.query && ctx.query.trim()) chips.push(["query", `« ${ctx.query.trim().slice(0, 14)} »`]);
  const chipsHtml = chips.length
    ? `<div class="act-chips">${chips.map(([k, lbl]) => `<button class="filter-chip" type="button" data-rm-chip="${k}"><span>${esc(lbl)}</span><span class="chip-x">×</span></button>`).join("")}<button class="btn subtle chip-clear" type="button" id="actClearFilters">Effacer</button></div>`
    : "";
  const kairnSelectHtml = (kairnRefKeys.length > 0 || kairnFilter !== "all")
    ? `<div class="act-kairn-filter"><select id="actKairnSelect" class="act-select" aria-label="Filtrer par lot Kairn"><option value="all"${kairnFilter === "all" ? " selected" : ""}>Lot Kairn : tous</option><option value="any"${kairnFilter === "any" ? " selected" : ""}>Avec lot Kairn (${kairnItemsCount})</option>${kairnRefKeys.map(([k, lbl]) => `<option value="${esc(k)}"${kairnFilter === k ? " selected" : ""}>${esc(lbl)}</option>`).join("")}</select></div>`
    : "";

  const railHtml = railOpen ? `<aside class="b3-rail">
    <div class="act-rail-head"><strong>Workflows (${items.length}${summary.total_matched > items.length ? `/${summary.total_matched}` : ""})</strong><kbd class="kbd">⌘K</kbd></div>
    <div class="act-search-wrap"><input id="actSearchInput" class="act-search" type="search" value="${esc(ctx.query || "")}" placeholder="ID, titre, projet, étape…" autocomplete="off" /></div>
    <div class="act-pills">
      <button class="btn subtle${ctx.multi ? " active-pill" : ""}" type="button" id="fMulti">Multi-nœuds</button>
      <button class="btn subtle${ctx.stateFilter === "active" ? " active-pill" : ""}" type="button" data-f-state="active">En cours</button>
      <button class="btn subtle${ctx.stateFilter === "failed" ? " active-pill" : ""}" type="button" data-f-state="failed">Échecs</button>
      <button class="btn subtle${ctx.kindFilter === "graph" ? " active-pill" : ""}" type="button" data-f-kind="graph">Graphes</button>
      <button class="btn subtle${ctx.kindFilter === "task" ? " active-pill" : ""}" type="button" data-f-kind="task">Unitaires</button>
    </div>
    ${chipsHtml}
    <div class="act-rail-meta">
      <select id="actSortSelect" class="act-select" aria-label="Trier la liste">${sorts.map(([v, l]) => `<option value="${v}"${sortMode === v ? " selected" : ""}>${l}</option>`).join("")}</select>
      <select id="actEngineSelect" class="act-select" aria-label="Filtrer par moteur">${engines.map((e) => `<option value="${e}"${ctx.engineFilter === e ? " selected" : ""}>${e === "all" ? "Moteur : tous" : e}</option>`).join("")}</select>
    </div>
    ${kairnSelectHtml}
    <div class="act-list">${items.map((it) => {
      const sel = ctx.selected && ctx.selected.kind === it.kind && ctx.selected.id === it.id;
      const durTxt = it.duration_secs != null ? fmtSecs(it.duration_secs) : fmtDuration(it.created_at, it.finished_at, nowTs);
      const tokTxt = it.tokens_total > 0 ? `${fmtTokens(it.tokens_total)}${it.estimated_cost_usd != null ? ` · ${fmtCost(it.estimated_cost_usd)}` : ""}` : "";
      const whenTxt = fmtShortDate(it.updated_at || it.created_at, nowTs);
      const progHtml = it.progress && it.progress.mode === "ratio"
        ? `${segProgressBar(it.progress)}<div class="act-metrics-line mono"><span>${esc(durTxt)}${tokTxt ? ` · ${esc(tokTxt)}` : ""}</span><span>${esc(whenTxt)}</span></div>`
        : `<div class="act-metrics-line mono"><span>${esc((it.progress && it.progress.phase_label) || it.state)} · ${esc(durTxt)}${tokTxt ? ` · ${esc(tokTxt)}` : ""}</span><span>${esc(whenTxt)}</span></div>`;
      const pBadge = it.project ? renderEntityBadge("project", it.project, ctx.instanceSettings) : "";
      const stepCount = (it.progress && it.progress.total) || 1;
      const metaTag = it.kind === "graph" ? `${stepCount} ${stepCount > 1 ? "étapes" : "étape"}` : "Unitaire";
      const kairnPill = it.roadmap_ref ? `<div class="act-kairn-row">${roadmapRefBadge(it.roadmap_ref, false)}</div>` : "";
      return `<button class="act-item${sel ? " selected" : ""}" type="button" data-act-kind="${esc(it.kind)}" data-act-id="${esc(it.id)}">
        <div class="act-item-top"><span class="row-sub mono act-meta-trunc">${esc(metaTag)}</span>${pBadge}${stateBadge(it.state === "mission_pending" && it.progress?.awaiting_confirmation ? "confirming" : it.state)}</div>
        <div class="act-item-title">${esc(humaniserTexteVisible(it.title))}</div>
        ${kairnPill}
        ${progHtml}
      </button>`;
    }).join("") || `<div class="empty-card">Aucune mission pour ces filtres.</div>`}</div>
  </aside>` : "";

  const errBanner = ctx.error && data ? bandeauBlocageHtml({ titre: "Lecture de l'activité interrompue", motif: humaniserTexteVisible(ctx.error), bloquant: false }) : "";
  if (ctx.error && !data) {
    root.innerHTML = `<div class="b3-grid${railOpen ? "" : " no-rail"}">${railHtml}<div class="empty-card">${bandeauBlocageHtml({ titre: "Activité indisponible", motif: humaniserTexteVisible(ctx.error), bloquant: true })}</div></div>`;
    bindCommon(ctx, root, [], null);
    return;
  }

  let centerHtml = `<div class="empty-card">${!railOpen ? `<button class="btn subtle" type="button" id="actToggleRailBtn">⇥ Liste & recherche</button> ` : ""}${ctx.selected && !ctx.error ? `Chargement de <code>${esc(shortHumanId(ctx.selected.id))}</code>…` : "Sélectionnez un graphe ou une tâche."}</div>`;
  let graphSteps = [], activeStepId = null;
  const det = ctx.detail;
  if (det && det.kind === "graph" && det.graph) {
    const g = det.graph;
    graphSteps = orderedSteps(g);
    const replaySnap = reconstructReplayState(g, ctx.replay);
    const stepIdx = Math.max(0, graphSteps.findIndex((s) => s.step_id === ctx.selectedStepId));
    const step = graphSteps[stepIdx] || graphSteps[0];
    activeStepId = step ? step.step_id : null;
    const activeStepsCount = graphSteps.filter((s) => ["running", "launching", "waiting_dependencies"].includes(s.state)).length;
    const usage = g.usage || {};
    const compact = ctx.embedMode === "drawer" || window.innerWidth < 760;
    const { html: graphHtml, ptrPct } = renderS2AGraph(g, graphSteps, activeStepId, replaySnap, nowTs, compact);
    const detailCard = renderAnchoredDetail(g, step, stepIdx + 1, nowTs, ptrPct, replaySnap);
    const fullUrl = g.console_url || `http://127.0.0.1:4747/?view=activity&graph=${encodeURIComponent(g.graph_id)}`;
    const drawerBtns = ctx.embedMode === "drawer"
      ? `<button class="btn subtle" type="button" id="actRefreshInlineBtn" aria-label="Actualiser" title="Actualiser">↻</button><a class="btn subtle" href="${esc(fullUrl)}" target="_blank" rel="noopener noreferrer" title="Ouvrir dans la console Bridget plein écran">↗ Console</a>`
      : "";

    centerHtml = `<section class="b3-unified">
      <div class="b3-uhead"><div class="b3-uhead-left"><button class="btn subtle" type="button" id="actToggleRailBtn">${railOpen ? "⇤ Masquer liste" : (ctx.embedMode === "drawer" ? "⇥ Liste" : "⇥ Liste & recherche")}</button>${!replaySnap && g.pending_deliveries > 0 && g.state === "running" ? pastilleEtatHtml({ statut: "attention", libelleOverride: pendingLabel(g.pending_confirmations === g.pending_deliveries) }) : stateBadge(g.state)}<div><strong class="act-detail-title">${esc(humaniserTexteVisible(g.title || g.graph_id))}</strong> ${g.project ? renderEntityBadge("project", g.project, ctx.instanceSettings) : ""}<div class="row-sub mono" title="${esc(g.graph_id)}">${esc(shortHumanId(g.graph_id))}</div></div></div><div class="act-detail-actions">${roadmapRefBadge(g.roadmap_ref, true)}<span class="mono row-sub">${esc(fmtDuration(g.created_at, g.finished_at, nowTs))}${usage.estimated_cost_usd != null ? ` · ${esc(fmtCost(usage.estimated_cost_usd))}` : ""}</span>${drawerBtns}${g.is_active ? `<button class="btn danger" type="button" id="actCancelGraphBtn" data-active-steps="${activeStepsCount}">Annuler le graphe</button>` : ""}</div></div>
      <div class="s2a-canvas">${renderReplayBar(g, ctx.replay, replaySnap)}${graphHtml}${detailCard}</div>
    </section>`;
  } else if (det && det.kind === "task" && det.task) {
    centerHtml = renderTaskDetail(det.task, nowTs, railOpen, ctx.embedMode, ctx.instanceSettings);
  }

  const prevSearchFocused = document.activeElement && document.activeElement.id === "actSearchInput";
  const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
  const openDetails = new Set([...root.querySelectorAll("details[open][data-det-key]")].map((d) => d.getAttribute("data-det-key")));
  const prevListScroll = root.querySelector(".act-list") ? root.querySelector(".act-list").scrollTop : 0;

  root.innerHTML = `${errBanner}<div class="b3-grid${railOpen ? "" : " no-rail"}">${railHtml}${centerHtml}</div>`;

  for (const key of openDetails) {
    const el = root.querySelector(`details[data-det-key="${CSS.escape(key)}"]`);
    if (el) el.open = true;
  }
  const newList = root.querySelector(".act-list");
  if (newList && prevListScroll) newList.scrollTop = prevListScroll;
  if (prevSearchFocused) {
    const sEl = document.getElementById("actSearchInput");
    if (sEl) { sEl.focus(); if (prevSelStart != null) sEl.setSelectionRange(prevSelStart, prevSelStart); }
  }
  if (graphSteps.length && activeStepId) applySyncFocus(root, graphSteps, null, activeStepId);
  fitStageToViewport(root);
  if (!window.__bridgetDagResize) {
    window.__bridgetDagResize = () => fitStageToViewport(document.getElementById("accountsRoot"));
    window.addEventListener("resize", window.__bridgetDagResize);
  }
  bindCommon(ctx, root, graphSteps, activeStepId);
}

function getFloatTip() {
  let el = document.getElementById("s2aFloatTip");
  if (!el) { el = document.createElement("div"); el.id = "s2aFloatTip"; el.className = "s2a-float-tip hidden"; document.body.appendChild(el); }
  return el;
}
function hideFloatTip() { const el = document.getElementById("s2aFloatTip"); if (el) el.classList.add("hidden"); }
function showFloatTip(segEl) {
  const tip = getFloatTip();
  tip.innerHTML = `<div class="seg-ov-head"><span class="seg-ov-title">${esc(segEl.getAttribute("data-tip-title"))}</span><span class="act-badge ${esc(segEl.getAttribute("data-tip-tone"))}">${esc(segEl.getAttribute("data-tip-badge"))}</span></div><div class="seg-ov-meta">${esc(segEl.getAttribute("data-tip-meta"))}</div><div class="seg-ov-desc">${esc(segEl.getAttribute("data-tip-desc"))}</div>`;
  tip.classList.remove("hidden");
}

function bindCommon(ctx, root, graphSteps, activeStepId) {
  const sEl = document.getElementById("actSearchInput"); if (sEl) sEl.oninput = (e) => ctx.onQuery(e.target.value);
  const tRail = document.getElementById("actToggleRailBtn"); if (tRail) tRail.onclick = () => ctx.onToggleRail();
  const rInline = document.getElementById("actRefreshInlineBtn"); if (rInline && ctx.onRefresh) rInline.onclick = () => ctx.onRefresh();
  for (const b of root.querySelectorAll("[data-open-parent-graph]")) b.onclick = () => ctx.onSelectItem("graph", b.getAttribute("data-open-parent-graph"));
  const fMulti = document.getElementById("fMulti"); if (fMulti) fMulti.onclick = () => ctx.onToggleMulti();
  const qMulti = document.getElementById("actQuickMultiBtn"); if (qMulti) qMulti.onclick = () => { if (!ctx.multi) ctx.onToggleMulti(); };
  for (const b of root.querySelectorAll("[data-f-state]")) b.onclick = () => ctx.onStateFilter(b.getAttribute("data-f-state"));
  for (const b of root.querySelectorAll("[data-f-kind]")) b.onclick = () => ctx.onKindFilter(b.getAttribute("data-f-kind"));
  for (const b of root.querySelectorAll("[data-rm-chip]")) {
    const k = b.getAttribute("data-rm-chip");
    b.onclick = () => {
      if (k === "multi") ctx.onToggleMulti();
      else if (k === "kind") ctx.onKindFilter("all");
      else if (k === "state") ctx.onStateFilter("all");
      else if (k === "engine") ctx.onEngineFilter("all");
      else if (k === "kairn") ctx.onKairnFilter && ctx.onKairnFilter("all");
      else if (k === "query") ctx.onQuery("");
    };
  }
  const clr = document.getElementById("actClearFilters"); if (clr) clr.onclick = () => ctx.onClearFilters();
  const eng = document.getElementById("actEngineSelect"); if (eng) eng.onchange = () => ctx.onEngineFilter(eng.value);
  const krn = document.getElementById("actKairnSelect"); if (krn && ctx.onKairnFilter) krn.onchange = () => ctx.onKairnFilter(krn.value);
  const srt = document.getElementById("actSortSelect"); if (srt) srt.onchange = () => ctx.onSort(srt.value);
  for (const b of root.querySelectorAll("[data-act-id]")) b.onclick = () => ctx.onSelectItem(b.getAttribute("data-act-kind"), b.getAttribute("data-act-id"));
  for (const el of root.querySelectorAll("[data-sync-step]")) {
    const sid = el.getAttribute("data-sync-step");
    el.onclick = () => ctx.onSelectStep(sid);
    el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ctx.onSelectStep(sid); } };
    el.onmouseenter = () => applySyncFocus(root, graphSteps, sid, activeStepId);
    el.onmouseleave = () => applySyncFocus(root, graphSteps, null, activeStepId);
  }
  for (const seg of root.querySelectorAll("[data-tip-title]")) {
    seg.onmouseenter = () => showFloatTip(seg);
    seg.onmouseleave = hideFloatTip;
    seg.onfocus = () => showFloatTip(seg);
    seg.onblur = hideFloatTip;
  }
  const sc = root.querySelector(".s2a-stage-scroll");
  if (sc) sc.onscroll = () => { hideFloatTip(); fitStageToViewport(root); };
  const zBtn = document.getElementById("actZoomBtn");
  if (zBtn) zBtn.onclick = () => { dagZoomMode = dagZoomMode === "fit" ? "full" : "fit"; try { localStorage.setItem("bridget_dag_zoom_mode", dagZoomMode); } catch {} fitStageToViewport(root); };
  const liveBtn = document.getElementById("actLiveBtn"); if (liveBtn) liveBtn.onclick = () => ctx.onToggleReplay(false);
  const repBtn = document.getElementById("actReplayBtn"); if (repBtn) repBtn.onclick = () => ctx.onToggleReplay(true);
  const prevBtn = document.getElementById("actPrevBtn"); if (prevBtn) prevBtn.onclick = () => ctx.onReplaySeek((ctx.replay.index || 0) - 1);
  const nextBtn = document.getElementById("actNextBtn"); if (nextBtn) nextBtn.onclick = () => ctx.onReplaySeek((ctx.replay.index || 0) + 1);
  const playBtn = document.getElementById("actPlayBtn"); if (playBtn) playBtn.onclick = () => ctx.onReplayTogglePlay();
  const slider = document.getElementById("actReplaySlider"); if (slider) slider.oninput = () => ctx.onReplaySeek(Number(slider.value));
  const cg = document.getElementById("actCancelGraphBtn");
  if (cg && ctx.detail && ctx.detail.graph) cg.onclick = () => ctx.onCancel("graph", ctx.detail.graph.graph_id, ctx.detail.graph.title || ctx.detail.graph.graph_id, Number(cg.getAttribute("data-active-steps") || 0));
  const ct = document.getElementById("actCancelTaskBtn");
  if (ct && ctx.detail && ctx.detail.task) ct.onclick = () => ctx.onCancel("task", ctx.detail.task.task_id, ctx.detail.task.title || ctx.detail.task.task_id, 1);
  const steerBtn = document.getElementById("actSteerSendBtn");
  const steerInput = document.getElementById("actSteerInput");
  if (steerBtn && steerInput && ctx.onSteerAgent) {
    const sendSteer = () => {
      const msg = (steerInput.value || "").trim();
      const target = steerBtn.getAttribute("data-steer-target");
      if (!msg || !target) return;
      steerInput.value = "";
      ctx.onSteerAgent(target, msg);
    };
    steerBtn.onclick = sendSteer;
    steerInput.onkeydown = (ev) => { if (ev.key === "Enter") sendSteer(); };
  }
}
