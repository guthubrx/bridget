import { vendorLogoSvg } from "../logos.js";
import { bandeauBlocageHtml, pastilleEtatHtml, pctWidthCls } from "../grammaire.js";
import { renderEntityBadge } from "./project_identity.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmtGb(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "-";
  return n >= 1073741824 ? `${(n / 1073741824).toFixed(0)} Go` : `${(n / 1048576).toFixed(0)} Mo`;
}

const GRID_SNAP = 8;
const ZOOM_MIN = 0.35;
const ZOOM_MAX = 2.2;
let fleetEscHandler = null;

function snapGrid(v) {
  return Math.round(v / GRID_SNAP) * GRID_SNAP;
}

function clampZoom(z) {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, z));
}

function segmentHitsBox(x0, y0, x1, y1, box, pad = 12) {
  const minX = box.x - pad, maxX = box.x + box.w + pad;
  const minY = box.y - pad, maxY = box.y + box.h + pad;
  for (let i = 1; i <= 9; i++) {
    const t = i / 10;
    const px = x0 + (x1 - x0) * t;
    const py = y0 + (y1 - y0) * t;
    if (px >= minX && px <= maxX && py >= minY && py <= maxY) return true;
  }
  return false;
}

function computeEdgeGeometry(src, dst, allBoxes, srcId, dstId) {
  const sx = src.x + src.w / 2;
  const sy = src.y + src.h / 2;
  const tx = dst.x + dst.w / 2;
  const ty = dst.y + dst.h / 2;
  const dx = tx - sx;
  const dy = ty - sy;
  const isVert = Math.abs(dy) >= Math.abs(dx) * 0.55;
  let x0, y0, x1, y1, c1x, c1y, c2x, c2y;

  if (isVert) {
    if (dy >= 0) {
      x0 = sx; y0 = src.y + src.h;
      x1 = tx; y1 = dst.y;
    } else {
      x0 = sx; y0 = src.y;
      x1 = tx; y1 = dst.y + dst.h;
    }
    const bend = Math.max(40, Math.abs(y1 - y0) * 0.48);
    const dir = dy >= 0 ? 1 : -1;
    c1x = x0; c1y = y0 + dir * bend;
    c2x = x1; c2y = y1 - dir * bend;
  } else {
    if (dx >= 0) {
      x0 = src.x + src.w; y0 = sy;
      x1 = dst.x; y1 = ty;
    } else {
      x0 = src.x; y0 = sy;
      x1 = dst.x + dst.w; y1 = ty;
    }
    const bend = Math.max(44, Math.abs(x1 - x0) * 0.48);
    const dir = dx >= 0 ? 1 : -1;
    c1x = x0 + dir * bend; c1y = y0;
    c2x = x1 - dir * bend; c2y = y1;
  }

  // Détection et contournement des obstacles pour qu'aucun lien ne passe derrière une carte.
  if (allBoxes && allBoxes.size > 2) {
    let obsMinX = Infinity, obsMaxX = -Infinity, obsMinY = Infinity, obsMaxY = -Infinity;
    let blocked = false;
    for (const [id, b] of allBoxes.entries()) {
      if (id === srcId || id === dstId) continue;
      if (segmentHitsBox(x0, y0, x1, y1, b, 12)) {
        blocked = true;
        obsMinX = Math.min(obsMinX, b.x);
        obsMaxX = Math.max(obsMaxX, b.x + b.w);
        obsMinY = Math.min(obsMinY, b.y);
        obsMaxY = Math.max(obsMaxY, b.y + b.h);
      }
    }
    if (blocked) {
      if (isVert) {
        const leftFlank = obsMinX - 44;
        const rightFlank = obsMaxX + 44;
        const leftCost = Math.abs(x0 - leftFlank) + Math.abs(x1 - leftFlank);
        const rightCost = Math.abs(x0 - rightFlank) + Math.abs(x1 - rightFlank);
        const flankX = leftCost <= rightCost ? leftFlank : rightFlank;
        const midY = (y0 + y1) / 2;
        c1x = flankX; c1y = (y0 + midY) / 2;
        c2x = flankX; c2y = (y1 + midY) / 2;
      } else {
        const topFlank = obsMinY - 44;
        const botFlank = obsMaxY + 44;
        const topCost = Math.abs(y0 - topFlank) + Math.abs(y1 - topFlank);
        const botCost = Math.abs(y0 - botFlank) + Math.abs(y1 - botFlank);
        const flankY = topCost <= botCost ? topFlank : botFlank;
        const midX = (x0 + x1) / 2;
        c1x = (x0 + midX) / 2; c1y = flankY;
        c2x = (x1 + midX) / 2; c2y = flankY;
      }
    }
  }

  const midX = Math.round(0.125 * x0 + 0.375 * c1x + 0.375 * c2x + 0.125 * x1);
  const midY = Math.round(0.125 * y0 + 0.375 * c1y + 0.375 * c2y + 0.125 * y1);
  const d = `M ${Math.round(x0)} ${Math.round(y0)} C ${Math.round(c1x)} ${Math.round(c1y)}, ${Math.round(c2x)} ${Math.round(c2y)}, ${Math.round(x1)} ${Math.round(y1)}`;
  return { d, midX, midY };
}

function computePresetBoxes(preset, master, workers, candNodes) {
  const boxes = new Map();
  const nodeW = 230, nodeH = 74;
  const cCardW = 192, cCardH = 62;

  if (preset === "horizontal") {
    // Candidats (gauche) <-- Maître (centre) --> Workers actifs (droite) : 0 croisement.
    if (master) boxes.set(master.machine_id, { x: -Math.round(nodeW / 2), y: -Math.round(nodeH / 2), w: nodeW, h: nodeH });
    const wGapY = 36;
    const wTotH = workers.length ? workers.length * nodeH + (workers.length - 1) * wGapY : 0;
    const wStartY = -Math.round(wTotH / 2);
    workers.forEach((m, i) => {
      boxes.set(m.machine_id, { x: 256, y: snapGrid(wStartY + i * (nodeH + wGapY)), w: nodeW, h: nodeH });
    });
    const cGapY = 20;
    const cTotH = candNodes.length ? candNodes.length * cCardH + (candNodes.length - 1) * cGapY : 0;
    const cStartY = -Math.round(cTotH / 2);
    candNodes.forEach((cn, i) => {
      boxes.set(cn.id, { x: -456, y: snapGrid(cStartY + i * (cCardH + cGapY)), w: cCardW, h: cCardH });
    });
    return boxes;
  }

  if (preset === "vertical") {
    // Maître (haut) -> Workers (milieu, couloir central aéré) -> Candidats (bas, liens routés sans recouvrement).
    if (master) boxes.set(master.machine_id, { x: -Math.round(nodeW / 2), y: -192, w: nodeW, h: nodeH });
    const wGapX = 56;
    const wTotW = workers.length ? workers.length * nodeW + (workers.length - 1) * wGapX : 0;
    const wStartX = -Math.round(wTotW / 2);
    workers.forEach((m, i) => {
      boxes.set(m.machine_id, { x: snapGrid(wStartX + i * (nodeW + wGapX)), y: -32, w: nodeW, h: nodeH });
    });
    const cGapX = 24;
    const cTotW = candNodes.length ? candNodes.length * cCardW + (candNodes.length - 1) * cGapX : 0;
    const cStartX = -Math.round(cTotW / 2);
    const cY = workers.length ? 136 : -16;
    candNodes.forEach((cn, i) => {
      boxes.set(cn.id, { x: snapGrid(cStartX + i * (cCardW + cGapX)), y: cY, w: cCardW, h: cCardH });
    });
    return boxes;
  }

  // Concentrique (par défaut) : Maître au centre, workers en anneau intérieur, candidats dans les secteurs libres.
  if (master) boxes.set(master.machine_id, { x: -Math.round(nodeW / 2), y: -Math.round(nodeH / 2), w: nodeW, h: nodeH });
  const wCount = workers.length;
  const wAngles = [];
  if (wCount === 1) {
    wAngles.push(0);
  } else if (wCount === 2) {
    wAngles.push(Math.PI, 0);
  } else {
    for (let i = 0; i < wCount; i++) {
      wAngles.push(-Math.PI / 2 + (2 * Math.PI * i) / wCount);
    }
  }
  const rxW = Math.max(328, 220 + wCount * 36);
  const ryW = Math.max(176, 132 + wCount * 22);
  workers.forEach((m, i) => {
    const a = wAngles[i];
    const cx = Math.cos(a) * rxW;
    const cy = Math.sin(a) * ryW;
    boxes.set(m.machine_id, { x: snapGrid(cx - nodeW / 2), y: snapGrid(cy - nodeH / 2), w: nodeW, h: nodeH });
  });

  const cCount = candNodes.length;
  const cAngles = [];
  if (wCount === 2 && cCount > 0) {
    // Secteurs haut et bas dégagés (workers à gauche/droite) : zéro croisement garanti.
    const topN = Math.ceil(cCount / 2);
    const botN = cCount - topN;
    const spreadArc = (n, startDeg, endDeg) => {
      if (n <= 0) return [];
      if (n === 1) return [((startDeg + endDeg) / 2) * Math.PI / 180];
      const out = [];
      for (let i = 0; i < n; i++) {
        const deg = startDeg + ((endDeg - startDeg) * i) / (n - 1);
        out.push(deg * Math.PI / 180);
      }
      return out;
    };
    cAngles.push(...spreadArc(topN, -132, -48), ...spreadArc(botN, 132, 48));
  } else {
    for (let j = 0; j < cCount; j++) {
      let a = -Math.PI / 2 + (2 * Math.PI * (j + 0.5)) / Math.max(1, cCount);
      for (const wa of wAngles) {
        const diff = Math.atan2(Math.sin(a - wa), Math.cos(a - wa));
        if (Math.abs(diff) < 0.28) a += diff >= 0 ? 0.3 : -0.3;
      }
      cAngles.push(a);
    }
  }
  const rxC = Math.max(416, rxW + 84);
  const ryC = Math.max(220, ryW + 44);
  candNodes.forEach((cn, j) => {
    const a = cAngles[j] ?? 0;
    const cx = Math.cos(a) * rxC;
    const cy = Math.sin(a) * ryC;
    boxes.set(cn.id, { x: snapGrid(cx - cCardW / 2), y: snapGrid(cy - cCardH / 2), w: cCardW, h: cCardH });
  });
  return boxes;
}

