import { vendorLogoSvg } from "/assets/logos.js";

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtSecs(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), rem = s % 60;
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtDuration(startTs, endTs, nowTs) {
  if (!startTs) return "—";
  const end = endTs || nowTs || Math.floor(Date.now() / 1000);
  return fmtSecs(end - startTs);
}

function fmtCost(usd) {
  if (usd == null || Number.isNaN(Number(usd))) return "";
  const v = Number(usd);
  return v < 0.01 ? `~$${v.toFixed(4)}` : `~$${v.toFixed(2)}`;
}

function fmtTime(ts) {
  if (!ts) return "—";
  try { return new Date(ts * 1000).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  catch { return String(ts); }
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)} M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)} k`;
  return String(v);
}

function stateBadge(state) {
  const map = {
    running: ["En cours", "act-st-run"],
    launching: ["Lancement", "act-st-run"],
    working: ["En cours", "act-st-run"],
    starting: ["Démarrage", "act-st-run"],
    mission_pending: ["Envoi mission", "act-st-run"],
    queued: ["Admise", "act-st-wait"],
    admitted: ["Admise", "act-st-wait"],
    waiting_dependencies: ["En attente", "act-st-wait"],
    waiting_for_children: ["Attente enfants", "act-st-run"],
    cancelling: ["Annulation…", "act-st-warn"],
    completed: ["Terminé", "act-st-ok"],
    result_available: ["Terminée", "act-st-ok"],
    partial_failure: ["Partiel", "act-st-warn"],
    failed: ["Échec", "act-st-err"],
    cancelled: ["Annulé", "act-st-muted"],
    skipped_condition_not_met: ["Branche écartée", "act-st-skip"],
    skipped_dependency_failed: ["Sautée (dépendance)", "act-st-skip"],
  };
  const [label, cls] = map[state] || [state || "Inconnu", "act-st-muted"];
  return `<span class="act-badge ${cls}">${esc(label)}</span>`;
}

function whenLabel(when, outcomes) {
  if (when === "any_failed") return "Plan B · si échec";
  if (when === "always") return "toujours";
  if (when === "on_outcome") return `sur ${(outcomes || []).join("|") || "issue"}`;
  return "";
}

function phaseLabelFr(phase) {
  const map = {
    waiting: "Attente", producing: "Production", pending_gate: "Prêt gate",
    running_gate: "Contrôle gate", pending_verify: "Prêt vérif.", launching_verify: "Lancement vérif.",
    verifying: "Vérification", pending_produce: "Révision", launching_produce: "Lancement révision",
    escalating_candidates: "Escalade Best-of-N", done: "Clôturée",
  };
  return map[phase] || phase || "—";
}

function outcomeLabelFr(outcome) {
  const map = {
    approved: "Approuvée (verdict approve)",
    escalated: "Escaladée après plafond/rejet",
    stagnated: "Stagnation détectée (arrêt précoce)",
    max_iterations_reached: "Plafond d'itérations atteint",
    gate_unavailable: "Contrôle gate indisponible",
    verdict_unparseable: "Verdict vérificateur illisible",
    budget_exhausted: "Budget du graphe épuisé",
    failed: "Échec d'exécution",
    cancelled: "Annulée",
  };
  return map[outcome] || outcome || "En cours";
}

function reconstructReplayState(graph, replay) {
  if (!replay || !replay.enabled) return null;
  const timeline = graph.timeline || [];
  const idx = Math.max(0, Math.min(timeline.length - 1, replay.index || 0));
  const stepStates = {};
  const stepIters = {};
  const stepMapDone = {};
  const stepLastGate = {};
  for (const s of (graph.steps || [])) {
    stepStates[s.step_id] = "waiting_dependencies";
    stepIters[s.step_id] = 0;
    stepMapDone[s.step_id] = 0;
    stepLastGate[s.step_id] = "";
  }
  for (let i = 0; i <= idx && i < timeline.length; i += 1) {
    const ev = timeline[i];
    if (ev.step_id) {
      if (ev.kind === "step_started" || ev.kind === "iteration_started" || ev.kind === "map_item_started" || ev.kind === "escalation_candidate") {
        stepStates[ev.step_id] = "running";
      } else if (ev.kind === "step_finished" && ev.state) {
        stepStates[ev.step_id] = ev.state;
      } else if (ev.kind === "map_item_finished" && String(ev.label || "").includes("(completed)")) {
        stepMapDone[ev.step_id] = (stepMapDone[ev.step_id] || 0) + 1;
      } else if (ev.kind === "iteration_finished") {
        if (String(ev.label || "").includes("gate OK")) stepLastGate[ev.step_id] = " · gate ✓";
        else if (String(ev.label || "").includes("gate échec") || String(ev.label || "").includes("gate timeout")) stepLastGate[ev.step_id] = " · gate ✕";
      }
      if (ev.iteration) stepIters[ev.step_id] = Math.max(stepIters[ev.step_id] || 0, Number(ev.iteration));
    }
  }
  return { stepStates, stepIters, stepMapDone, stepLastGate, currentEvent: timeline[idx] || null, index: idx, total: timeline.length };
}

function computeDagLayout(steps, topoOrder) {
  const byId = new Map(steps.map((s) => [s.step_id, s]));
  const order = (topoOrder && topoOrder.length ? topoOrder : steps.map((s) => s.step_id)).filter((id) => byId.has(id));
  for (const s of steps) { if (!order.includes(s.step_id)) order.push(s.step_id); }
  const rank = new Map();
  for (const id of order) {
    const deps = (byId.get(id).depends_on || []).filter((d) => rank.has(d));
    rank.set(id, deps.length ? 1 + Math.max(...deps.map((d) => rank.get(d))) : 0);
  }
  const cols = new Map();
  for (const id of order) {
    const r = rank.get(id) || 0;
    if (!cols.has(r)) cols.set(r, []);
    cols.get(r).push(id);
  }
  const nodeW = 216, nodeH = 92, gapX = 86, gapY = 26, padX = 24, padY = 24;
  const maxColCount = Math.max(1, ...[...cols.values()].map((c) => c.length));
  const totalH = padY * 2 + maxColCount * nodeH + (maxColCount - 1) * gapY;
  const maxRank = Math.max(0, ...cols.keys());
  const totalW = padX * 2 + (maxRank + 1) * nodeW + maxRank * gapX;
  const pos = new Map();
  for (const [r, ids] of cols.entries()) {
    const colH = ids.length * nodeH + (ids.length - 1) * gapY;
    const startY = Math.max(padY, Math.round((totalH - colH) / 2));
    ids.forEach((id, i) => {
      pos.set(id, { x: padX + r * (nodeW + gapX), y: startY + i * (nodeH + gapY), w: nodeW, h: nodeH });
    });
  }
  return { pos, width: Math.max(520, totalW), height: Math.max(220, totalH) };
}

function renderGraphSvg(graph, selectedStepId, replaySnap) {
  const steps = graph.steps || [];
  if (!steps.length) return `<div class="empty-card">Ce graphe ne contient aucune étape.</div>`;
  const { pos, width, height } = computeDagLayout(steps, graph.topological_order);
  const effectiveState = (s) => (replaySnap ? (replaySnap.stepStates[s.step_id] || "waiting_dependencies") : s.state);

  const edgesSvg = [];
  for (const step of steps) {
    const dst = pos.get(step.step_id);
    if (!dst) continue;
    const st = effectiveState(step);
    const isSkipped = st === "skipped_condition_not_met" || st === "skipped_dependency_failed";
    const isActive = st === "running" || st === "launching";
    const isDone = st === "completed";
    const edgeCls = isSkipped ? "dag-edge skipped" : (isActive ? "dag-edge active" : (isDone ? "dag-edge taken" : "dag-edge"));
    const wLbl = whenLabel(step.when, step.when_outcomes);
    for (const depId of (step.depends_on || [])) {
      const src = pos.get(depId);
      if (!src) continue;
      const x1 = src.x + src.w, y1 = src.y + src.h / 2;
      const x2 = dst.x, y2 = dst.y + dst.h / 2;
      const dx = Math.max(36, (x2 - x1) * 0.5);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const marker = isSkipped ? "url(#arrSkip)" : (isActive ? "url(#arrAct)" : (isDone ? "url(#arrOk)" : "url(#arrDef)"));
      edgesSvg.push(`<path class="${edgeCls}" d="${d}" marker-end="${marker}" />`);
      if (wLbl) {
        const mx = Math.round((x1 + x2) / 2), my = Math.round((y1 + y2) / 2) - 8;
        edgesSvg.push(`<text class="dag-edge-lbl${isSkipped ? " skipped" : ""}" x="${mx}" y="${my}" text-anchor="middle">${esc(wLbl)}</text>`);
      }
    }
  }

  const nodesSvg = steps.map((step) => {
    const p = pos.get(step.step_id);
    const st = effectiveState(step);
    const selected = step.step_id === selectedStepId;
    const cs = step.convergence;
    const ms = step.map;
    let metaLine = step.engine ? step.engine : "auto";
    if (step.model_tier) metaLine += ` · ${step.model_tier}`;
    if (!replaySnap && step.started_at) {
      metaLine += ` · ${fmtDuration(step.started_at, step.finished_at)}`;
    }
    if (!replaySnap && step.usage && step.usage.total_tokens > 0) {
      metaLine += ` · ${fmtTokens(step.usage.total_tokens)}`;
    }
    let subBadge = "";
    if (cs) {
      const curIt = replaySnap ? (replaySnap.stepIters[step.step_id] || 0) : (cs.current_iteration || 0);
      const maxIt = cs.total_max_iterations || cs.max_iterations || 1;
      const lastIt = (cs.iterations || []).slice(-1)[0];
      const gateTxt = replaySnap
        ? (replaySnap.stepLastGate[step.step_id] || "")
        : (lastIt && lastIt.gate_passed === true ? " · gate ✓" : (lastIt && lastIt.gate_passed === false ? ` · gate ✕` : ""));
      const escTxt = (!replaySnap && cs.tier_escalated) ? " · ↑" : "";
      subBadge = `↻ ${curIt}/${maxIt}${gateTxt}${escTxt}`;
    } else if (ms && ms.items && ms.items.length) {
      const doneItems = replaySnap ? (replaySnap.stepMapDone[step.step_id] || 0) : ms.items.filter((it) => it.state === "completed").length;
      subBadge = `Map ${doneItems}/${ms.items.length}`;
    } else if (step.when && step.when !== "all_succeeded") {
      subBadge = whenLabel(step.when, step.when_outcomes);
    }
    const cls = `dag-node st-${esc(st)}${selected ? " selected" : ""}`;
    return `<g class="${cls}" data-step-id="${esc(step.step_id)}" tabindex="0" role="button" aria-label="Étape ${esc(step.step_id)} (${esc(st)})">
      <rect class="dag-card" x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="10" />
      <circle class="dag-dot st-${esc(st)}" cx="${p.x + 16}" cy="${p.y + 22}" r="5" />
      <text class="dag-title" x="${p.x + 28}" y="${p.y + 26}">${esc(step.step_id.slice(0, 22))}</text>
      <text class="dag-meta" x="${p.x + 14}" y="${p.y + 49}">${esc(metaLine.slice(0, 28))}</text>
      <text class="dag-sub" x="${p.x + 14}" y="${p.y + 72}">${esc((subBadge || st).slice(0, 30))}</text>
    </g>`;
  });

  return `<div class="dag-wrap">
    <svg class="dag-svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Graphe d'exécution DAG">
      <defs>
        <marker id="arrDef" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" class="arr-def" /></marker>
        <marker id="arrOk" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" class="arr-ok" /></marker>
        <marker id="arrAct" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" class="arr-act" /></marker>
        <marker id="arrSkip" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M 0 1 L 10 5 L 0 9 z" class="arr-skip" /></marker>
      </defs>
      ${edgesSvg.join("")}
      ${nodesSvg.join("")}
    </svg>
  </div>`;
}

function renderReplayBar(graph, replay, replaySnap) {
  const timeline = graph.timeline || [];
  if (!timeline.length) return "";
  const enabled = Boolean(replay && replay.enabled);
  const idx = replaySnap ? replaySnap.index : Math.max(0, timeline.length - 1);
  const ev = timeline[idx] || timeline[timeline.length - 1];
  return `<div class="replay-bar">
    <div class="replay-controls">
      <button class="btn subtle${!enabled ? " active-pill" : ""}" type="button" id="actLiveBtn">En direct</button>
      <button class="btn subtle${enabled ? " active-pill" : ""}" type="button" id="actReplayBtn">Replay</button>
      ${enabled ? `
        <button class="btn subtle" type="button" id="actPrevBtn" ${idx <= 0 ? "disabled" : ""}>◀</button>
        <button class="btn subtle" type="button" id="actPlayBtn">${replay.playing ? "⏸ Pause" : "▶ Lire"}</button>
        <button class="btn subtle" type="button" id="actNextBtn" ${idx >= timeline.length - 1 ? "disabled" : ""}>▶</button>
        <input id="actReplaySlider" class="replay-slider" type="range" min="0" max="${Math.max(0, timeline.length - 1)}" value="${idx}" />
        <span class="mono row-sub">${idx + 1}/${timeline.length}</span>
      ` : `<span class="row-sub">${timeline.length} jalons enregistrés</span>`}
    </div>
    ${enabled && ev ? `<div class="replay-caption">
      <span class="act-badge act-st-muted">Chronologie reconstituée</span>
      <span class="mono">${esc(fmtTime(ev.ts))}</span>
      <span>${esc(ev.label)}</span>
      ${ev.estimated ? `<span class="act-badge act-st-warn" title="Horodatage non enregistré individuellement, rattaché au jalon le plus proche">estimé</span>` : ""}
    </div>` : ""}
  </div>`;
}

function renderStepInspector(graph, step, nowTs) {
  if (!step) return `<div class="empty-card">Cliquez sur un nœud du graphe pour l'inspecter.</div>`;
  const ec = step.exit_conditions || {};
  const convCfg = ec.convergence;
  const cs = step.convergence;
  const ms = step.map;
  const usage = step.usage || {};
  const logo = vendorLogoSvg(step.engine, 16);

  let exitHtml = `<div class="insp-box"><div class="insp-sub">Conditions d'entrée &amp; sortie</div>
    <div class="insp-kv"><span>Déclenchement</span><code>${esc(ec.when || "all_succeeded")}${ec.when_outcomes && ec.when_outcomes.length ? ` (${esc(ec.when_outcomes.join(", "))})` : ""}</code></div>
    <div class="insp-kv"><span>Sur échec graphe</span><code>${esc(ec.on_failure || "stop_dependents")}</code></div>`;
  if (convCfg) {
    exitHtml += `<div class="insp-kv"><span>Sortie attendue</span><span>verdict <code>approve</code> · max <strong>${esc(convCfg.total_max_iterations)}</strong> it.</span></div>
      <div class="insp-kv"><span>Garde-fous</span><span>${convCfg.has_gate ? "Gate 0 jeton ✓" : "Sans gate"} · ${convCfg.stop_on_stagnation ? "Arrêt stagnation ✓" : "Sans arrêt stagnation"}${convCfg.different_provider ? " · Vérif. croisé ✓" : ""}${convCfg.has_escalation ? ` · Escalade (Best-of-${esc(convCfg.escalation_candidates || 1)})` : ""}</span></div>
      <div class="insp-kv"><span>Issue réelle</span><strong>${esc(outcomeLabelFr(convCfg.actual_outcome))}</strong></div>`;
    if (convCfg.gate_argv && convCfg.gate_argv.length) {
      exitHtml += `<div class="insp-kv"><span>Commande gate</span><code>${esc(convCfg.gate_argv.join(" "))}</code></div>`;
    }
  }
  exitHtml += `</div>`;

  let iterHtml = "";
  if (cs) {
    const iters = cs.iterations || [];
    const rows = iters.map((it) => {
      const gateStr = it.gate_passed === true ? `gate ✓ (exit ${it.gate_exit_code ?? 0})` : (it.gate_passed === false ? `gate ✕ (exit ${it.gate_exit_code ?? "?"})` : "sans gate");
      const pts = (it.blocking_points || []).length ? `<div class="row-sub">Bloquants : ${esc(it.blocking_points.join(" ; "))}</div>` : "";
      return `<div class="iter-row">
        <div class="iter-head"><strong>It. ${esc(it.iteration)}</strong>${it.tier > 0 ? ` <span class="act-badge act-st-warn">Palier ${esc(it.tier)}</span>` : ""}<span>${esc(gateStr)}</span><strong>${esc(it.verdict || "en cours")}</strong></div>
        <div class="row-sub">${esc(it.producer_engine || "—")}${it.verifier_engine ? ` → vérif. ${esc(it.verifier_engine)}` : ""} · ${esc(fmtDuration(it.started_at, it.finished_at, nowTs))}</div>
        ${it.reason ? `<div class="row-sub">${esc(it.reason)}</div>` : ""}${pts}
      </div>`;
    }).join("");
    const cands = (cs.escalation_candidates || []).map((c) =>
      `<span class="act-badge ${c.phase === "approved" ? "act-st-ok" : (c.phase === "cancelled" ? "act-st-muted" : "act-st-run")}">C${esc(c.candidate_id)} · ${esc(c.engine || "?")} · ${esc(c.phase)}</span>`
    ).join(" ");
    iterHtml = `<div class="insp-box"><div class="insp-sub">Boucle de convergence · ${esc(phaseLabelFr(cs.phase))} (${esc(cs.current_iteration)}/${esc(cs.total_max_iterations || cs.max_iterations)})</div>
      ${rows || `<div class="row-sub">Aucune itération enregistrée pour l'instant.</div>`}
      ${cands ? `<div class="cand-row">Candidats Best-of-N : ${cands}</div>` : ""}
    </div>`;
  }

  let mapHtml = "";
  if (ms && ms.items && ms.items.length) {
    const done = ms.items.filter((i) => i.state === "completed").length;
    const pct = Math.round((done * 100) / ms.items.length);
    const chips = ms.items.map((it) => `<div class="map-chip st-${esc(it.state)}" title="${esc(it.error || it.item)}">#${esc(it.index + 1)} ${esc(it.item.slice(0, 18))} · ${esc(it.state)}</div>`).join("");
    mapHtml = `<div class="insp-box"><div class="insp-sub">Lot Map-Reduce · ${done}/${ms.items.length} (${pct} %, conc. ${esc(ms.max_concurrency)})</div>
      <div class="act-bar"><span style="width:${pct}%"></span></div>
      <div class="map-grid">${chips}</div>
    </div>`;
  }

  const bbEntries = Object.entries(graph.blackboard || {});
  const bbRows = bbEntries.map(([k, e]) =>
    `<div class="bb-row"><div class="iter-head"><code>${esc(k)}</code><span class="row-sub">${esc(e.updated_by_step || "—")} · ${esc(fmtTime(e.updated_at))}</span></div><pre class="log-pre">${esc(JSON.stringify(e.value, null, 2).slice(0, 600))}</pre></div>`
  ).join("");
  const bbHtml = bbEntries.length
    ? `<details class="insp-details" data-det-key="bb-${esc(graph.graph_id)}"><summary>Tableau noir du graphe (${bbEntries.length} clé${bbEntries.length > 1 ? "s" : ""})</summary>${bbRows}</details>`
    : "";

  return `<div class="insp-head">
      <div class="insp-title">${logo} <strong>${esc(step.step_id)}</strong></div>
      ${stateBadge(step.state)}
    </div>
    <div class="insp-grid">
      <div><span class="row-sub">Moteur / modèle</span><div>${esc(step.engine || "auto")} · <code>${esc(step.model || "auto")}</code></div></div>
      <div><span class="row-sub">Machine / palier</span><div>${esc(step.machine_id || "auto")} · ${esc(step.model_tier || "standard")}</div></div>
      <div><span class="row-sub">Durée</span><div>${esc(fmtDuration(step.started_at, step.finished_at, nowTs))}</div></div>
      <div><span class="row-sub">Tokens / coût est.</span><div>${usage.total_tokens ? `${esc(fmtTokens(usage.total_tokens))}${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}` : "—"}</div></div>
    </div>
    ${exitHtml}${iterHtml}${mapHtml}
    ${step.error ? `<div class="insp-err"><strong>Erreur :</strong> ${esc(step.error)}</div>` : ""}
    <details class="insp-details" data-det-key="prompt-${esc(step.step_id)}"><summary>Voir consigne de l'étape</summary><pre class="log-pre">${esc(step.task_prompt_excerpt || "—")}</pre></details>
    ${step.result_excerpt ? `<details class="insp-details" data-det-key="res-${esc(step.step_id)}"><summary>Voir extrait du résultat</summary><pre class="log-pre">${esc(step.result_excerpt)}</pre></details>` : ""}
    ${bbHtml}`;
}

