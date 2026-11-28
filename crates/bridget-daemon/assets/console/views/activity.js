import { vendorLogoSvg } from "/assets/logos.js";

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtSecs(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  return m < 60 ? `${m}m ${r}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}
function fmtDuration(startTs, endTs, nowTs) {
  if (!startTs) return "—";
  return fmtSecs((endTs || nowTs || Math.floor(Date.now() / 1000)) - startTs);
}
function fmtTime(ts) {
  if (!ts) return "—";
  try { return new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  catch { return String(ts); }
}
function fmtTokens(n) {
  const v = Number(n) || 0;
  if (!v) return "—";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)} M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)} k`;
  return String(v);
}
function fmtCost(usd) {
  if (usd == null || Number.isNaN(Number(usd))) return "";
  const v = Number(usd);
  return v < 0.01 ? `~$${v.toFixed(4)}` : `~$${v.toFixed(2)}`;
}

function stateBadge(state) {
  const map = {
    running: ["En cours", "act-st-run"], launching: ["Lancement", "act-st-run"],
    working: ["En cours", "act-st-run"], starting: ["Démarrage", "act-st-run"],
    mission_pending: ["Envoi mission", "act-st-run"], queued: ["Admise", "act-st-wait"],
    admitted: ["Admise", "act-st-wait"], waiting_dependencies: ["En attente", "act-st-wait"],
    waiting_for_children: ["Attente enfants", "act-st-run"], cancelling: ["Annulation…", "act-st-warn"],
    completed: ["Terminé", "act-st-ok"], result_available: ["Terminée", "act-st-ok"],
    partial_failure: ["Partiel", "act-st-warn"], failed: ["Échec", "act-st-err"],
    cancelled: ["Annulé", "act-st-muted"],
    skipped_condition_not_met: ["Branche écartée", "act-st-skip"],
    skipped_dependency_failed: ["Sautée (dép.)", "act-st-skip"],
  };
  const [label, cls] = map[state] || [state || "Inconnu", "act-st-muted"];
  return `<span class="act-badge ${cls}">${esc(label)}</span>`;
}

function segProgressBar(p) {
  const tot = Math.max(1, Number(p && p.total) || 1);
  const segs = [
    ["seg-ok", Number(p.completed) || 0],
    ["seg-run", Number(p.running) || 0],
    ["seg-err", Number(p.failed) || 0],
    ["seg-skip", (Number(p.skipped) || 0) + (Number(p.cancelled) || 0)],
  ].filter(([, n]) => n > 0).map(([cls, n]) => `<span class="${cls}" style="width:${(n * 100) / tot}%"></span>`).join("");
  return `<div class="seg-bar">${segs}</div>`;
}

function whenLabel(when, outcomes) {
  if (when === "any_failed") return "Plan B · si échec";
  if (when === "always") return "toujours";
  if (when === "on_outcome") return `sur ${(outcomes || []).join("|") || "issue"}`;
  return "";
}
function phaseLabelFr(phase) {
  const m = { waiting: "Attente", producing: "Production", pending_gate: "Prêt gate", running_gate: "Gate", pending_verify: "Prêt vérif.", launching_verify: "Lancement vérif.", verifying: "Vérification", pending_produce: "Révision", launching_produce: "Lancement révision", escalating_candidates: "Escalade Best-of-N", done: "Clôturée" };
  return m[phase] || phase || "—";
}
function outcomeLabelFr(o) {
  const m = { approved: "Approuvée (approve)", escalated: "Escaladée", stagnated: "Stagnation détectée", max_iterations_reached: "Plafond atteint", gate_unavailable: "Gate indisponible", verdict_unparseable: "Verdict illisible", budget_exhausted: "Budget épuisé", failed: "Échec d'exécution", cancelled: "Annulée" };
  return m[o] || o || "En cours";
}