function computeFitViewport(boxes, viewW, viewH) {
  if (!boxes || boxes.size === 0 || viewW <= 0 || viewH <= 0) {
    return { x: Math.round(viewW / 2), y: Math.round(viewH / 2), zoom: 1 };
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const b of boxes.values()) {
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.w);
    maxY = Math.max(maxY, b.y + b.h);
  }
  const padX = 44;
  const padTop = 64;
  const padBot = 46;
  const availW = Math.max(160, viewW - padX * 2);
  const availH = Math.max(140, viewH - padTop - padBot);
  const contentW = Math.max(120, maxX - minX);
  const contentH = Math.max(120, maxY - minY);
  const zoom = clampZoom(Math.min(1.06, Math.min(availW / contentW, availH / contentH)));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return {
    x: Math.round((viewW / 2 - cx * zoom) * 10) / 10,
    y: Math.round((padTop + availH / 2 - cy * zoom) * 10) / 10,
    zoom: Math.round(zoom * 1000) / 1000,
  };
}

function renderFleetSvg(machines, candidates, selectedId, layer, lang, layoutState) {
  const master = machines.find((m) => m.is_master) || machines[0] || null;
  const workers = machines.filter((m) => !master || m.machine_id !== master.machine_id);
  const candNodes = [
    ...candidates.slice(0, 3).map((p) => ({ kind: "ts", id: `cand:${p.hostname}`, peer: p })),
    { kind: "custom", id: "cand:__custom__", peer: null },
  ];

  const preset = ["concentric", "horizontal", "vertical"].includes(layoutState?.preset)
    ? layoutState.preset
    : "concentric";
  const customPositions = (layoutState && layoutState.positions) || {};
  const boxes = computePresetBoxes(preset, master, workers, candNodes);
  let hasCustom = false;
  for (const [id, box] of boxes.entries()) {
    const saved = customPositions[id];
    if (saved && typeof saved.x === "number" && typeof saved.y === "number" && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
      box.x = Math.round(saved.x);
      box.y = Math.round(saved.y);
      hasCustom = true;
    }
  }

  const subLineFor = (m) => {
    if (layer === "disk") {
      if (m.disk && typeof m.disk.free_pct === "number") {
        return `${fmtGb(m.disk.free_bytes)} ${lang === "en" ? "free" : "libres"} (${m.disk.free_pct} %)`;
      }
      return lang === "en" ? "Disk: pending probe" : "Disque : sonde en attente";
    }
    if (layer === "tools") {
      const cli = m.clients || [];
      const inst = cli.filter((c) => c.installed).length;
      const out = cli.filter((c) => c.installed && c.update_status === "update_available").length;
      return out > 0
        ? `${inst} CLI · ${out} ${lang === "en" ? (out > 1 ? "updates" : "update") : "MàJ"}`
        : `${inst} CLI · ${lang === "en" ? "up to date" : "à jour"}`;
    }
    if (!m.reachable) return sshFailureShortLabel(m, lang);
    if (m.os === "Darwin" && m.macos_keychain_state === "locked") return lang === "en" ? "macOS Keychain locked" : "Trousseau macOS verrouillé";
    if (m.is_master) return lang === "en" ? "Master · Active" : "Maître · Actif";
    return m.worker_state === "running"
      ? (lang === "en" ? "Worker active" : "Worker actif")
      : (lang === "en" ? "Worker stopped" : "Worker inactif");
  };

  const dotColor = (m) => {
    if (!m.reachable) return "var(--err-solid)";
    if (layer === "disk" && m.disk && m.disk.low_disk) return "var(--err-solid)";
    if (layer === "tools" && (m.clients || []).some((c) => c.installed && c.update_status === "update_available")) return "var(--warn-solid)";
    if (m.os === "Darwin" && m.macos_keychain_state === "locked") return "var(--warn-solid)";
    if (!m.is_local && !m.is_master && m.worker_state !== "running") return "var(--warn-solid)";
    return "var(--ok-solid)";
  };

  const wires = [];
  const pills = [];
  const nodes = [];
  const edges = [];
  const masterId = master ? master.machine_id : null;
  const mBox = masterId ? boxes.get(masterId) : null;

  if (master && mBox) {
    const sel = selectedId === master.machine_id ? " is-selected" : "";
    const diskPct = master.disk ? Math.max(0, Math.min(100, 100 - master.disk.free_pct)) : 0;
    nodes.push(`<g class="svg-node${sel}" data-svg-node="${esc(master.machine_id)}" transform="translate(${mBox.x},${mBox.y})">
      <title>${lang === "en" ? "Click to inspect · Drag to move" : "Cliquer pour inspecter · Glisser pour déplacer"}</title>
      <rect class="node-box" width="${mBox.w}" height="${mBox.h}" rx="8" />
      <circle cx="16" cy="22" r="4.5" fill="${dotColor(master)}" />
      <text x="28" y="26" font-size="13" font-weight="650" fill="var(--text)">${esc(master.machine_id)}</text>
      <text x="${mBox.w - 12}" y="25" text-anchor="end" font-size="10.5" fill="var(--accent)" font-weight="600">${lang === "en" ? "MASTER" : "MAÎTRE"}</text>
      <text x="16" y="47" font-size="11.5" fill="var(--muted)">${esc(subLineFor(master))}</text>
      ${layer === "disk" && master.disk ? `<rect x="16" y="56" width="${mBox.w - 32}" height="5" rx="2.5" fill="var(--pill-bg)"/><rect x="16" y="56" width="${Math.round(((mBox.w - 32) * diskPct) / 100)}" height="5" rx="2.5" fill="${master.disk.low_disk ? "var(--err-solid)" : "var(--ok-solid)"}"/>` : `<text x="16" y="63" font-size="10.5" fill="var(--muted)">${esc(master.bridget_version || "")}</text>`}
    </g>`);
  }

  workers.forEach((m) => {
    const wBox = boxes.get(m.machine_id);
    const isSel = selectedId === m.machine_id;
    if (mBox && wBox) {
      const edgeId = `w:${m.machine_id}`;
      const geom = computeEdgeGeometry(mBox, wBox, boxes, masterId, m.machine_id);
      edges.push({ id: edgeId, src: masterId, dst: m.machine_id, hasPill: true });
      wires.push(`<path class="svg-wire${isSel ? " active" : ""}" data-svg-edge="${esc(edgeId)}" d="${geom.d}" />`);
      const portTxt = m.ssh_port ? `Port ${m.ssh_port}` : "SSH";
      const statusShort = m.reachable ? `${portTxt} · OK ↻` : `${portTxt} · KO ↻`;
      pills.push(`<g class="svg-pill-btn" data-svg-pill="${esc(edgeId)}" data-svg-retest="${esc(m.machine_id)}" transform="translate(${geom.midX - 44},${geom.midY - 10})">
        <rect width="88" height="20" rx="10" fill="var(--surface)" stroke="${m.reachable ? "var(--border-strong)" : "var(--err-border)"}" stroke-width="1"/>
        <text x="44" y="13.5" text-anchor="middle" font-size="10" font-weight="600" fill="${m.reachable ? "var(--text-2)" : "var(--err)"}">${esc(statusShort)}</text>
      </g>`);
    }

    const diskPct = m.disk ? Math.max(0, Math.min(100, 100 - m.disk.free_pct)) : 0;
    const tag = m.is_local ? "LOCAL" : (m.vault_configured ? (lang === "en" ? "VAULT" : "COFFRE") : "SSH");
    nodes.push(`<g class="svg-node${isSel ? " is-selected" : ""}" data-svg-node="${esc(m.machine_id)}" transform="translate(${wBox.x},${wBox.y})">
      <title>${lang === "en" ? "Click to inspect · Drag to move" : "Cliquer pour inspecter · Glisser pour déplacer"}</title>
      <rect class="node-box" width="${wBox.w}" height="${wBox.h}" rx="8" />
      <circle cx="16" cy="22" r="4.5" fill="${dotColor(m)}" />
      <text x="28" y="26" font-size="13" font-weight="650" fill="var(--text)">${esc(m.machine_id)}</text>
      <text x="${wBox.w - 12}" y="25" text-anchor="end" font-size="10" fill="var(--muted)" font-weight="600">${esc(tag)}</text>
      <text x="16" y="47" font-size="11.5" fill="var(--muted)">${esc(subLineFor(m))}</text>
      ${layer === "disk" && m.disk ? `<rect x="16" y="56" width="${wBox.w - 32}" height="5" rx="2.5" fill="var(--pill-bg)"/><rect x="16" y="56" width="${Math.round(((wBox.w - 32) * diskPct) / 100)}" height="5" rx="2.5" fill="${m.disk.low_disk ? "var(--err-solid)" : "var(--ok-solid)"}"/>` : `<text x="16" y="63" font-size="10.5" fill="var(--muted)">${esc(`${m.os || ""} ${m.arch || ""}`.trim())}</text>`}
    </g>`);
  });

  candNodes.forEach((cn) => {
    const cBox = boxes.get(cn.id);
    const isSel = selectedId === cn.id;
    if (mBox && cBox) {
      const edgeId = `c:${cn.id}`;
      const geom = computeEdgeGeometry(mBox, cBox, boxes, masterId, cn.id);
      edges.push({ id: edgeId, src: masterId, dst: cn.id, hasPill: false });
      wires.push(`<path class="svg-wire cand${isSel ? " active" : ""}" data-svg-edge="${esc(edgeId)}" d="${geom.d}" />`);
    }
    if (cn.kind === "custom") {
      const extraTs = Math.max(0, candidates.length - 3);
      const customSub = extraTs > 0
        ? (lang === "en" ? `IP, alias or +${extraTs} Tailscale` : `IP, alias ou +${extraTs} Tailscale`)
        : (lang === "en" ? "Manual IP or alias" : "IP, domaine ou alias");
      nodes.push(`<g class="svg-node is-cand${isSel ? " is-selected" : ""}" data-svg-node="${esc(cn.id)}" transform="translate(${cBox.x},${cBox.y})">
        <title>${lang === "en" ? "Click to connect · Drag to move" : "Cliquer pour raccorder · Glisser pour déplacer"}</title>
        <rect class="node-box" width="${cBox.w}" height="${cBox.h}" rx="8" />
        <text x="${cBox.w / 2}" y="28" text-anchor="middle" font-size="12.5" font-weight="650" fill="var(--accent)">+ ${lang === "en" ? "Other SSH server" : "Autre serveur SSH"}</text>
        <text x="${cBox.w / 2}" y="46" text-anchor="middle" font-size="11" fill="var(--muted)">${esc(customSub)}</text>
      </g>`);
    } else {
      const p = cn.peer;
      const ownerTag = p.is_self_owner ? (lang === "en" ? "Yours · Open bar" : "À vous · Open bar") : (lang === "en" ? "Shared · Vault" : "Tiers · Coffre");
      nodes.push(`<g class="svg-node is-cand${isSel ? " is-selected" : ""}" data-svg-node="${esc(cn.id)}" transform="translate(${cBox.x},${cBox.y})">
        <title>${lang === "en" ? "Not yet linked to Bridget · Click to connect" : "Non relié à Bridget · Cliquer pour raccorder"}</title>
        <rect class="node-box" width="${cBox.w}" height="${cBox.h}" rx="8" />
        <circle cx="14" cy="21" r="4" fill="var(--muted)" fill-opacity="0.65" />
        <text x="24" y="25" font-size="12" font-weight="650" fill="var(--text)">${esc(p.hostname)}</text>
        <text x="14" y="42" font-size="10.5" fill="var(--muted)">${esc(p.ipv4 || "")}</text>
        <text x="14" y="55" font-size="10" fill="var(--accent)" font-weight="600">${esc(ownerTag)}</text>
      </g>`);
    }
  });

  const hasOffline = machines.some((m) => !m.reachable);
  const canvasHeight = Math.max(300, Math.min(1000, Math.round(layoutState?.canvas_height || 460)));
  const svgInner = `<svg class="fleet-svg" id="fleetTopoSvg" width="100%" height="${canvasHeight}" role="img" aria-label="${lang === "en" ? "Fleet topology map" : "Carte de la flotte Bridget"}">
      <rect class="fleet-pan-bg" id="fleetPanBg" x="0" y="0" width="100%" height="100%" />
      <g id="fleetViewport" transform="translate(460,230) scale(1)">
        <g data-svg-layer="wires">${wires.join("")}</g>
        <g data-svg-layer="nodes">${nodes.join("")}</g>
        <g data-svg-layer="pills">${pills.join("")}</g>
      </g>
    </svg>
    <div class="fleet-legend" aria-hidden="true">
      <span class="fleet-legend-item"><span class="fleet-legend-dot ok"></span>${lang === "en" ? "Online" : "En ligne"}</span>
      <span class="fleet-legend-item"><span class="fleet-legend-dot warn"></span>${lang === "en" ? "Attention" : "Alerte"}</span>
      ${hasOffline ? `<span class="fleet-legend-item"><span class="fleet-legend-dot err"></span>${lang === "en" ? "Offline" : "Hors ligne"}</span>` : ""}
      <span class="fleet-legend-item"><span class="fleet-legend-dot unlinked"></span>${lang === "en" ? "Not linked" : "Non relié"}</span>
    </div>
    <div class="fleet-hud-zoom">
      <button type="button" class="fleet-hud-btn" id="fleetZoomOutBtn" title="${lang === "en" ? "Zoom out" : "Dézoomer"}" aria-label="${lang === "en" ? "Zoom out" : "Dézoomer"}">−</button>
      <button type="button" class="fleet-hud-btn fleet-hud-pct" id="fleetZoomPctBtn" title="${lang === "en" ? "Reset zoom to 100%" : "Zoom 100 %"}">100 %</button>
      <button type="button" class="fleet-hud-btn" id="fleetZoomInBtn" title="${lang === "en" ? "Zoom in" : "Zoomer"}" aria-label="${lang === "en" ? "Zoom in" : "Zoomer"}">+</button>
      <button type="button" class="fleet-hud-btn" id="fleetFitBtn" title="${lang === "en" ? "Fit all servers in view" : "Recadrer tous les serveurs"}" aria-label="${lang === "en" ? "Fit all servers in view" : "Recadrer tous les serveurs"}">⊡</button>
    </div>`;
  return { svgInner, layout: { boxes, edges, preset, hasCustom, canvasHeight } };
}