function renderTaskDetail(task, nowTs, onCancel) {
  const logo = vendorLogoSvg(task.engine, 18);
  const usage = task.usage || {};
  const phasesHtml = (task.phases || []).map((ph) =>
    `<div class="phase-step ph-${esc(ph.status)}"><strong>${esc(ph.label)}</strong><span>${ph.ts ? esc(fmtTime(ph.ts)) : "—"}</span></div>`
  ).join(`<span class="phase-arrow">→</span>`);

  return `<div class="act-canvas-card">
    <div class="act-detail-head">
      <div>
        <div class="act-detail-title">${logo} <span>${esc(task.title)}</span></div>
        <div class="row-sub mono">${esc(task.task_id)}${task.project ? ` · ${esc(task.project)}` : ""}</div>
      </div>
      <div class="act-detail-actions">
        ${stateBadge(task.state)}
        ${task.is_active && !task.graph_link ? `<button class="btn danger" type="button" id="actCancelTaskBtn">Annuler la tâche</button>` : ""}
      </div>
    </div>
    <div class="phase-strip" aria-label="Phases factuelles de la tâche">${phasesHtml}</div>
    <div class="row-sub" style="margin-top:6px">Jauge honnête : une tâche LLM unitaire n'expose pas de pourcentage intermédiaire ; suivez ses phases réelles et la durée écoulée (${esc(fmtDuration(task.started_at || task.created_at, task.completed_at, nowTs))}).</div>
    <div class="insp-grid" style="margin-top:14px">
      <div><span class="row-sub">Moteur / modèle</span><div>${esc(task.engine || "—")} · <code>${esc(task.model || "—")}</code></div></div>
      <div><span class="row-sub">Machine / posture</span><div>${esc(task.machine_id || "local")} · ${esc(task.posture || "—")}</div></div>
      <div><span class="row-sub">Rondes / créneau</span><div>Ronde ${esc(task.rounds || 1)}${task.holds_slot && !task.is_active ? " · gardée ouverte" : ""}</div></div>
      <div><span class="row-sub">Tokens / coût est.</span><div>${usage.total_tokens ? `${esc(fmtTokens(usage.total_tokens))}${usage.estimated_cost_usd != null ? ` (~$${Number(usage.estimated_cost_usd).toFixed(3)})` : ""}` : "—"}</div></div>
    </div>
    ${task.graph_link ? `<div class="insp-box" style="margin-top:12px">Sous-tâche rattachée au graphe <code>${esc(task.graph_link.graph_id)}</code> (étape <code>${esc(task.graph_link.step_id)}</code>).</div>` : ""}
    ${task.error ? `<div class="insp-err" style="margin-top:12px"><strong>Erreur :</strong> ${esc(task.error)}</div>` : ""}
    <details class="insp-details" data-det-key="tprompt-${esc(task.task_id)}"><summary>Voir consigne envoyée</summary><pre class="log-pre">${esc(task.prompt_excerpt || "—")}</pre></details>
    ${task.result_excerpt ? `<details class="insp-details" data-det-key="tres-${esc(task.task_id)}"><summary>Voir résultat</summary><pre class="log-pre">${esc(task.result_excerpt)}</pre></details>` : ""}
  </div>`;
}