function reconstructReplayState(graph, replay) {
  if (!replay || !replay.enabled) return null;
  const tl = graph.timeline || [];
  const idx = Math.max(0, Math.min(tl.length - 1, replay.index || 0));
  const stepStates = {}, stepIters = {}, stepMapDone = {}, stepLastGate = {};
  for (const s of (graph.steps || [])) {
    stepStates[s.step_id] = "waiting_dependencies";
    stepIters[s.step_id] = 0; stepMapDone[s.step_id] = 0; stepLastGate[s.step_id] = "";
  }
  for (let i = 0; i <= idx && i < tl.length; i += 1) {
    const ev = tl[i];
    if (!ev.step_id) continue;
    if (["step_started", "iteration_started", "map_item_started", "escalation_candidate"].includes(ev.kind)) stepStates[ev.step_id] = "running";
    else if (ev.kind === "step_finished" && ev.state) stepStates[ev.step_id] = ev.state;
    else if (ev.kind === "map_item_finished" && String(ev.label || "").includes("(completed)")) stepMapDone[ev.step_id] = (stepMapDone[ev.step_id] || 0) + 1;
    else if (ev.kind === "iteration_finished") {
      if (String(ev.label || "").includes("gate OK")) stepLastGate[ev.step_id] = " · gate ✓";
      else if (String(ev.label || "").includes("gate échec") || String(ev.label || "").includes("gate timeout")) stepLastGate[ev.step_id] = " · gate ✕";
    }
    if (ev.iteration) stepIters[ev.step_id] = Math.max(stepIters[ev.step_id] || 0, Number(ev.iteration));
  }
  return { stepStates, stepIters, stepMapDone, stepLastGate, currentEvent: tl[idx] || null, index: idx, total: tl.length };
}

function orderedSteps(graph) {
  const steps = graph.steps || [];
  const byId = new Map(steps.map((s) => [s.step_id, s]));
  const ids = (graph.topological_order && graph.topological_order.length ? graph.topological_order : steps.map((s) => s.step_id)).filter((id) => byId.has(id));
  for (const s of steps) { if (!ids.includes(s.step_id)) ids.push(s.step_id); }
  return ids.map((id) => byId.get(id));
}

function renderFlowchartSvg(graph, steps, selectedStepId, replaySnap, nowTs) {
  if (!steps.length) return `<div class="empty-card">Ce graphe ne contient aucune étape.</div>`;
  const idxMap = new Map(steps.map((s, i) => [s.step_id, i + 1]));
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
  const nodeW = 236, nodeH = 92, gapX = 82, gapY = 22, padX = 22, padY = 20;
  const maxCol = Math.max(1, ...[...cols.values()].map((c) => c.length));
  const maxR = Math.max(0, ...cols.keys());
  const W = Math.max(540, padX * 2 + (maxR + 1) * nodeW + maxR * gapX);
  const H = Math.max(150, padY * 2 + maxCol * nodeH + (maxCol - 1) * gapY);
  const pos = new Map();
  for (const [r, arr] of cols.entries()) {
    const colH = arr.length * nodeH + (arr.length - 1) * gapY;
    const y0 = Math.max(padY, Math.round((H - colH) / 2));
    arr.forEach((s, i) => pos.set(s.step_id, { x: padX + r * (nodeW + gapX), y: y0 + i * (nodeH + gapY) }));
  }

  const effState = (s) => (replaySnap ? (replaySnap.stepStates[s.step_id] || "waiting_dependencies") : s.state);
  const edges = [];
  for (const s of steps) {
    const dst = pos.get(s.step_id);
    const st = effState(s);
    const isSkip = st === "skipped_condition_not_met" || st === "skipped_dependency_failed";
    const edgeCls = isSkip ? "dag-edge skipped" : (st === "running" || st === "launching" ? "dag-edge active" : (st === "completed" ? "dag-edge taken" : (st === "failed" ? "dag-edge err" : "dag-edge")));
    const wLbl = whenLabel(s.when, s.when_outcomes);
    for (const dId of (s.depends_on || [])) {
      const src = pos.get(dId);
      if (!src) continue;
      const x1 = src.x + nodeW, y1 = src.y + nodeH / 2, x2 = dst.x, y2 = dst.y + nodeH / 2;
      const dx = Math.max(34, (x2 - x1) * 0.52);
      edges.push(`<path class="${edgeCls}" data-edge-from="${esc(dId)}" data-edge-to="${esc(s.step_id)}" d="M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}" />`);
      edges.push(`<circle class="dag-ep st-${esc(st)}" data-edge-from="${esc(dId)}" data-edge-to="${esc(s.step_id)}" cx="${x2}" cy="${y2}" r="3.5" />`);
      if (wLbl) {
        const mx = Math.round((x1 + x2) / 2), my = Math.round((y1 + y2) / 2) - 8;
        edges.push(`<text class="dag-edge-lbl${isSkip ? " skipped" : ""}" x="${mx}" y="${my}" text-anchor="middle">${esc(wLbl)}</text>`);
      }
    }
  }

  const nodes = steps.map((s) => {
    const p = pos.get(s.step_id);
    const st = effState(s);
    const num = idxMap.get(s.step_id);
    const cs = s.convergence, ms = s.map, usage = s.usage || {};
    const meta = `${s.engine || "auto"} · ${s.machine_id || "auto"}${s.model_tier ? ` · ${s.model_tier}` : ""}`;
    let line3 = "";
    if (cs) {
      const curIt = replaySnap ? (replaySnap.stepIters[s.step_id] || 0) : (cs.current_iteration || 0);
      const maxIt = cs.total_max_iterations || cs.max_iterations || 1;
      const lastIt = (cs.iterations || []).slice(-1)[0];
      const gateTxt = replaySnap ? (replaySnap.stepLastGate[s.step_id] || "") : (lastIt && lastIt.gate_passed === true ? " · gate ✓" : (lastIt && lastIt.gate_passed === false ? " · gate ✕" : ""));
      line3 = `↻ ${curIt}/${maxIt}${gateTxt}${!replaySnap && s.started_at ? ` · ⏱ ${fmtDuration(s.started_at, s.finished_at, nowTs)}` : ""}`;
    } else if (ms && ms.items && ms.items.length) {
      const done = replaySnap ? (replaySnap.stepMapDone[s.step_id] || 0) : ms.items.filter((i) => i.state === "completed").length;
      line3 = `Map ${done}/${ms.items.length}`;
    } else {
      const dur = s.started_at ? `⏱ ${fmtDuration(s.started_at, s.finished_at, nowTs)}` : "—";
      const tok = usage.total_tokens ? ` · ${fmtTokens(usage.total_tokens)}${usage.estimated_cost_usd != null ? ` · ${fmtCost(usage.estimated_cost_usd)}` : ""}` : "";
      line3 = `${dur}${tok}`;
    }
    const sel = s.step_id === selectedStepId;
    return `<g class="dag-node st-${esc(st)}${sel ? " selected" : ""}" data-sync-step="${esc(s.step_id)}" data-flow-node="${esc(s.step_id)}" tabindex="0" role="button" aria-label="Étape ${num} ${esc(s.step_id)}">
      <rect class="dag-card" x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="10" />
      <rect class="dag-stripe st-${esc(st)}" x="${p.x}" y="${p.y + 10}" width="4" height="${nodeH - 20}" rx="2" />
      <circle class="dag-num-bg" cx="${p.x + 21}" cy="${p.y + 23}" r="10" />
      <text class="dag-num-txt" x="${p.x + 21}" y="${p.y + 27}" text-anchor="middle">${num}</text>
      <text class="dag-title" x="${p.x + 37}" y="${p.y + 27}">${esc(s.step_id.slice(0, 22))}</text>
      <text class="dag-meta" x="${p.x + 15}" y="${p.y + 49}">${esc(meta.slice(0, 30))}</text>
      <text class="dag-sub" x="${p.x + 15}" y="${p.y + 72}">${esc(line3.slice(0, 32))}</text>
    </g>`;
  });

  return `<svg class="dag-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${edges.join("")}${nodes.join("")}</svg>`;
}