function sshFailureShortLabel(m, lang) {
  switch (m.ssh_error_kind) {
    case "auth_denied":
      return lang === "en" ? "SSH auth denied" : "Accès SSH refusé";
    case "port_refused":
      return lang === "en" ? "SSH port closed" : "Port SSH fermé";
    case "timeout":
      return lang === "en" ? "SSH timeout" : "Délai SSH dépassé";
    case "host_key":
      return lang === "en" ? "SSH host key changed" : "Clé d'hôte SSH modifiée";
    case "dns_error":
      return lang === "en" ? "Host not found" : "Adresse introuvable";
    default:
      return lang === "en" ? "Offline (SSH)" : "Hors ligne (SSH)";
  }
}

function renderSshDiagPanel(m, localPubkey, lang, takePrimary) {
  if (m.is_local || m.reachable) return "";
  const host = m.ssh_hostname || m.machine_id;
  const user = m.ssh_user || "";
  const port = m.ssh_port || 22;
  const target = user ? `${user}@${host}` : host;
  const copyIdCmd = user ? `ssh-copy-id -p ${port} ${user}@${host}` : `ssh-copy-id -p ${port} <utilisateur>@${host}`;
  let title, desc;
  switch (m.ssh_error_kind) {
    case "auth_denied":
      title = lang === "en"
        ? `SSH authentication denied for ${target}`
        : `Accès SSH refusé pour ${target}`;
      desc = lang === "en"
        ? `The server answers on port ${port}, but rejected user "${user || "?"}" or your local SSH key. Check the SSH username or authorize your public key on this server.`
        : `Le serveur répond bien sur le port ${port}, mais refuse l'utilisateur « ${user || "?"} » ou votre clé SSH locale. Vérifiez le nom d'utilisateur SSH ou autorisez votre clé publique sur ce serveur.`;
      break;
    case "port_refused":
      title = lang === "en" ? `SSH port ${port} refused on ${host}` : `Port SSH ${port} refusé sur ${host}`;
      desc = lang === "en"
        ? "SSH is either listening on another port (e.g. 2222) or the SSH service is stopped on the server."
        : "Le service SSH écoute sur un autre port (ex. 2222) ou est arrêté sur cette machine.";
      break;
    case "timeout":
      title = lang === "en" ? `Server ${host} unreachable (timeout)` : `Serveur ${host} injoignable (délai dépassé)`;
      desc = lang === "en"
        ? "Check that the machine is powered on, connected to Tailscale, and that no firewall blocks SSH."
        : "Vérifiez que la machine est allumée, connectée à Tailscale, et qu'aucun pare-feu ne bloque le port SSH.";
      break;
    case "host_key":
      title = lang === "en" ? `SSH host key changed for ${host}` : `Clé d'hôte SSH modifiée pour ${host}`;
      desc = lang === "en"
        ? "The server's SSH fingerprint changed (reinstall or IP reuse). Remove the old line in ~/.ssh/known_hosts before reconnecting."
        : "L'empreinte SSH du serveur a changé. Retirez l'ancienne entrée dans ~/.ssh/known_hosts puis retestez.";
      break;
    default:
      title = lang === "en" ? `Cannot connect to ${target} over SSH` : `Connexion SSH impossible vers ${target}`;
      desc = lang === "en"
        ? "Check the SSH username, address, port and authorized SSH key."
        : "Vérifiez l'utilisateur SSH, l'adresse, le port et la clé SSH autorisée sur le serveur.";
      break;
  }
  const rawHtml = m.ssh_error ? `<div class="ssh-diag-raw">${esc(m.ssh_error)}</div>` : "";
  const pubBtn = localPubkey
    ? `<button class="btn sm" type="button" data-copy-text="${esc(localPubkey)}" data-copy-label="${lang === "en" ? "Local SSH public key copied." : "Clé publique SSH locale copiée."}">${lang === "en" ? "Copy my SSH public key" : "Copier ma clé publique SSH"}</button>`
    : "";
  const copyIdBtn = `<button class="btn sm" type="button" data-copy-text="${esc(copyIdCmd)}" data-copy-label="${lang === "en" ? "ssh-copy-id command copied." : "Commande ssh-copy-id copiée."}">${lang === "en" ? "Copy ssh-copy-id" : "Copier ssh-copy-id"}</button>`;
  const priCls = takePrimary ? takePrimary() : " primary";
  return `<div class="ssh-diag-box" id="activeSshDiagBox">
    ${bandeauBlocageHtml({ titre: title, motif: desc, bloquant: true })}
    ${rawHtml}
    <div class="ssh-diag-actions">
      <button class="btn${priCls} sm" type="button" data-edit-ssh="${esc(m.machine_id)}">${lang === "en" ? "Edit SSH user / port" : "Modifier utilisateur / port SSH"}</button>
      ${pubBtn}
      ${copyIdBtn}
      <button class="btn sm" type="button" data-retest-ssh="${esc(m.machine_id)}">↻ ${lang === "en" ? "Retest SSH" : "Retester SSH"}</button>
    </div>
  </div>`;
}