export function renderActivityView(ctx) {
  const root = document.getElementById("accountsRoot");
  const data = ctx.data;
  const items = (data && data.items) || [];
  const summary = (data && data.summary) || { active_graphs: 0, active_tasks: 0, total_active: 0 };
  const nowTs = (data && data.now) || Math.floor(Date.now() / 1000);

  document.getElementById("viewTitle").textContent = "Activité & Graphes";
  document.getElementById("viewSummary").textContent = data
    ? `${summary.active_graphs} graphe(s) actif(s) · ${summary.active_tasks} tâche(s) unitaire(s) active(s) · rafraîchissement direct léger (0 jeton LLM)`
    : (ctx.error ? `Erreur : ${ctx.error}` : "Chargement de l'activité Bridget…");

  const filters = [
    ["all", "Tout"], ["active", "En cours"], ["graph", "Graphes"], ["task", "Unitaires"], ["failed", "Échecs"],
  ];
  const engines = ["all", "claude", "codex", "gemini", "antigravity", "cursor"];
  const toolbar = `<div class="act-toolbar">
    <div class="act-pills">${filters.map(([k, lbl]) =>
      `<button class="btn subtle${ctx.filter === k ? " active-pill" : ""}" type="button" data-act-filter="${k}">${lbl}</button>`
    ).join("")}</div>
    <select id="actEngineSelect" class="act-select" aria-label="Filtrer par moteur">
      ${engines.map((e) => `<option value="${e}"${ctx.engineFilter === e ? " selected" : ""}>${e === "all" ? "Tous les moteurs" : e}</option>`).join("")}
    </select>
  </div>`;

  const kpiStrip = data ? `<div class="act-kpis">
    <div class="act-kpi"><span class="row-sub">Actions affichées</span><strong>${esc(items.length)}${summary.total_matched > items.length ? ` / ${esc(summary.total_matched)}` : ""}</strong></div>
    <div class="act-kpi"><span class="row-sub">Temps cumulé</span><strong>${esc(fmtSecs(summary.page_total_duration_secs || 0))}</strong></div>
    <div class="act-kpi"><span class="row-sub">Tokens dépensés</span><strong>${summary.page_total_tokens ? esc(fmtTokens(summary.page_total_tokens)) : "—"}</strong></div>
    <div class="act-kpi"><span class="row-sub">Coût API indicatif</span><strong>${summary.page_total_cost_usd != null ? esc(fmtCost(summary.page_total_cost_usd)) : "—"}</strong></div>
  </div>` : "";
  const errBanner = ctx.error && data ? `<div class="insp-err">${esc(ctx.error)}</div>` : "";

  if (ctx.error && !data) {
    root.innerHTML = `${toolbar}<div class="empty-card"><strong>Activité indisponible</strong><p class="row-sub">${esc(ctx.error)}</p></div>`;
    bindToolbar(ctx);
    return;
  }

  if (!items.length) {
    root.innerHTML = `${toolbar}${kpiStrip}${errBanner}<div class="empty-card"><strong>Aucune mission trouvée</strong><p class="row-sub">Les graphes DAG (<code>bridget_delegate_graph</code>) et tâches unitaires apparaîtront ici dès leur lancement.</p></div>`;
    bindToolbar(ctx);
    return;
  }

  const listHtml = items.map((it) => {
    const sel = ctx.selected && ctx.selected.kind === it.kind && ctx.selected.id === it.id;
    const logos = (it.engines || []).slice(0, 3).map((e) => vendorLogoSvg(e, 14)).join("");
    const durTxt = it.duration_secs != null ? fmtSecs(it.duration_secs) : fmtDuration(it.created_at, it.finished_at, nowTs);
    const tokTxt = it.tokens_total > 0
      ? `${fmtTokens(it.tokens_total)} tok${it.estimated_cost_usd != null ? ` (${fmtCost(it.estimated_cost_usd)})` : ""}`
      : "";
    let progHtml = "";
    if (it.progress && it.progress.mode === "ratio") {
      const pct = it.progress.total > 0 ? Math.round((it.progress.done * 100) / it.progress.total) : 0;
      progHtml = `<div class="act-bar"><span style="width:${pct}%"></span></div><div class="act-metrics-line"><span>${esc(it.progress.label)}${it.progress.budget_max_rounds ? ` · ${esc(it.progress.budget_rounds_used)}/${esc(it.progress.budget_max_rounds)} r.` : ""}</span><span>⏱ ${esc(durTxt)}${tokTxt ? ` · ${esc(tokTxt)}` : ""}</span></div>`;
    } else {
      progHtml = `<div class="act-metrics-line"><span>${esc((it.progress && it.progress.phase_label) || it.state)}</span><span>⏱ ${esc(durTxt)}${tokTxt ? ` · ${esc(tokTxt)}` : ""}</span></div>`;
    }
    const tags = [
      it.kind === "graph" ? `<span class="act-kind-tag kind-graph">Graphe</span>` : `<span class="act-kind-tag kind-task">Unitaire</span>`,
      it.features && it.features.has_convergence ? `<span class="act-mini-tag">↻ Boucle</span>` : "",
      it.features && it.features.has_map ? `<span class="act-mini-tag">Map</span>` : "",
      it.features && it.features.fallback_recovered ? `<span class="act-mini-tag ok">Plan B ✓</span>` : "",
    ].filter(Boolean).join("");
    return `<button class="act-item${sel ? " selected" : ""}" type="button" data-act-kind="${esc(it.kind)}" data-act-id="${esc(it.id)}">
      <div class="act-item-top"><span class="act-item-tags">${tags}${logos}</span>${stateBadge(it.state)}</div>
      <div class="act-item-title">${esc(it.title)}</div>
      <div class="row-sub">${esc(it.project || "—")}${it.machine_id ? ` · ${esc(it.machine_id)}` : ""}</div>
      ${progHtml}
    </button>`;
  }).join("");

  let mainPanelHtml = `<div class="empty-card">Sélectionnez un graphe ou une tâche dans la liste.</div>`;
  let inspectorHtml = "";
  const det = ctx.detail;
  if (det && det.kind === "graph" && det.graph) {
    const g = det.graph;
    const replaySnap = reconstructReplayState(g, ctx.replay);
    const activeStepsCount = (g.steps || []).filter((s) => ["running", "launching", "waiting_dependencies"].includes(s.state)).length;
    const usage = g.usage || {};
    const bParts = [];
    if (g.budget && g.budget.max_total_rounds) bParts.push(`${g.budget_usage ? g.budget_usage.total_rounds_used : 0}/${g.budget.max_total_rounds} rondes`);
    if (g.budget && g.budget.max_frontier_rounds) bParts.push(`${g.budget_usage ? g.budget_usage.frontier_rounds_used : 0}/${g.budget.max_frontier_rounds} frontier`);
    const budgetTxt = bParts.length ? `Budget : ${bParts.join(" · ")}` : "";
    const step = (g.steps || []).find((s) => s.step_id === ctx.selectedStepId) || (g.steps || [])[0];
    mainPanelHtml = `<div class="act-canvas-card">
      <div class="act-detail-head">
        <div>
          <div class="act-detail-title">${esc(g.title || g.graph_id)}</div>
          <div class="row-sub mono">${esc(g.graph_id)}${g.project ? ` · ${esc(g.project)}` : ""} · ⏱ ${esc(fmtDuration(g.created_at, g.finished_at, nowTs))}${budgetTxt ? ` · ${esc(budgetTxt)}` : ""}${usage.total_tokens ? ` · ${esc(fmtTokens(usage.total_tokens))} tok${usage.estimated_cost_usd != null ? ` (${esc(fmtCost(usage.estimated_cost_usd))})` : ""}` : ""}</div>
        </div>
        <div class="act-detail-actions">
          ${stateBadge(g.state)}
          ${g.is_active ? `<button class="btn danger" type="button" id="actCancelGraphBtn" data-active-steps="${activeStepsCount}">Annuler le graphe</button>` : ""}
        </div>
      </div>
      ${renderReplayBar(g, ctx.replay, replaySnap)}
      ${renderGraphSvg(g, step && step.step_id, replaySnap)}
    </div>`;
    inspectorHtml = `<aside class="act-inspector">${renderStepInspector(g, step, nowTs)}</aside>`;
  } else if (det && det.kind === "task" && det.task) {
    mainPanelHtml = renderTaskDetail(det.task, nowTs, ctx.onCancel);
  }

  // Préserver les panneaux <details> ouverts et positions de défilement (P1-4)
  const openDetails = new Set([...root.querySelectorAll("details[open][data-det-key]")].map((d) => d.getAttribute("data-det-key")));
  const prevListScroll = root.querySelector(".act-list") ? root.querySelector(".act-list").scrollTop : 0;
  const prevDagScroll = root.querySelector(".dag-wrap") ? root.querySelector(".dag-wrap").scrollLeft : 0;

  root.innerHTML = `${toolbar}${kpiStrip}${errBanner}<div class="act-layout${inspectorHtml ? " with-insp" : ""}">
    <div class="act-list">${listHtml}</div>
    <div class="act-main">${mainPanelHtml}</div>
    ${inspectorHtml}
  </div>`;

  for (const key of openDetails) {
    const el = root.querySelector(`details[data-det-key="${CSS.escape(key)}"]`);
    if (el) el.open = true;
  }
  const newList = root.querySelector(".act-list");
  if (newList && prevListScroll) newList.scrollTop = prevListScroll;
  const newDag = root.querySelector(".dag-wrap");
  if (newDag && prevDagScroll) newDag.scrollLeft = prevDagScroll;

  bindToolbar(ctx);
  for (const b of root.querySelectorAll("[data-act-id]")) {
    b.onclick = () => ctx.onSelectItem(b.getAttribute("data-act-kind"), b.getAttribute("data-act-id"));
  }
  for (const n of root.querySelectorAll("[data-step-id]")) {
    const pick = () => ctx.onSelectStep(n.getAttribute("data-step-id"));
    n.onclick = pick;
    n.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } };
  }
  const liveBtn = document.getElementById("actLiveBtn");
  if (liveBtn) liveBtn.onclick = () => ctx.onToggleReplay(false);
  const repBtn = document.getElementById("actReplayBtn");
  if (repBtn) repBtn.onclick = () => ctx.onToggleReplay(true);
  const prevBtn = document.getElementById("actPrevBtn");
  if (prevBtn) prevBtn.onclick = () => ctx.onReplaySeek((ctx.replay.index || 0) - 1);
  const nextBtn = document.getElementById("actNextBtn");
  if (nextBtn) nextBtn.onclick = () => ctx.onReplaySeek((ctx.replay.index || 0) + 1);
  const playBtn = document.getElementById("actPlayBtn");
  if (playBtn) playBtn.onclick = () => ctx.onReplayTogglePlay();
  const slider = document.getElementById("actReplaySlider");
  if (slider) slider.oninput = () => ctx.onReplaySeek(Number(slider.value));

  const cancelGraphBtn = document.getElementById("actCancelGraphBtn");
  if (cancelGraphBtn && det && det.graph) {
    cancelGraphBtn.onclick = () => ctx.onCancel("graph", det.graph.graph_id, det.graph.title || det.graph.graph_id, Number(cancelGraphBtn.getAttribute("data-active-steps") || 0));
  }
  const cancelTaskBtn = document.getElementById("actCancelTaskBtn");
  if (cancelTaskBtn && det && det.task) {
    cancelTaskBtn.onclick = () => ctx.onCancel("task", det.task.task_id, det.task.title || det.task.task_id, 1);
  }
}

function bindToolbar(ctx) {
  for (const b of document.querySelectorAll("[data-act-filter]")) {
    b.onclick = () => ctx.onFilter(b.getAttribute("data-act-filter"));
  }
  const sel = document.getElementById("actEngineSelect");
  if (sel) sel.onchange = () => ctx.onEngineFilter(sel.value);
}