function renderGantt(graph, steps, selectedStepId, replaySnap, nowTs) {
  if (!steps.length) return "";
  const gStart = graph.created_at || Math.min(...steps.map((s) => s.started_at || s.finished_at || nowTs));
  const gEnd = graph.finished_at || Math.max(gStart + 10, ...steps.map((s) => s.finished_at || (s.started_at ? nowTs : gStart)));
  const span = Math.max(10, gEnd - gStart);
  const effState = (s) => (replaySnap ? (replaySnap.stepStates[s.step_id] || "waiting_dependencies") : s.state);
  const endMarks = [...new Set(steps.filter((s) => s.finished_at && s.started_at && s.finished_at > gStart).map((s) => ((s.finished_at - gStart) * 100) / span).filter((p) => p > 4 && p < 98))];

  const lanes = steps.map((s, idx) => {
    const st = effState(s);
    const hasRun = Boolean(s.started_at);
    const stStart = s.started_at || s.finished_at || gStart;
    const stEnd = s.finished_at || (hasRun ? (graph.finished_at || nowTs) : stStart);
    const dur = hasRun ? Math.max(0, stEnd - stStart) : 0;
    const left = Math.max(0, Math.min(97, ((stStart - gStart) * 100) / span));
    const rawW = (dur * 100) / span;
    const width = hasRun ? Math.max(1.8, Math.min(100 - left, rawW)) : 2;
    const inside = width >= 13;
    const lbl = hasRun ? fmtSecs(dur) : (st.startsWith("skipped") ? "sautée" : (st === "failed" ? "refus" : "en attente"));
    const outStyle = (left + width > 80) ? `right:${(100 - left + 1.4).toFixed(1)}%` : `left:${(left + width + 1.4).toFixed(1)}%`;
    const barCls = st.startsWith("skipped") ? "skipped" : (st === "launching" ? "running" : st);
    const usage = s.usage || {};
    const sel = s.step_id === selectedStepId;
    return `<div class="g-lane${sel ? " selected" : ""}" data-sync-step="${esc(s.step_id)}" data-gantt-lane="${esc(s.step_id)}" tabindex="0" role="button">
      <div class="g-name">
        <span class="num-badge">${idx + 1}</span>
        <div class="g-name-txt"><strong>${esc(s.step_id)}</strong><small>${esc(s.engine || "auto")} · ${esc(s.machine_id || "auto")}</small></div>
      </div>
      <div class="g-track">
        ${endMarks.map((m) => `<span class="g-marker" style="left:${m.toFixed(1)}%"></span>`).join("")}
        <div class="g-bar ${esc(barCls)}" style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%">${inside ? esc(lbl) : ""}</div>
        ${!inside ? `<span class="g-out-lbl" style="${outStyle}">${esc(lbl)}</span>` : ""}
      </div>
      <div class="g-cost">${fmtTokens(usage.total_tokens)}<small>${usage.estimated_cost_usd != null ? fmtCost(usage.estimated_cost_usd) : "—"}</small></div>
    </div>`;
  }).join("");

  return `<div class="b3-gantt-zone">
    <div class="b3-zone-head">
      <span class="insp-sub">Gantt synchronisé · pointillés bleus = jalons de déclenchement aval</span>
      <span class="mono row-sub" id="ganttActiveLbl">Sélection : ${esc(selectedStepId || "—")}</span>
    </div>
    <div class="gantt-axis">
      <span>Étape / Moteur</span>
      <div class="axis-ticks"><span>0s</span><span>${fmtSecs(span * 0.25)}</span><span>${fmtSecs(span * 0.5)}</span><span>${fmtSecs(span * 0.75)}</span><span>${fmtSecs(span)}</span></div>
      <span style="text-align:right">Tokens · Coût</span>
    </div>
    ${lanes}
  </div>`;
}