function renderActiveMachineDock(m, lang, localPubkey, takePrimary) {
  const disk = m.disk;
  const diskFree = disk ? fmtGb(disk.free_bytes) : "-";
  const diskTot = disk ? fmtGb(disk.total_bytes) : "";
  const diskPct = disk ? disk.free_pct : null;
  const usedPct = diskPct !== null ? Math.max(0, Math.min(100, 100 - diskPct)) : 0;
  const diskCls = disk && disk.low_disk ? "err" : (diskPct !== null && diskPct < 25 ? "warn" : "");

  const sshDiagHtml = renderSshDiagPanel(m, localPubkey, lang, takePrimary);

  const machineOutdated = m.reachable
    ? (m.clients || []).filter((c) => c.installed && c.update_status === "update_available")
    : [];
  const machineUpdateBtn = machineOutdated.length > 0
    ? `<button class="btn${takePrimary()} sm" type="button" data-batch-machine="${esc(m.machine_id)}">${lang === "en" ? "Update" : "Mettre à jour"} (${machineOutdated.length})</button>`
    : "";
  const installWorkerBtn = !m.is_local && m.in_federation && m.reachable && m.worker_state !== "running"
    ? `<button class="btn${takePrimary()} sm" type="button" data-install-worker="${esc(m.machine_id)}">${lang === "en" ? "Install / start worker" : "Installer / démarrer worker"}</button>`
    : "";
  const sshBtn = !m.is_local ? `<button class="btn sm" type="button" data-edit-ssh="${esc(m.machine_id)}">SSH</button>` : "";
  const removeBtn = !m.is_local && !m.is_master
    ? `<button class="btn danger sm" type="button" data-remove-m="${esc(m.machine_id)}">${m.in_federation ? (lang === "en" ? "Remove" : "Retirer") : (lang === "en" ? "Delete" : "Supprimer")}</button>`
    : "";
  const modeBadge = m.deployment_mode_label ? `<span class="badge guarded">${esc(m.deployment_mode_label)}</span>` : "";

  const vaultBar = m.vault_configured
    ? `<div class="vault-bar">
        <div><strong>${lang === "en" ? "Encrypted vault" : "Coffre chiffré"}</strong> · <span class="mono">${esc((m.vault_paths && m.vault_paths.skills_ram) || "/dev/shm")}</span></div>
        <div class="vault-bar-actions">
          <button class="btn sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="status">${lang === "en" ? "Status" : "État"}</button>
          <button class="btn sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="unlock">${lang === "en" ? "Unlock" : "Déverrouiller"}</button>
          <button class="btn sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="sync_skills">Sync skills RAM</button>
          <button class="btn danger sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="lock">${lang === "en" ? "Lock" : "Verrouiller"}</button>
        </div>
      </div>`
    : "";

  let macNote = "";
  if (!m.is_local && m.reachable && m.os === "Darwin") {
    if (m.macos_keychain_state === "locked") {
      macNote = `<div class="macos-note"><strong>${lang === "en" ? "Remote macOS · Keychain locked" : "macOS distant · Trousseau verrouillé"}</strong>${lang === "en" ? "macOS locks its keychain for each remote connection, blocking Claude Code and Cursor CLI. Use the unlock button below." : "macOS verrouille son trousseau à chaque connexion à distance, ce qui bloque Claude Code et Cursor CLI. Utilisez le bouton ci-dessous pour le déverrouiller."}</div>`;
    } else if (m.macos_keychain_state === "autolock_enabled") {
      macNote = `<div class="macos-note"><strong>${lang === "en" ? "Remote macOS · Auto-lock active" : "macOS distant · Verrouillage auto actif"}</strong>${lang === "en" ? "Keychain is unlocked now, but will lock again on sleep." : "Le trousseau est ouvert mais macOS le reverrouillera en veille."}</div>`;
    }
  }
  const repairs = (m.suggested_repairs || []).map((r, idx) => {
    const wantsPri = r.action === "configure_ssh" || r.action === "macos_keychain_unlock_guide" || r.action === "macos_keychain_no_autolock";
    return `<button class="btn sm${wantsPri ? takePrimary() : ""}" type="button" data-repair-m="${esc(m.machine_id)}" data-repair-idx="${idx}">${esc(r.label)}</button>`;
  }).join("");

  const cliRows = (m.clients || []).map((c) => {
    let st, detail, actionBtn;
    if (!c.installed) {
      st = pastilleEtatHtml({ statut: "inactif", libelleOverride: lang === "en" ? "Absent" : "Non installé" });
      detail = c.install_summary || "";
      actionBtn = m.reachable ? `<button class="btn sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="install">${lang === "en" ? "Install" : "Installer"}</button>` : `<span class="row-sub">-</span>`;
    } else if (c.update_status === "update_available") {
      st = pastilleEtatHtml({ statut: "mise_a_jour", libelleOverride: lang === "en" ? "Update ready" : "MàJ prête" });
      detail = `${c.version || "?"} -> ${c.latest_version}`;
      actionBtn = m.reachable ? `<button class="btn${takePrimary()} sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="update">${lang === "en" ? "Update" : "Mettre à jour"}</button>` : `<span class="row-sub">-</span>`;
    } else if (c.update_status === "up_to_date") {
      st = pastilleEtatHtml({ statut: "a_jour", libelleOverride: lang === "en" ? "Up to date" : "Conforme" });
      detail = `${c.version || ""}${c.path ? ` · ${c.path}` : ""}`;
      actionBtn = m.reachable ? `<button class="btn subtle sm" type="button" aria-label="${lang === "en" ? `Reinstall ${c.label}` : `Vérifier ou mettre à jour ${c.label}`}" title="${lang === "en" ? `Reinstall ${c.label}` : `Vérifier ou mettre à jour ${c.label}`}" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="update">↻</button>` : "";
    } else {
      st = pastilleEtatHtml({ statut: "connecte", libelleOverride: lang === "en" ? "Installed" : "Installé" });
      detail = `${c.version || ""}${c.path ? ` · ${c.path}` : ""}`;
      actionBtn = m.reachable ? `<button class="btn subtle sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="update">${lang === "en" ? "Check" : "Vérifier"}</button>` : "";
    }
    return `<div class="row">
      <div class="row-label v-label-inline">${vendorLogoSvg(c.id, 15)}<span>${esc(c.label)}</span></div>
      <div class="row-detail u-span-2" title="${esc(detail)}">${esc(detail)}</div>
      <div>${st}</div>
      <div class="row-actions">${actionBtn}</div>
    </div>`;
  }).join("");

  const workerPill = pastilleEtatHtml({
    statut: m.is_local || m.worker_state === "running" ? "en_ligne" : "attention",
    libelleOverride: m.is_local ? "Local" : (m.worker_state === "running" ? "Worker actif" : "Worker arrêté"),
  });

  return `<section class="dock-panel">
    <div class="dock-head">
      <div class="dock-title">
        <span class="dot ${m.reachable ? "ok" : "err"}"></span>
        <h3>${esc(m.machine_id)}</h3>
        <span class="pill">${esc(`${m.os || "?"} ${m.arch || ""}`.trim())}</span>
        ${modeBadge}
        ${workerPill}
      </div>
      <div class="badges">${machineUpdateBtn}${installWorkerBtn}${sshBtn}${removeBtn}</div>
    </div>
    ${sshDiagHtml}
    <div class="dock-grid">
      <div class="dock-kv">
        <span class="dock-kv-label">${lang === "en" ? "Disk space" : "Espace disque"}</span>
        <strong>${disk ? `${diskFree} ${lang === "en" ? "free" : "libres"} / ${diskTot} (${diskPct} %)` : (lang === "en" ? "Not measured" : "Non mesuré")}</strong>
        ${disk ? `<div class="disk-bar ${diskCls}"><span class="${pctWidthCls(usedPct)}"></span></div>` : ""}
      </div>
      <div class="dock-kv">
        <span class="dock-kv-label">Bridget</span>
        <strong class="mono">${esc(m.bridget_version || "-")}</strong>
        <span class="row-sub">${m.ssh_hostname ? `${esc(m.ssh_user || "?")}@${esc(m.ssh_hostname)}:${esc(m.ssh_port || 22)}` : (lang === "en" ? "Local host" : "Hôte local")}</span>
      </div>
      <div class="dock-kv">
        <span class="dock-kv-label">${lang === "en" ? "Access security" : "Sécurité d'accès"}</span>
        <strong>${m.vault_configured ? (lang === "en" ? "Isolated + Encrypted vault" : "Espace séparé + Coffre chiffré") : (lang === "en" ? "Direct access (open bar)" : "Accès direct (open bar)")}</strong>
        <span class="row-sub">${m.is_master ? (lang === "en" ? "Master coordinator" : "Coordinateur maître") : (lang === "en" ? "Federated worker" : "Machine worker fédérée")}</span>
      </div>
    </div>
    ${vaultBar}
    ${macNote}
    ${repairs ? `<div class="repair-bar">${repairs}</div>` : ""}
    <div class="table-card">${cliRows}</div>
  </section>`;
}

function renderEnrollmentDock(selectedId, candidates, lang) {
  const isCustom = selectedId === "cand:__custom__";
  const hostKey = isCustom ? "" : selectedId.slice(5);
  const peer = candidates.find((p) => p.hostname === hostKey) || null;
  const isOwn = peer ? Boolean(peer.is_self_owner) : false;
  const defProt = isOwn ? "standard" : "encrypted";

  return `<section class="dock-panel" id="inlineEnrollDock">
    <div class="dock-head">
      <div class="dock-title">
        <h3>${peer ? `${lang === "en" ? "Connect" : "Raccorder"} ${esc(peer.hostname)}` : (lang === "en" ? "Connect a new SSH server" : "Raccorder un nouveau serveur SSH")}</h3>
        <span class="pill ${isOwn ? "ok" : "lag"}">${peer ? (isOwn ? (lang === "en" ? "Your machine · Direct access" : "Votre machine · Accès direct (open bar)") : (lang === "en" ? "Shared server · Isolated + Vault" : "Serveur tiers · Espace séparé + Coffre")) : "SSH"}</span>
      </div>
      <button class="btn sm" type="button" id="enrollOpenModalBtn">${lang === "en" ? "Advanced assistant..." : "Assistant complet..."}</button>
    </div>
    <div class="field-grid-3">
      <div class="field"><label for="inlSrvId">${lang === "en" ? "Server name *" : "Nom du serveur *"}</label><input id="inlSrvId" type="text" value="${esc(peer ? peer.hostname : "")}" placeholder="ex. gpu-lab" /></div>
      <div class="field"><label for="inlSrvHost">${lang === "en" ? "IP or address *" : "Adresse IP ou domaine *"}</label><input id="inlSrvHost" type="text" value="${esc(peer ? peer.ipv4 : "")}" placeholder="ex. 100.x.y.z" /></div>
      <div class="field"><label for="inlSrvPort">Port SSH</label><input id="inlSrvPort" type="number" value="" placeholder="Auto 22" min="1" max="65535" /></div>
    </div>
    <div class="field-grid-2">
      <div class="field"><label for="inlSrvUser">${lang === "en" ? "SSH user * (required)" : "Utilisateur SSH * (obligatoire)"}</label><input id="inlSrvUser" type="text" value="" placeholder="${lang === "en" ? "e.g. ubuntu, francois" : "ex. francois, ubuntu"}" required autocomplete="off" /></div>
      <div class="field">
        <label for="inlSrvSecurity">${lang === "en" ? "Security mode (auto-adapted)" : "Niveau de sécurité (adapté automatiquement)"}</label>
        <select id="inlSrvSecurity">
          <option value="standard"${defProt === "standard" ? " selected" : ""}>${lang === "en" ? "Direct access (open bar - your machine)" : "Accès direct (open bar - votre machine)"}</option>
          <option value="encrypted"${defProt === "encrypted" ? " selected" : ""}>${lang === "en" ? "Isolated space + Encrypted RAM vault (shared server)" : "Espace séparé + Coffre chiffré en RAM (serveur partagé)"}</option>
        </select>
      </div>
    </div>
    <div id="inlPreflightBox" class="preflight-box hidden"></div>
    <div class="form-actions-row">
      <button class="btn" type="button" id="inlTestConnBtn">${lang === "en" ? "Test connection" : "Tester la connexion"}</button>
      <button class="btn primary" type="button" id="inlEnrollApplyBtn">${lang === "en" ? "Preview & connect server" : "Vérifier et raccorder ce serveur"}</button>
      <span id="inlEnrollMsg" class="row-sub"></span>
    </div>
  </section>`;
}