function renderReplayBar(graph, replay, replaySnap) {
  const tl = graph.timeline || [];
  if (!tl.length) return "";
  const enabled = Boolean(replay && replay.enabled);
  const idx = replaySnap ? replaySnap.index : Math.max(0, tl.length - 1);
  const ev = tl[idx] || tl[tl.length - 1];
  return `<div class="replay-bar">
    <div class="replay-controls">
      <button class="btn subtle${!enabled ? " active-pill" : ""}" type="button" id="actLiveBtn">En direct</button>
      <button class="btn subtle${enabled ? " active-pill" : ""}" type="button" id="actReplayBtn">Replay</button>
      ${enabled ? `
        <button class="btn subtle" type="button" id="actPrevBtn" ${idx <= 0 ? "disabled" : ""}>◀</button>
        <button class="btn subtle" type="button" id="actPlayBtn">${replay.playing ? "⏸ Pause" : "▶ Lire"}</button>
        <button class="btn subtle" type="button" id="actNextBtn" ${idx >= tl.length - 1 ? "disabled" : ""}>▶</button>
        <input id="actReplaySlider" class="replay-slider" type="range" min="0" max="${Math.max(0, tl.length - 1)}" value="${idx}" />
        <span class="mono row-sub">${idx + 1}/${tl.length}</span>
      ` : `<span class="row-sub">${tl.length} jalons enregistrés</span>`}
    </div>
    ${enabled && ev ? `<div class="replay-caption"><span class="act-badge act-st-muted">Chronologie reconstituée</span><span class="mono">${esc(fmtTime(ev.ts))}</span><span>${esc(ev.label)}</span>${ev.estimated ? `<span class="act-badge act-st-warn">estimé</span>` : ""}</div>` : ""}
  </div>`;
}