export function renderMachinesView(ctx) {
  const {
    data, tsPeersData, instanceSettings, selectedId, layer, lang, fleetLayout, fleetFullscreen,
    onSelectNode, onSetLayer, onSaveLayout, onResetLayout, onToggleFullscreen,
    onAddSsh, onAddServer, onEditSsh, onRepair, onCopyText,
    onDeployClient, onBatchUpdate, onRemoveMachine, onReloadRegistry,
    onVaultAction, onInstallWorker, onInlinePreflight, onInlineEnroll, onRefreshMachines,
  } = ctx;
  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");

  if (!data) {
    root.innerHTML = `<div class="empty-box">${lang === "en" ? "Scanning fleet machines, disks and CLI tools..." : "Sonde des machines, espaces disques et outils CLI en cours..."}</div>`;
    return;
  }

  const machines = data.machines || [];
  const online = machines.filter((m) => m.reachable).length;
  const peersAll = (tsPeersData && tsPeersData.peers) || [];
  const candidates = peersAll.filter((p) => !p.already_in_federation);

  const outdatedAll = [];
  const installedAll = [];
  const byClient = new Map();
  for (const m of machines) {
    if (!m.reachable) continue;
    for (const c of (m.clients || [])) {
      if (!c.installed) continue;
      const entry = { machine: m, client: c };
      installedAll.push(entry);
      if (!byClient.has(c.id)) byClient.set(c.id, { id: c.id, label: c.label, items: [], outdated: 0 });
      const grp = byClient.get(c.id);
      grp.items.push(entry);
      if (c.update_status === "update_available") { outdatedAll.push(entry); grp.outdated += 1; }
    }
  }

  const activeLayer = layer || "health";
  const effectiveSel = selectedId || (machines[0] && machines[0].machine_id) || "cand:__custom__";
  const selectedMachine = machines.find((m) => m.machine_id === effectiveSel) || null;

  const layers = [
    ["health", lang === "en" ? "Health" : "Santé"],
    ["disk", lang === "en" ? "Disk" : "Disque"],
    ["tools", lang === "en" ? "Tools" : "Outils"],
  ];

  const layoutObj = fleetLayout || { preset: "concentric", positions: {}, viewport: null, canvas_height: 460 };
  const presets = [
    ["concentric", lang === "en" ? "Concentric" : "Concentrique", "◎"],
    ["horizontal", lang === "en" ? "Horizontal" : "Horizontal", "⇄"],
    ["vertical", lang === "en" ? "Vertical" : "Vertical", "⇅"],
  ];

  let hasPrimaryOnScreen = false;
  const takePrimary = () => {
    if (hasPrimaryOnScreen) return "";
    hasPrimaryOnScreen = true;
    return " primary";
  };

  const svgResult = renderFleetSvg(machines, candidates, effectiveSel, activeLayer, lang, layoutObj);
  const activePreset = svgResult.layout.preset;
  const activePresetMeta = presets.find(([id]) => id === activePreset) || presets[0];
  const topoHtml = `<section class="topo-card${fleetFullscreen ? " is-fullscreen" : ""}" id="fleetTopoCard">
    <div class="fleet-canvas-shell" id="fleetCanvasShell">
      <div class="fleet-overlay-top">
        <div class="topo-title-grp">
          <h2>${lang === "en" ? "Fleet & Servers" : "Flotte & Serveurs"}</h2>
        </div>
        <div class="topo-controls">
          <div class="fleet-combo" id="fleetPresetCombo">
            <button type="button" class="fleet-combo-btn" id="fleetPresetComboBtn" aria-haspopup="listbox" aria-expanded="false">
              <span>${activePresetMeta[2]}</span>
              <span>${esc(activePresetMeta[1])}</span>
              <span class="fleet-combo-chev" aria-hidden="true">▾</span>
            </button>
            <div class="fleet-combo-menu" role="listbox" aria-label="${lang === "en" ? "Map layout" : "Disposition de la carte"}">
              ${presets.map(([id, lbl, ico]) => `<button type="button" role="option" aria-selected="${activePreset === id ? "true" : "false"}" class="fleet-combo-item${activePreset === id ? " active" : ""}" data-fleet-preset="${id}"><span class="fleet-combo-item-l"><span>${ico}</span><span>${esc(lbl)}</span></span>${activePreset === id ? "<span>✓</span>" : ""}</button>`).join("")}
            </div>
          </div>
          <div class="layer-bar" role="tablist">
            ${layers.map(([id, lbl]) => `<button type="button" class="layer-btn${activeLayer === id ? " active" : ""}" data-fleet-layer="${id}">${esc(lbl)}</button>`).join("")}
          </div>
          ${svgResult.layout.hasCustom ? `<button type="button" class="fleet-float-btn" id="resetFleetLayoutBtn" title="${lang === "en" ? "Reset cards to active layout" : "Replacer les cartes selon la disposition active"}">↺ ${lang === "en" ? "Reset" : "Réinitialiser"}</button>` : ""}
          <button type="button" class="fleet-float-btn" id="fleetExpandBtn" title="${fleetFullscreen ? (lang === "en" ? "Exit fullscreen (Esc)" : "Réduire (Échap)") : (lang === "en" ? "Expand map" : "Agrandir la carte")}">${fleetFullscreen ? (lang === "en" ? "✕ Exit" : "✕ Réduire") : (lang === "en" ? "⤢ Expand" : "⤢ Agrandir")}</button>
        </div>
      </div>
      ${svgResult.svgInner}
    </div>
    <div class="fleet-resize-handle" id="fleetResizeHandle" title="${lang === "en" ? "Drag vertically to resize map" : "Glisser verticalement pour agrandir ou réduire la carte"}"></div>
  </section>`;

  const batchOutdatedPrimary = (selectedMachine && selectedMachine.reachable && outdatedAll.length > 0)
    ? takePrimary()
    : "";

  const dockHtml = selectedMachine
    ? renderActiveMachineDock(selectedMachine, lang, data.local_ssh_pubkey || null, takePrimary)
    : (() => { hasPrimaryOnScreen = true; return renderEnrollmentDock(effectiveSel, candidates, lang); })();

  const clientPills = [...byClient.values()].map((g) =>
    `<button class="btn sm subtle" type="button" data-batch-client="${esc(g.id)}">${vendorLogoSvg(g.id, 13)}<span>${esc(g.label)} (${g.items.length}${g.outdated > 0 ? ` · ${g.outdated} MàJ` : ""})</span></button>`
  ).join("");

  const batchBar = `<div class="batch-bar">
    <div class="batch-bar-meta">${outdatedAll.length > 0
      ? `<strong>${outdatedAll.length} ${lang === "en" ? (outdatedAll.length > 1 ? "CLI updates ready" : "CLI update ready") : (outdatedAll.length > 1 ? "mises à jour CLI prêtes" : "mise à jour CLI prête")}</strong> ${lang === "en" ? "across online machines." : "sur les machines joignables."}`
      : (lang === "en" ? "All verifiable CLI tools are up to date." : "Tous les outils CLI vérifiables sont à jour.")}</div>
    <div class="batch-bar-actions">
      <button class="btn sm" type="button" id="reloadRegistryBtn" title="Recharger agents.json à chaud">↻ ${lang === "en" ? "Hot-reload registry" : "Recharger registre"}</button>
      ${outdatedAll.length > 0 ? `<button class="btn${batchOutdatedPrimary} sm" type="button" id="batchUpdateOutdatedBtn">${lang === "en" ? "Update all" : "Tout mettre à jour"} (${outdatedAll.length})</button>` : ""}
      ${installedAll.length > 0 ? `<button class="btn sm" type="button" id="batchUpdateAllInstalledBtn">${lang === "en" ? "Check all CLIs" : "Tout vérifier"} (${installedAll.length})</button>` : ""}
    </div>
    ${clientPills ? `<div class="batch-client-pills">${clientPills}</div>` : ""}
  </div>`;

  const tableRows = machines.map((m) => {
    const out = (m.clients || []).filter((c) => c.installed && c.update_status === "update_available").length;
    const inst = (m.clients || []).filter((c) => c.installed).length;
    const diskCell = m.disk
      ? `<span class="${m.disk.low_disk ? "u-err" : (m.disk.free_pct < 25 ? "u-warn" : "u-ok")}">${esc(fmtGb(m.disk.free_bytes))} (${m.disk.free_pct} %)</span>`
      : `<span class="u-muted">-</span>`;
    const rowStatePill = m.reachable
      ? pastilleEtatHtml({ statut: "en_ligne", libelleOverride: lang === "en" ? "Online" : "En ligne" })
      : pastilleEtatHtml({
          statut: "hors_ligne",
          libelleOverride: lang === "en" ? "Offline" : "Hors ligne",
          faits: {
            motif: sshFailureShortLabel(m, lang),
            actionDeblocage: "Vérifier l'accès SSH de cette machine.",
          },
        });
    return `<tr class="clickable${m.machine_id === effectiveSel ? " is-row-sel" : ""}" data-tbl-node="${esc(m.machine_id)}">
      <td><span class="dot ${m.reachable ? "ok" : "err"} u-mr-7"></span>${renderEntityBadge("machine", m.machine_id, instanceSettings)}</td>
      <td>${m.is_master ? (lang === "en" ? "Master" : "Maître") : (m.is_local ? "Local" : "Worker")} · <span class="u-muted">${esc(m.os || "-")}</span></td>
      <td>${diskCell}</td>
      <td>${inst} CLI${out > 0 ? ` · <span class="u-warn">${out} MàJ</span>` : ""}</td>
      <td class="u-text-right">${rowStatePill}</td>
    </tr>`;
  }).join("");

  const tableHtml = `<section class="fleet-table-card">
    <table class="fleet-table">
      <thead><tr><th>Machine</th><th>${lang === "en" ? "Role" : "Rôle"}</th><th>${lang === "en" ? "Free disk" : "Disque libre"}</th><th>CLI</th><th class="u-text-right">${lang === "en" ? "Status" : "État"}</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table>
  </section>`;

  root.innerHTML = topoHtml + dockHtml + batchBar + tableHtml;

  const byId = new Map(machines.map((m) => [m.machine_id, m]));
  for (const b of root.querySelectorAll("[data-fleet-layer]")) {
    b.onclick = () => onSetLayer && onSetLayer(b.getAttribute("data-fleet-layer"));
  }
  const presetCombo = document.getElementById("fleetPresetCombo");
  const presetComboBtn = document.getElementById("fleetPresetComboBtn");
  const closeCombo = () => {
    if (!presetCombo) return;
    presetCombo.classList.remove("is-open");
    if (presetComboBtn) presetComboBtn.setAttribute("aria-expanded", "false");
  };
  if (presetCombo && presetComboBtn) {
    presetComboBtn.onclick = (ev) => {
      ev.stopPropagation();
      const open = presetCombo.classList.toggle("is-open");
      presetComboBtn.setAttribute("aria-expanded", String(open));
    };
    const onDocClick = (ev) => {
      if (!presetCombo.isConnected) { document.removeEventListener("click", onDocClick); return; }
      if (!presetCombo.contains(ev.target)) closeCombo();
    };
    document.addEventListener("click", onDocClick);
  }
  for (const b of root.querySelectorAll("[data-fleet-preset]")) {
    b.onclick = (ev) => {
      ev.stopPropagation();
      closeCombo();
      const preset = b.getAttribute("data-fleet-preset");
      if (preset && onResetLayout) onResetLayout(preset);
    };
  }
  const resetLayoutBtn = document.getElementById("resetFleetLayoutBtn");
  if (resetLayoutBtn && onResetLayout) resetLayoutBtn.onclick = () => onResetLayout();
  const expandBtn = document.getElementById("fleetExpandBtn");
  if (expandBtn && onToggleFullscreen) expandBtn.onclick = () => onToggleFullscreen();
  if (fleetEscHandler) {
    window.removeEventListener("keydown", fleetEscHandler);
    fleetEscHandler = null;
  }
  if (fleetFullscreen && onToggleFullscreen) {
    fleetEscHandler = (ev) => {
      if (ev.key === "Escape") onToggleFullscreen();
    };
    window.addEventListener("keydown", fleetEscHandler);
  }

  const topoSvg = document.getElementById("fleetTopoSvg");
  const viewportG = document.getElementById("fleetViewport");
  const canvasShell = document.getElementById("fleetCanvasShell");
  const zoomPctBtn = document.getElementById("fleetZoomPctBtn");

  if (topoSvg && viewportG) {
    const { boxes, edges } = svgResult.layout;
    const nodesLayer = viewportG.querySelector('[data-svg-layer="nodes"]');
    const edgeEls = new Map();
    for (const p of viewportG.querySelectorAll("[data-svg-edge]")) {
      edgeEls.set(p.getAttribute("data-svg-edge"), p);
    }
    const pillEls = new Map();
    for (const g of viewportG.querySelectorAll("[data-svg-pill]")) {
      pillEls.set(g.getAttribute("data-svg-pill"), g);
    }

    const svgDims = () => {
      const r = topoSvg.getBoundingClientRect();
      return { w: Math.max(320, r.width || 900), h: Math.max(260, r.height || svgResult.layout.canvasHeight) };
    };

    const vp = (!fleetFullscreen && layoutObj.viewport && Number.isFinite(layoutObj.viewport.x) && Number.isFinite(layoutObj.viewport.y) && Number.isFinite(layoutObj.viewport.zoom))
      ? { x: layoutObj.viewport.x, y: layoutObj.viewport.y, zoom: clampZoom(layoutObj.viewport.zoom) }
      : computeFitViewport(boxes, svgDims().w, svgDims().h);

    const applyViewport = () => {
      viewportG.setAttribute("transform", `translate(${vp.x},${vp.y}) scale(${vp.zoom})`);
      if (zoomPctBtn) {
        zoomPctBtn.textContent = `${Math.round(vp.zoom * 100)} %`;
      }
    };
    applyViewport();

    const saveViewport = (debounceMs = 250) => {
      if (fleetFullscreen || !onSaveLayout) return;
      onSaveLayout({ viewport: { x: Math.round(vp.x * 10) / 10, y: Math.round(vp.y * 10) / 10, zoom: Math.round(vp.zoom * 1000) / 1000 } }, { rerender: false, debounceMs });
    };

    const zoomAroundClient = (newZoom, clientX, clientY, debounceMs = 250) => {
      const clamped = clampZoom(newZoom);
      if (Math.abs(clamped - vp.zoom) < 0.0005) return;
      const rect = topoSvg.getBoundingClientRect();
      const px = clientX - rect.left;
      const py = clientY - rect.top;
      const worldX = (px - vp.x) / vp.zoom;
      const worldY = (py - vp.y) / vp.zoom;
      vp.zoom = clamped;
      vp.x = px - worldX * vp.zoom;
      vp.y = py - worldY * vp.zoom;
      applyViewport();
      saveViewport(debounceMs);
    };

    const fitView = (persist = true) => {
      const { w, h } = svgDims();
      const fitted = computeFitViewport(boxes, w, h);
      vp.x = fitted.x;
      vp.y = fitted.y;
      vp.zoom = fitted.zoom;
      applyViewport();
      if (persist) saveViewport(0);
    };

    const zoomOutBtn = document.getElementById("fleetZoomOutBtn");
    const zoomInBtn = document.getElementById("fleetZoomInBtn");
    const fitBtn = document.getElementById("fleetFitBtn");
    if (zoomOutBtn) zoomOutBtn.onclick = () => {
      const r = topoSvg.getBoundingClientRect();
      zoomAroundClient(vp.zoom / 1.18, r.left + r.width / 2, r.top + r.height / 2, 120);
    };
    if (zoomInBtn) zoomInBtn.onclick = () => {
      const r = topoSvg.getBoundingClientRect();
      zoomAroundClient(vp.zoom * 1.18, r.left + r.width / 2, r.top + r.height / 2, 120);
    };
    if (zoomPctBtn) zoomPctBtn.onclick = () => {
      const r = topoSvg.getBoundingClientRect();
      zoomAroundClient(1, r.left + r.width / 2, r.top + r.height / 2, 0);
    };
    if (fitBtn) fitBtn.onclick = () => fitView(true);

    // Zoom à la molette (centré sur le curseur).
    topoSvg.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const delta = ev.ctrlKey ? -ev.deltaY * 0.012 : -ev.deltaY * 0.0022;
      const factor = Math.exp(Math.max(-0.4, Math.min(0.4, delta)));
      zoomAroundClient(vp.zoom * factor, ev.clientX, ev.clientY, 260);
    }, { passive: false });

    // Pan libre par glisser-déposer sur le fond.
    let pan = null;
    const panBg = document.getElementById("fleetPanBg");
    if (panBg) {
      panBg.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0 && ev.button !== 1) return;
        pan = { pointerId: ev.pointerId, startX: ev.clientX, startY: ev.clientY, origX: vp.x, origY: vp.y, moved: false };
        topoSvg.classList.add("is-panning");
        try { panBg.setPointerCapture(ev.pointerId); } catch {}
      });
      panBg.addEventListener("pointermove", (ev) => {
        if (!pan || ev.pointerId !== pan.pointerId) return;
        const dx = ev.clientX - pan.startX;
        const dy = ev.clientY - pan.startY;
        if (!pan.moved && Math.hypot(dx, dy) < 3) return;
        pan.moved = true;
        vp.x = pan.origX + dx;
        vp.y = pan.origY + dy;
        applyViewport();
      });
      const finishPan = (ev) => {
        if (!pan || ev.pointerId !== pan.pointerId) return;
        const moved = pan.moved;
        pan = null;
        topoSvg.classList.remove("is-panning");
        try { panBg.releasePointerCapture(ev.pointerId); } catch {}
        if (moved) saveViewport(150);
      };
      panBg.addEventListener("pointerup", finishPan);
      panBg.addEventListener("pointercancel", finishPan);
    }

    const clientToWorld = (clientX, clientY) => {
      const rect = topoSvg.getBoundingClientRect();
      return {
        x: (clientX - rect.left - vp.x) / vp.zoom,
        y: (clientY - rect.top - vp.y) / vp.zoom,
      };
    };

    const refreshAllEdges = () => {
      for (const edge of edges) {
        const srcBox = boxes.get(edge.src);
        const dstBox = boxes.get(edge.dst);
        if (!srcBox || !dstBox) continue;
        const geom = computeEdgeGeometry(srcBox, dstBox, boxes, edge.src, edge.dst);
        const pathEl = edgeEls.get(edge.id);
        if (pathEl) pathEl.setAttribute("d", geom.d);
        if (edge.hasPill) {
          const pillEl = pillEls.get(edge.id);
          if (pillEl) pillEl.setAttribute("transform", `translate(${geom.midX - 44},${geom.midY - 10})`);
        }
      }
    };

    for (const nodeEl of viewportG.querySelectorAll("[data-svg-node]")) {
      const nodeId = nodeEl.getAttribute("data-svg-node");
      let drag = null;

      nodeEl.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        const box = boxes.get(nodeId);
        if (!box) return;
        const startPt = clientToWorld(ev.clientX, ev.clientY);
        drag = {
          pointerId: ev.pointerId,
          startClientX: ev.clientX,
          startClientY: ev.clientY,
          offsetX: startPt.x - box.x,
          offsetY: startPt.y - box.y,
          moved: false,
        };
        try { nodeEl.setPointerCapture(ev.pointerId); } catch {}
      });

      nodeEl.addEventListener("pointermove", (ev) => {
        if (!drag || ev.pointerId !== drag.pointerId) return;
        const box = boxes.get(nodeId);
        if (!box) return;
        if (!drag.moved) {
          if (Math.hypot(ev.clientX - drag.startClientX, ev.clientY - drag.startClientY) < 5) return;
          drag.moved = true;
          nodeEl.classList.add("is-dragging");
          if (nodesLayer) nodesLayer.appendChild(nodeEl);
        }
        const pt = clientToWorld(ev.clientX, ev.clientY);
        box.x = Math.max(-3600, Math.min(3600, snapGrid(pt.x - drag.offsetX)));
        box.y = Math.max(-3600, Math.min(3600, snapGrid(pt.y - drag.offsetY)));
        nodeEl.setAttribute("transform", `translate(${box.x},${box.y})`);
        refreshAllEdges();
      });

      const finishDrag = (ev, cancelled) => {
        if (!drag || ev.pointerId !== drag.pointerId) return;
        const wasMoved = drag.moved;
        drag = null;
        nodeEl.classList.remove("is-dragging");
        try { nodeEl.releasePointerCapture(ev.pointerId); } catch {}
        if (cancelled) return;
        if (wasMoved) {
          const box = boxes.get(nodeId);
          if (box && onSaveLayout) {
            onSaveLayout({
              positions: { ...(layoutObj.positions || {}), [nodeId]: { x: box.x, y: box.y } },
              viewport: fleetFullscreen ? layoutObj.viewport : { x: Math.round(vp.x * 10) / 10, y: Math.round(vp.y * 10) / 10, zoom: Math.round(vp.zoom * 1000) / 1000 },
            });
          }
        } else if (onSelectNode) {
          onSelectNode(nodeId);
        }
      };

      nodeEl.addEventListener("pointerup", (ev) => finishDrag(ev, false));
      nodeEl.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
    }
  }

  // Poignée de redimensionnement vertical en bas de la carte.
  const resizeHandle = document.getElementById("fleetResizeHandle");
  const topoSvgEl = document.getElementById("fleetTopoSvg");
  if (resizeHandle && canvasShell && topoSvgEl && !fleetFullscreen) {
    let rsz = null;
    resizeHandle.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      rsz = { pointerId: ev.pointerId, startY: ev.clientY, startH: canvasShell.getBoundingClientRect().height };
      resizeHandle.classList.add("is-resizing");
      try { resizeHandle.setPointerCapture(ev.pointerId); } catch {}
    });
    resizeHandle.addEventListener("pointermove", (ev) => {
      if (!rsz || ev.pointerId !== rsz.pointerId) return;
      const nextH = Math.max(300, Math.min(920, Math.round(rsz.startH + (ev.clientY - rsz.startY))));
      topoSvgEl.setAttribute("height", String(nextH));
    });
    const finishResize = (ev, cancelled) => {
      if (!rsz || ev.pointerId !== rsz.pointerId) return;
      rsz = null;
      resizeHandle.classList.remove("is-resizing");
      try { resizeHandle.releasePointerCapture(ev.pointerId); } catch {}
      if (!cancelled && onSaveLayout) {
        const finalH = Math.max(300, Math.min(920, Math.round(canvasShell.getBoundingClientRect().height)));
        onSaveLayout({ canvas_height: finalH }, { rerender: false, debounceMs: 0 });
      }
    };
    resizeHandle.addEventListener("pointerup", (ev) => finishResize(ev, false));
    resizeHandle.addEventListener("pointercancel", (ev) => finishResize(ev, true));
  }
  for (const r of root.querySelectorAll("[data-tbl-node]")) {
    r.onclick = () => onSelectNode && onSelectNode(r.getAttribute("data-tbl-node"));
  }
  for (const t of root.querySelectorAll("[data-svg-retest]")) {
    t.onclick = (ev) => { ev.stopPropagation(); if (onRefreshMachines) onRefreshMachines(true); };
  }
  const batchOutBtn = document.getElementById("batchUpdateOutdatedBtn");
  if (batchOutBtn && onBatchUpdate) batchOutBtn.onclick = () => onBatchUpdate(outdatedAll, `Mettre à jour ${outdatedAll.length} ${outdatedAll.length > 1 ? "clients" : "client"} CLI en retard`);
  const batchAllBtn = document.getElementById("batchUpdateAllInstalledBtn");
  if (batchAllBtn && onBatchUpdate) batchAllBtn.onclick = () => onBatchUpdate(installedAll, `Vérifier / mettre à jour ${installedAll.length} ${installedAll.length > 1 ? "clients CLI installés" : "client CLI installé"}`);
  for (const b of root.querySelectorAll("[data-batch-client]")) {
    b.onclick = () => { const grp = byClient.get(b.getAttribute("data-batch-client")); if (grp && grp.items.length && onBatchUpdate) onBatchUpdate(grp.items, `Mettre à jour ${grp.label} (${grp.items.length})`); };
  }
  for (const b of root.querySelectorAll("[data-batch-machine]")) {
    b.onclick = () => {
      const m = byId.get(b.getAttribute("data-batch-machine"));
      if (!m || !onBatchUpdate) return;
      const items = (m.clients || []).filter((c) => c.installed && c.update_status === "update_available").map((c) => ({ machine: m, client: c }));
      if (items.length) onBatchUpdate(items, `Mettre à jour ${m.machine_id} (${items.length} CLI)`);
    };
  }
  for (const b of root.querySelectorAll("[data-edit-ssh]")) b.onclick = () => { const m = byId.get(b.getAttribute("data-edit-ssh")); if (m && onEditSsh) onEditSsh(m); };
  for (const b of root.querySelectorAll("[data-retest-ssh]")) b.onclick = () => { if (onRefreshMachines) onRefreshMachines(true); };
  for (const b of root.querySelectorAll("[data-copy-text]")) {
    b.onclick = () => {
      const txt = b.getAttribute("data-copy-text") || "";
      const lbl = b.getAttribute("data-copy-label") || (lang === "en" ? "Copied to clipboard." : "Copié dans le presse-papiers.");
      if (onCopyText) onCopyText(txt, lbl);
    };
  }
  const inlUserInput = document.getElementById("inlSrvUser");
  if (inlUserInput) inlUserInput.oninput = () => inlUserInput.classList.remove("is-invalid");
  for (const b of root.querySelectorAll("[data-repair-m]")) {
    b.onclick = () => {
      const m = byId.get(b.getAttribute("data-repair-m"));
      const rep = m && m.suggested_repairs ? m.suggested_repairs[Number(b.getAttribute("data-repair-idx"))] : null;
      if (!m || !rep) return;
      if (rep.action === "configure_ssh") onEditSsh && onEditSsh(m);
      else onRepair && onRepair(m, rep);
    };
  }
  for (const b of root.querySelectorAll("[data-deploy-m]")) {
    b.onclick = () => {
      const m = byId.get(b.getAttribute("data-deploy-m"));
      const client = m && (m.clients || []).find((x) => x.id === b.getAttribute("data-deploy-c"));
      if (m && client && onDeployClient) onDeployClient(m, client, b.getAttribute("data-deploy-mode") || "install");
    };
  }
  for (const b of root.querySelectorAll("[data-remove-m]")) b.onclick = () => { const m = byId.get(b.getAttribute("data-remove-m")); if (m && onRemoveMachine) onRemoveMachine(m); };
  const reloadBtn = document.getElementById("reloadRegistryBtn");
  if (reloadBtn && onReloadRegistry) reloadBtn.onclick = () => onReloadRegistry();
  for (const b of root.querySelectorAll("[data-vault-m]")) b.onclick = () => { const m = byId.get(b.getAttribute("data-vault-m")); if (m && onVaultAction) onVaultAction(m, b.getAttribute("data-vault-action")); };
  for (const b of root.querySelectorAll("[data-install-worker]")) b.onclick = () => { const m = byId.get(b.getAttribute("data-install-worker")); if (m && onInstallWorker) onInstallWorker(m); };

  const openModalBtn = document.getElementById("enrollOpenModalBtn");
  if (openModalBtn) openModalBtn.onclick = () => (onAddServer ? onAddServer() : onAddSsh && onAddSsh());
  const testBtn = document.getElementById("inlTestConnBtn");
  if (testBtn && onInlinePreflight) {
    testBtn.onclick = () => onInlinePreflight({
      id: (document.getElementById("inlSrvId")?.value || "").trim(),
      host: (document.getElementById("inlSrvHost")?.value || "").trim(),
      port: Number(document.getElementById("inlSrvPort")?.value) || undefined,
      user: (document.getElementById("inlSrvUser")?.value || "").trim() || undefined,
      security: document.getElementById("inlSrvSecurity")?.value || "encrypted",
    });
  }
  const applyBtn = document.getElementById("inlEnrollApplyBtn");
  if (applyBtn && onInlineEnroll) {
    applyBtn.onclick = () => onInlineEnroll({
      id: (document.getElementById("inlSrvId")?.value || "").trim(),
      host: (document.getElementById("inlSrvHost")?.value || "").trim(),
      port: Number(document.getElementById("inlSrvPort")?.value) || undefined,
      user: (document.getElementById("inlSrvUser")?.value || "").trim() || undefined,
      security: document.getElementById("inlSrvSecurity")?.value || "encrypted",
    });
  }
}