function renderStepInspector(graph, step, stepNum, nowTs) {
  if (!step) return `<div class="empty-card">Cliquez sur un nœud du graphe ou une piste du Gantt.</div>`;
  const ec = step.exit_conditions || {}, convCfg = ec.convergence, cs = step.convergence, ms = step.map, usage = step.usage || {};
  const logo = vendorLogoSvg(step.engine, 16);
  const stepEnd = step.finished_at || (["completed", "failed", "cancelled"].includes(step.state) ? graph.finished_at : null);

  let exitHtml = `<div class="insp-box"><div class="insp-sub">Conditions d'entrée &amp; sortie</div>
    <div class="insp-kv"><span>Dépend de</span><code>${esc((step.depends_on || []).join(", ") || "Racine")}</code></div>
    <div class="insp-kv"><span>Déclenchement</span><code>${esc(ec.when || "all_succeeded")}${ec.when_outcomes && ec.when_outcomes.length ? ` (${esc(ec.when_outcomes.join(", "))})` : ""}</code></div>
    <div class="insp-kv"><span>Sur échec graphe</span><code>${esc(ec.on_failure || "stop_dependents")}</code></div>`;
  if (convCfg) {
    exitHtml += `<div class="insp-kv"><span>Sortie attendue</span><span><code>approve</code> · max <strong>${esc(convCfg.total_max_iterations)}</strong> it.</span></div>
      <div class="insp-kv"><span>Issue réelle</span><strong>${esc(outcomeLabelFr(convCfg.actual_outcome))}</strong></div>`;
    if (convCfg.gate_argv && convCfg.gate_argv.length) exitHtml += `<div class="insp-kv"><span>Gate</span><code class="wrap-code">${esc(convCfg.gate_argv.join(" "))}</code></div>`;
  }
  exitHtml += `</div>`;

  let iterHtml = "";
  if (cs) {
    const rows = (cs.iterations || []).map((it) => {
      const gateStr = it.gate_passed === true ? `gate ✓ (exit ${it.gate_exit_code ?? 0})` : (it.gate_passed === false ? `gate ✕ (exit ${it.gate_exit_code ?? "?"})` : "sans gate");
      const itEnd = it.finished_at || stepEnd;
      const verdictLbl = it.verdict || (stepEnd ? (cs.outcome || step.state) : "en cours");
      return `<div class="iter-row">
        <div class="iter-head"><strong>It. ${esc(it.iteration)}</strong>${it.tier > 0 ? `<span class="act-badge act-st-warn">P${esc(it.tier)}</span>` : ""}<span>${esc(gateStr)}</span><strong>${esc(verdictLbl)}</strong></div>
        <div class="row-sub">${esc(it.producer_engine || "—")}${it.verifier_engine ? ` → vérif. ${esc(it.verifier_engine)}` : ""} · ${esc(fmtDuration(it.started_at, itEnd, nowTs))}</div>
        ${it.reason ? `<div class="row-sub wrap-text">${esc(it.reason)}</div>` : ""}
      </div>`;
    }).join("");
    iterHtml = `<div class="insp-box"><div class="insp-sub">Boucle · ${esc(phaseLabelFr(cs.phase))} (${esc(cs.current_iteration)}/${esc(cs.total_max_iterations || cs.max_iterations)})</div>${rows || `<div class="row-sub">Aucune itération enregistrée.</div>`}</div>`;
  }

  let mapHtml = "";
  if (ms && ms.items && ms.items.length) {
    const done = ms.items.filter((i) => i.state === "completed").length;
    const pct = Math.round((done * 100) / ms.items.length);
    mapHtml = `<div class="insp-box"><div class="insp-sub">Lot Map-Reduce · ${done}/${ms.items.length} (${pct} %)</div><div class="act-bar"><span style="width:${pct}%"></span></div><div class="map-grid">${ms.items.map((it) => `<div class="map-chip st-${esc(it.state)}">#${esc(it.index + 1)} ${esc(it.item.slice(0, 16))}</div>`).join("")}</div></div>`;
  }

  const bbEntries = Object.entries(graph.blackboard || {});
  const bbHtml = bbEntries.length ? `<details class="insp-details" data-det-key="bb-${esc(graph.graph_id)}"><summary>Tableau noir (${bbEntries.length})</summary>${bbEntries.map(([k, e]) => `<div class="bb-row"><div class="iter-head"><code>${esc(k)}</code><span class="row-sub">${esc(e.updated_by_step || "—")} · ${esc(fmtTime(e.updated_at))}</span></div><pre class="log-pre">${esc(JSON.stringify(e.value, null, 2).slice(0, 600))}</pre></div>`).join("")}</details>` : "";

  return `<div class="insp-head">
      <div class="insp-title"><span class="num-badge selected">${stepNum}</span>${logo}<strong class="wrap-text">${esc(step.step_id)}</strong></div>
      ${stateBadge(step.state)}
    </div>
    <div class="insp-grid">
      <div><span class="row-sub">Moteur / modèle</span><div class="wrap-text">${esc(step.engine || "auto")} · <code class="wrap-code">${esc(step.model || "auto")}</code></div></div>
      <div><span class="row-sub">Machine / palier</span><div>${esc(step.machine_id || "auto")} · ${esc(step.model_tier || "standard")}</div></div>
      <div><span class="row-sub">Temps passé</span><div><strong>${esc(fmtDuration(step.started_at, stepEnd, nowTs))}</strong></div></div>
      <div><span class="row-sub">Tokens / coût</span><div><strong>${usage.total_tokens ? `${esc(fmtTokens(usage.total_tokens))}${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}` : "—"}</strong></div></div>
    </div>
    ${exitHtml}${iterHtml}${mapHtml}
    ${step.error ? `<div class="insp-err"><strong>Erreur :</strong> ${esc(step.error)}</div>` : ""}
    <details class="insp-details" data-det-key="prompt-${esc(step.step_id)}"><summary>Voir consigne de l'étape</summary><pre class="log-pre">${esc(step.task_prompt_excerpt || "—")}</pre></details>
    ${step.result_excerpt ? `<details class="insp-details" data-det-key="res-${esc(step.step_id)}"><summary>Voir extrait du résultat</summary><pre class="log-pre">${esc(step.result_excerpt)}</pre></details>` : ""}
    ${bbHtml}`;
}

function renderTaskDetail(task, nowTs, railOpen) {
  const logo = vendorLogoSvg(task.engine, 18), usage = task.usage || {};
  const phases = (task.phases || []).map((ph) => `<div class="phase-step ph-${esc(ph.status)}"><strong>${esc(ph.label)}</strong><span>${ph.ts ? esc(fmtTime(ph.ts)) : "—"}</span></div>`).join(`<span class="phase-arrow">→</span>`);
  return `<div class="b3-unified" style="padding:16px">
    <div class="act-detail-head">
      <div style="display:flex;align-items:flex-start;gap:10px;flex-wrap:wrap">
        <button class="btn subtle" type="button" id="actToggleRailBtn">${railOpen ? "⇤ Masquer liste" : "⇥ Liste & recherche"}</button>
        <div>
          <div class="act-detail-title">${logo} <span>${esc(task.title)}</span></div>
          <div class="row-sub mono">${esc(task.task_id)}${task.project ? ` · ${esc(task.project)}` : ""}</div>
        </div>
      </div>
      <div class="act-detail-actions">
        ${stateBadge(task.state)}
        ${task.is_active && !task.graph_link ? `<button class="btn danger" type="button" id="actCancelTaskBtn">Annuler la tâche</button>` : ""}
      </div>
    </div>
    <div class="phase-strip">${phases}</div>
    <div class="row-sub" style="margin-top:6px">Tâche LLM unitaire : phases factuelles et durée écoulée (<strong>${esc(fmtDuration(task.started_at || task.created_at, task.completed_at, nowTs))}</strong>).</div>
    <div class="insp-grid" style="margin-top:14px">
      <div><span class="row-sub">Moteur / modèle</span><div>${esc(task.engine || "—")} · <code>${esc(task.model || "—")}</code></div></div>
      <div><span class="row-sub">Machine / posture</span><div>${esc(task.machine_id || "local")} · ${esc(task.posture || "—")}</div></div>
      <div><span class="row-sub">Rondes</span><div>Ronde ${esc(task.rounds || 1)}${task.holds_slot && !task.is_active ? " · gardée" : ""}</div></div>
      <div><span class="row-sub">Tokens / coût</span><div>${usage.total_tokens ? `${esc(fmtTokens(usage.total_tokens))}${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}` : "—"}</div></div>
    </div>
    ${task.graph_link ? `<div class="insp-box">Sous-tâche rattachée au graphe <code>${esc(task.graph_link.graph_id)}</code> (étape <code>${esc(task.graph_link.step_id)}</code>).</div>` : ""}
    ${task.error ? `<div class="insp-err"><strong>Erreur :</strong> ${esc(task.error)}</div>` : ""}
    <details class="insp-details" data-det-key="tprompt-${esc(task.task_id)}"><summary>Voir consigne envoyée</summary><pre class="log-pre">${esc(task.prompt_excerpt || "—")}</pre></details>
    ${task.result_excerpt ? `<details class="insp-details" data-det-key="tres-${esc(task.task_id)}"><summary>Voir résultat</summary><pre class="log-pre">${esc(task.result_excerpt)}</pre></details>` : ""}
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
    el.classList.toggle("is-dim", Boolean(active && !rel.has(sid)));
  }
  for (const el of root.querySelectorAll("[data-gantt-lane]")) {
    const sid = el.getAttribute("data-gantt-lane");
    el.classList.toggle("hovered", Boolean(focusId && sid === focusId));
    el.classList.toggle("dimmed", Boolean(active && !rel.has(sid)));
  }
  for (const el of root.querySelectorAll("[data-edge-from]")) {
    const f = el.getAttribute("data-edge-from"), t = el.getAttribute("data-edge-to");
    const isRel = Boolean(active && (f === active || t === active));
    el.classList.toggle("is-rel", isRel);
    el.classList.toggle("is-dim", Boolean(active && !isRel));
  }
}

export function renderActivityView(ctx) {
  const root = document.getElementById("accountsRoot");
  const data = ctx.data, items = (data && data.items) || [];
  const summary = (data && data.summary) || { active_graphs: 0, active_tasks: 0, total_active: 0 };
  const nowTs = (data && data.now) || Math.floor(Date.now() / 1000);
  const railOpen = ctx.railOpen !== false;

  document.getElementById("viewTitle").textContent = "Activité & Graphes";
  document.getElementById("viewSummary").textContent = data
    ? `${summary.active_graphs} graphe(s) actif(s) · ${summary.active_tasks} tâche(s) active(s) · ⏱ ${fmtSecs(summary.page_total_duration_secs || 0)} · ${fmtTokens(summary.page_total_tokens || 0)} tok${summary.page_total_cost_usd != null ? ` (${fmtCost(summary.page_total_cost_usd)})` : ""}`
    : (ctx.error ? `Erreur : ${ctx.error}` : "Chargement de l'activité Bridget…");

  const filters = [["all", "Tout"], ["multi", "Multi-nœuds"], ["active", "En cours"], ["graph", "Graphes"], ["task", "Unitaires"], ["failed", "Échecs"]];
  const engines = ["all", "claude", "codex", "gemini", "antigravity", "cursor"];
  const railHtml = railOpen ? `<aside class="b3-rail">
    <div class="act-search-wrap">
      <input id="actSearchInput" class="act-search" type="search" value="${esc(ctx.query || "")}" placeholder="ID, titre, projet, étape…" autocomplete="off" />
    </div>
    <div class="act-pills">${filters.map(([k, lbl]) => `<button class="btn subtle${ctx.filter === k ? " active-pill" : ""}" type="button" data-act-filter="${k}">${lbl}</button>`).join("")}</div>
    <div class="act-rail-meta">
      <select id="actEngineSelect" class="act-select" aria-label="Filtrer par moteur">${engines.map((e) => `<option value="${e}"${ctx.engineFilter === e ? " selected" : ""}>${e === "all" ? "Tous les moteurs" : e}</option>`).join("")}</select>
      <span class="row-sub mono">${items.length}${summary.total_matched > items.length ? `/${summary.total_matched}` : ""}</span>
    </div>
    <div class="act-list">${items.map((it) => {
      const sel = ctx.selected && ctx.selected.kind === it.kind && ctx.selected.id === it.id;
      const logos = (it.engines || []).slice(0, 3).map((e) => vendorLogoSvg(e, 14)).join("");
      const durTxt = it.duration_secs != null ? fmtSecs(it.duration_secs) : fmtDuration(it.created_at, it.finished_at, nowTs);
      const tokTxt = it.tokens_total > 0 ? `${fmtTokens(it.tokens_total)}${it.estimated_cost_usd != null ? ` · ${fmtCost(it.estimated_cost_usd)}` : ""}` : "";
      const progHtml = it.progress && it.progress.mode === "ratio"
        ? `${segProgressBar(it.progress)}<div class="act-metrics-line"><span>${esc(it.progress.label)}</span><span>⏱ ${esc(durTxt)}${tokTxt ? ` · ${esc(tokTxt)}` : ""}</span></div>`
        : `<div class="act-metrics-line"><span>${esc((it.progress && it.progress.phase_label) || it.state)}</span><span>⏱ ${esc(durTxt)}${tokTxt ? ` · ${esc(tokTxt)}` : ""}</span></div>`;
      return `<button class="act-item${sel ? " selected" : ""}" type="button" data-act-kind="${esc(it.kind)}" data-act-id="${esc(it.id)}">
        <div class="act-item-top"><span class="act-item-tags"><span class="act-kind-tag ${it.kind === "graph" ? "kind-graph" : "kind-task"}">${it.kind === "graph" ? `${esc((it.progress && it.progress.total) || 1)}n` : "Tâche"}</span>${it.project ? `<span class="row-sub mono">${esc(it.project)}</span>` : ""}${logos}</span>${stateBadge(it.state)}</div>
        <div class="act-item-title">${esc(it.title)}</div>
        ${progHtml}
      </button>`;
    }).join("") || `<div class="empty-card">Aucune mission pour ce filtre.</div>`}</div>
  </aside>` : "";

  const errBanner = ctx.error && data ? `<div class="insp-err">${esc(ctx.error)}</div>` : "";
  if (ctx.error && !data) {
    root.innerHTML = `<div class="b3-grid${railOpen ? "" : " no-rail"}">${railHtml}<div class="empty-card"><strong>Activité indisponible</strong><p class="row-sub">${esc(ctx.error)}</p></div></div>`;
    bindCommon(ctx, root, [], null);
    return;
  }

  let centerHtml = `<div class="empty-card">${!railOpen ? `<button class="btn subtle" type="button" id="actToggleRailBtn">⇥ Liste & recherche</button> ` : ""}Sélectionnez un graphe ou une tâche.</div>`;
  let inspectorHtml = "";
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
    const bParts = [];
    if (g.budget && g.budget.max_total_rounds) bParts.push(`${g.budget_usage ? g.budget_usage.total_rounds_used : 0}/${g.budget.max_total_rounds} r.`);
    if (g.budget && g.budget.max_frontier_rounds) bParts.push(`${g.budget_usage ? g.budget_usage.frontier_rounds_used : 0}/${g.budget.max_frontier_rounds} fr.`);

    centerHtml = `<section class="b3-unified">
      <div class="b3-uhead">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button class="btn subtle" type="button" id="actToggleRailBtn">${railOpen ? "⇤ Masquer liste" : "⇥ Liste & recherche"}</button>
            <strong class="act-detail-title">${esc(g.title || g.graph_id)}</strong>
          </div>
          <div class="row-sub mono" style="margin-top:4px">${esc(g.graph_id)}${g.project ? ` · ${esc(g.project)}` : ""} · ⏱ ${esc(fmtDuration(g.created_at, g.finished_at, nowTs))}${bParts.length ? ` · Budget ${esc(bParts.join(" / "))}` : ""}${usage.total_tokens ? ` · ${esc(fmtTokens(usage.total_tokens))} tok${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}` : ""}</div>
        </div>
        <div class="act-detail-actions">
          ${stateBadge(g.state)}
          ${g.is_active ? `<button class="btn danger" type="button" id="actCancelGraphBtn" data-active-steps="${activeStepsCount}">Annuler le graphe</button>` : ""}
        </div>
      </div>
      <div class="b3-flow-zone">
        ${renderReplayBar(g, ctx.replay, replaySnap)}
        <div class="b3-zone-head"><span class="insp-sub">Flowchart interactif · cliquez ou survolez un nœud</span></div>
        ${renderFlowchartSvg(g, graphSteps, activeStepId, replaySnap, nowTs)}
      </div>
      ${renderGantt(g, graphSteps, activeStepId, replaySnap, nowTs)}
    </section>`;
    inspectorHtml = `<aside class="act-inspector">${renderStepInspector(g, step, stepIdx + 1, nowTs)}</aside>`;
  } else if (det && det.kind === "task" && det.task) {
    centerHtml = renderTaskDetail(det.task, nowTs, railOpen);
  }

  const prevSearchFocused = document.activeElement && document.activeElement.id === "actSearchInput";
  const prevSelStart = prevSearchFocused ? document.activeElement.selectionStart : null;
  const openDetails = new Set([...root.querySelectorAll("details[open][data-det-key]")].map((d) => d.getAttribute("data-det-key")));
  const prevListScroll = root.querySelector(".act-list") ? root.querySelector(".act-list").scrollTop : 0;

  root.innerHTML = `${errBanner}<div class="b3-grid${railOpen ? "" : " no-rail"}${inspectorHtml ? " with-insp" : ""}">${railHtml}${centerHtml}${inspectorHtml}</div>`;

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
  bindCommon(ctx, root, graphSteps, activeStepId);
}

function bindCommon(ctx, root, graphSteps, activeStepId) {
  const sEl = document.getElementById("actSearchInput");
  if (sEl) sEl.oninput = (e) => ctx.onQuery(e.target.value);
  const tRail = document.getElementById("actToggleRailBtn");
  if (tRail) tRail.onclick = () => ctx.onToggleRail();
  for (const b of root.querySelectorAll("[data-act-filter]")) b.onclick = () => ctx.onFilter(b.getAttribute("data-act-filter"));
  const eng = document.getElementById("actEngineSelect");
  if (eng) eng.onchange = () => ctx.onEngineFilter(eng.value);
  for (const b of root.querySelectorAll("[data-act-id]")) {
    b.onclick = () => ctx.onSelectItem(b.getAttribute("data-act-kind"), b.getAttribute("data-act-id"));
  }
  for (const el of root.querySelectorAll("[data-sync-step]")) {
    const sid = el.getAttribute("data-sync-step");
    el.onclick = () => ctx.onSelectStep(sid);
    el.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); ctx.onSelectStep(sid); } };
    el.onmouseenter = () => applySyncFocus(root, graphSteps, sid, activeStepId);
    el.onmouseleave = () => applySyncFocus(root, graphSteps, null, activeStepId);
  }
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
}
