import { vendorLogoSvg } from "../logos.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function fmtGb(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "-";
  return n >= 1073741824 ? `${(n / 1073741824).toFixed(0)} Go` : `${(n / 1048576).toFixed(0)} Mo`;
}

const GRID_SNAP = 8;

function snapGrid(v) {
  return Math.round(v / GRID_SNAP) * GRID_SNAP;
}

function computeEdgeGeometry(src, dst) {
  const sx = src.x + src.w / 2;
  const sy = src.y + src.h / 2;
  const tx = dst.x + dst.w / 2;
  const ty = dst.y + dst.h / 2;
  const dx = tx - sx;
  const dy = ty - sy;
  let x0, y0, x1, y1, c1x, c1y, c2x, c2y;
  if (Math.abs(dy) >= Math.abs(dx) * 0.55) {
    if (dy >= 0) {
      x0 = sx; y0 = src.y + src.h;
      x1 = tx; y1 = dst.y;
    } else {
      x0 = sx; y0 = src.y;
      x1 = tx; y1 = dst.y + dst.h;
    }
    const bend = Math.max(36, Math.abs(y1 - y0) * 0.5);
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
    const bend = Math.max(40, Math.abs(x1 - x0) * 0.5);
    const dir = dx >= 0 ? 1 : -1;
    c1x = x0 + dir * bend; c1y = y0;
    c2x = x1 - dir * bend; c2y = y1;
  }
  const midX = Math.round(0.125 * x0 + 0.375 * c1x + 0.375 * c2x + 0.125 * x1);
  const midY = Math.round(0.125 * y0 + 0.375 * c1y + 0.375 * c2y + 0.125 * y1);
  const d = `M ${Math.round(x0)} ${Math.round(y0)} C ${Math.round(c1x)} ${Math.round(c1y)}, ${Math.round(c2x)} ${Math.round(c2y)}, ${Math.round(x1)} ${Math.round(y1)}`;
  return { d, midX, midY };
}

function resolvePos(id, defX, defY, customPositions) {
  const saved = customPositions && customPositions[id];
  if (saved && typeof saved.x === "number" && typeof saved.y === "number" && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    return { x: Math.round(saved.x), y: Math.round(saved.y), isCustom: true };
  }
  return { x: defX, y: defY, isCustom: false };
}

function renderFleetSvg(machines, candidates, selectedId, layer, lang, customPositions) {
  const master = machines.find((m) => m.is_master) || machines[0] || null;
  const workers = machines.filter((m) => !master || m.machine_id !== master.machine_id);
  const candNodes = [
    ...candidates.slice(0, 3).map((p) => ({ kind: "ts", id: `cand:${p.hostname}`, peer: p })),
    { kind: "custom", id: "cand:__custom__", peer: null },
  ];

  const baseW = 860;
  const nodeW = 230, nodeH = 74;
  const defMasterX = Math.round(baseW / 2 - nodeW / 2), defMasterY = 18;
  const wCols = Math.max(1, workers.length);
  const wGap = 24;
  const wCardW = Math.min(240, Math.max(175, Math.floor((baseW - 40 - (wCols - 1) * wGap) / wCols)));
  const wStartX = Math.round((baseW - (wCols * wCardW + (wCols - 1) * wGap)) / 2);
  const defWY = 148;

  const cCols = candNodes.length;
  const cCardW = Math.min(195, Math.max(150, Math.floor((baseW - 40 - (cCols - 1) * 16) / cCols)));
  const cStartX = Math.round((baseW - (cCols * cCardW + (cCols - 1) * 16)) / 2);
  const defCY = workers.length ? 268 : 158;
  const cCardH = 62;

  const boxes = new Map();
  let hasCustom = false;
  if (master) {
    const p = resolvePos(master.machine_id, defMasterX, defMasterY, customPositions);
    if (p.isCustom) hasCustom = true;
    boxes.set(master.machine_id, { x: p.x, y: p.y, w: nodeW, h: nodeH });
  }
  workers.forEach((m, idx) => {
    const defX = wStartX + idx * (wCardW + wGap);
    const p = resolvePos(m.machine_id, defX, defWY, customPositions);
    if (p.isCustom) hasCustom = true;
    boxes.set(m.machine_id, { x: p.x, y: p.y, w: wCardW, h: nodeH });
  });
  candNodes.forEach((cn, idx) => {
    const defX = cStartX + idx * (cCardW + 16);
    const p = resolvePos(cn.id, defX, defCY, customPositions);
    if (p.isCustom) hasCustom = true;
    boxes.set(cn.id, { x: p.x, y: p.y, w: cCardW, h: cCardH });
  });

  let W = baseW;
  let H = Math.max(defCY + 96, 380);
  for (const b of boxes.values()) {
    W = Math.max(W, Math.ceil(b.x + b.w + 24));
    H = Math.max(H, Math.ceil(b.y + b.h + 28));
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
        ? `${inst} CLI · ${out} ${lang === "en" ? "update(s)" : "MàJ"}`
        : `${inst} CLI · ${lang === "en" ? "up to date" : "à jour"}`;
    }
    if (!m.reachable) return lang === "en" ? "Offline (SSH)" : "Hors ligne (SSH)";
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
      const geom = computeEdgeGeometry(mBox, wBox);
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
      const geom = computeEdgeGeometry(mBox, cBox);
      edges.push({ id: edgeId, src: masterId, dst: cn.id, hasPill: false });
      wires.push(`<path class="svg-wire cand${isSel ? " active" : ""}" data-svg-edge="${esc(edgeId)}" d="${geom.d}" />`);
    }
    if (cn.kind === "custom") {
      nodes.push(`<g class="svg-node is-cand${isSel ? " is-selected" : ""}" data-svg-node="${esc(cn.id)}" transform="translate(${cBox.x},${cBox.y})">
        <title>${lang === "en" ? "Click to connect · Drag to move" : "Cliquer pour raccorder · Glisser pour déplacer"}</title>
        <rect class="node-box" width="${cBox.w}" height="${cBox.h}" rx="8" />
        <text x="${cBox.w / 2}" y="28" text-anchor="middle" font-size="12.5" font-weight="650" fill="var(--accent)">+ ${lang === "en" ? "Other SSH server" : "Autre serveur SSH"}</text>
        <text x="${cBox.w / 2}" y="46" text-anchor="middle" font-size="11" fill="var(--muted)">${lang === "en" ? "Manual IP or alias" : "IP, domaine ou alias"}</text>
      </g>`);
    } else {
      const p = cn.peer;
      const ownerTag = p.is_self_owner ? (lang === "en" ? "Yours · Open bar" : "À vous · Open bar") : (lang === "en" ? "Shared · Vault" : "Tiers · Coffre");
      nodes.push(`<g class="svg-node is-cand${isSel ? " is-selected" : ""}" data-svg-node="${esc(cn.id)}" transform="translate(${cBox.x},${cBox.y})">
        <title>${lang === "en" ? "Click to connect · Drag to move" : "Cliquer pour raccorder · Glisser pour déplacer"}</title>
        <rect class="node-box" width="${cBox.w}" height="${cBox.h}" rx="8" />
        <circle cx="14" cy="21" r="4" fill="${p.online ? "var(--ok-solid)" : "var(--muted)"}" />
        <text x="24" y="25" font-size="12" font-weight="650" fill="var(--text)">${esc(p.hostname)}</text>
        <text x="14" y="42" font-size="10.5" fill="var(--muted)">${esc(p.ipv4 || "")}</text>
        <text x="14" y="55" font-size="10" fill="var(--accent)" font-weight="600">${esc(ownerTag)}</text>
      </g>`);
    }
  });

  const html = `<div class="fleet-svg-wrap"><svg class="fleet-svg" id="fleetTopoSvg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${lang === "en" ? "Fleet topology map" : "Carte de la flotte Bridget"}"><g data-svg-layer="wires">${wires.join("")}</g><g data-svg-layer="nodes">${nodes.join("")}</g><g data-svg-layer="pills">${pills.join("")}</g></svg></div>`;
  return { html, layout: { boxes, edges, width: W, height: H, hasCustom } };
}

function renderActiveMachineDock(m, lang) {
  const disk = m.disk;
  const diskFree = disk ? fmtGb(disk.free_bytes) : "-";
  const diskTot = disk ? fmtGb(disk.total_bytes) : "";
  const diskPct = disk ? disk.free_pct : null;
  const usedPct = diskPct !== null ? Math.max(0, Math.min(100, 100 - diskPct)) : 0;
  const diskCls = disk && disk.low_disk ? "err" : (diskPct !== null && diskPct < 25 ? "warn" : "");

  const machineOutdated = m.reachable
    ? (m.clients || []).filter((c) => c.installed && c.update_status === "update_available")
    : [];
  const machineUpdateBtn = machineOutdated.length > 0
    ? `<button class="btn primary sm" type="button" data-batch-machine="${esc(m.machine_id)}">${lang === "en" ? "Update" : "Mettre à jour"} (${machineOutdated.length})</button>`
    : "";
  const installWorkerBtn = !m.is_local && m.in_federation && m.reachable && m.worker_state !== "running"
    ? `<button class="btn primary sm" type="button" data-install-worker="${esc(m.machine_id)}">${lang === "en" ? "Install / start worker" : "Installer / démarrer worker"}</button>`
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
          <button class="btn primary sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="unlock">${lang === "en" ? "Unlock" : "Déverrouiller"}</button>
          <button class="btn sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="sync_skills">Sync skills RAM</button>
          <button class="btn danger sm" type="button" data-vault-m="${esc(m.machine_id)}" data-vault-action="lock">${lang === "en" ? "Lock" : "Verrouiller"}</button>
        </div>
      </div>`
    : "";

  let macNote = "";
  if (!m.is_local && m.reachable && m.os === "Darwin") {
    if (m.macos_keychain_state === "locked") {
      macNote = `<div class="macos-note"><strong>${lang === "en" ? "Remote macOS · Keychain locked" : "macOS distant · Trousseau verrouillé"}</strong>${lang === "en" ? "macOS locks its keychain during sleep, blocking Claude Code and Cursor CLI. Use the unlock button below." : "macOS verrouille automatiquement son trousseau en veille, ce qui bloque Claude Code et Cursor CLI. Utilisez le bouton ci-dessous pour le déverrouiller."}</div>`;
    } else if (m.macos_keychain_state === "autolock_enabled") {
      macNote = `<div class="macos-note"><strong>${lang === "en" ? "Remote macOS · Auto-lock active" : "macOS distant · Verrouillage auto actif"}</strong>${lang === "en" ? "Keychain is unlocked now, but will lock again on sleep." : "Le trousseau est ouvert mais macOS le reverrouillera en veille."}</div>`;
    }
  }
  const repairs = (m.suggested_repairs || []).map((r, idx) =>
    `<button class="btn sm${r.action === "configure_ssh" || r.action === "macos_keychain_unlock_guide" || r.action === "macos_keychain_no_autolock" ? " primary" : ""}" type="button" data-repair-m="${esc(m.machine_id)}" data-repair-idx="${idx}">${esc(r.label)}</button>`
  ).join("");

  const cliRows = (m.clients || []).map((c) => {
    let st, detail, actionBtn;
    if (!c.installed) {
      st = `<span class="status-pill muted">○ ${lang === "en" ? "Absent" : "Absent"}</span>`;
      detail = c.install_summary || "";
      actionBtn = m.reachable ? `<button class="btn primary sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="install">${lang === "en" ? "Install" : "Installer"}</button>` : `<span class="row-sub">-</span>`;
    } else if (c.update_status === "update_available") {
      st = `<span class="status-pill warn">▲ ${lang === "en" ? "Update" : "MàJ dispo"}</span>`;
      detail = `${c.version || "?"} -> ${c.latest_version}`;
      actionBtn = m.reachable ? `<button class="btn primary sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="update">${lang === "en" ? "Update" : "Mettre à jour"}</button>` : `<span class="row-sub">-</span>`;
    } else if (c.update_status === "up_to_date") {
      st = `<span class="status-pill ok">● ${lang === "en" ? "Up to date" : "À jour"}</span>`;
      detail = `${c.version || ""}${c.path ? ` · ${c.path}` : ""}`;
      actionBtn = m.reachable ? `<button class="btn subtle sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="update">↻</button>` : "";
    } else {
      st = `<span class="status-pill ok">● ${lang === "en" ? "Installed" : "Installé"}</span>`;
      detail = `${c.version || ""}${c.path ? ` · ${c.path}` : ""}`;
      actionBtn = m.reachable ? `<button class="btn subtle sm" type="button" data-deploy-m="${esc(m.machine_id)}" data-deploy-c="${esc(c.id)}" data-deploy-mode="update">${lang === "en" ? "Check" : "Vérifier"}</button>` : "";
    }
    return `<div class="row">
      <div class="row-label v-label-inline">${vendorLogoSvg(c.id, 15)}<span>${esc(c.label)}</span></div>
      <div class="row-detail" style="grid-column:span 2" title="${esc(detail)}">${esc(detail)}</div>
      <div>${st}</div>
      <div class="row-actions">${actionBtn}</div>
    </div>`;
  }).join("");

  return `<section class="dock-panel">
    <div class="dock-head">
      <div class="dock-title">
        <span class="dot ${m.reachable ? "ok" : "err"}"></span>
        <h3>${esc(m.machine_id)}</h3>
        <span class="pill">${esc(`${m.os || "?"} ${m.arch || ""}`.trim())}</span>
        ${modeBadge}
        <span class="pill ${m.worker_state === "running" || m.is_local ? "ok" : "warn"}">${m.is_local ? "Local" : (m.worker_state === "running" ? "Worker actif" : "Worker inactif")}</span>
      </div>
      <div class="badges">${machineUpdateBtn}${installWorkerBtn}${sshBtn}${removeBtn}</div>
    </div>
    <div class="dock-grid">
      <div class="dock-kv">
        <span class="dock-kv-label">${lang === "en" ? "Disk space" : "Espace disque"}</span>
        <strong>${disk ? `${diskFree} ${lang === "en" ? "free" : "libres"} / ${diskTot} (${diskPct} %)` : (lang === "en" ? "Not measured" : "Non mesuré")}</strong>
        ${disk ? `<div class="disk-bar ${diskCls}"><span style="width:${usedPct}%"></span></div>` : ""}
      </div>
      <div class="dock-kv">
        <span class="dock-kv-label">Bridget</span>
        <strong class="mono">${esc(m.bridget_version || "-")}</strong>
        <span class="row-sub">${m.ssh_hostname ? `${esc(m.ssh_user || "moi")}@${esc(m.ssh_hostname)}:${esc(m.ssh_port || 22)}` : (lang === "en" ? "Local host" : "Hôte local")}</span>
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
  const defUser = isOwn ? "moi" : "";

  return `<section class="dock-panel" id="inlineEnrollDock">
    <div class="dock-head">
      <div class="dock-title">
        <h3>${peer ? `${lang === "en" ? "Connect" : "Raccorder"} ${esc(peer.hostname)}` : (lang === "en" ? "Connect a new SSH server" : "Raccorder un nouveau serveur SSH")}</h3>
        <span class="pill ${isOwn ? "ok" : "lag"}">${peer ? (isOwn ? (lang === "en" ? "Your machine · Direct access" : "Votre machine · Accès direct (open bar)") : (lang === "en" ? "Shared server · Isolated + Vault" : "Serveur tiers · Espace séparé + Coffre")) : "SSH"}</span>
      </div>
      <button class="btn sm" type="button" id="enrollOpenModalBtn">${lang === "en" ? "Advanced assistant..." : "Assistant complet..."}</button>
    </div>
    <div class="field-grid-3">
      <div class="field"><label for="inlSrvId">${lang === "en" ? "Server name" : "Nom du serveur"}</label><input id="inlSrvId" type="text" value="${esc(peer ? peer.hostname : "")}" placeholder="ex. gpu-lab" /></div>
      <div class="field"><label for="inlSrvHost">${lang === "en" ? "IP or address" : "Adresse IP ou domaine"}</label><input id="inlSrvHost" type="text" value="${esc(peer ? peer.ipv4 : "")}" placeholder="ex. 100.x.y.z" /></div>
      <div class="field"><label for="inlSrvPort">Port SSH</label><input id="inlSrvPort" type="number" value="" placeholder="Auto 22" min="1" max="65535" /></div>
    </div>
    <div class="field-grid-2">
      <div class="field"><label for="inlSrvUser">${lang === "en" ? "SSH user" : "Utilisateur SSH"}</label><input id="inlSrvUser" type="text" value="${esc(defUser)}" placeholder="moi" /></div>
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
    data, tsPeersData, selectedId, layer, lang, fleetLayout,
    onSelectNode, onSetLayer, onSaveLayout, onResetLayout,
    onAddSsh, onAddServer, onEditSsh, onRepair,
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
    ["health", lang === "en" ? "Health & Actions" : "Santé & Actions"],
    ["disk", lang === "en" ? "Disk Storage" : "Stockage Disque"],
    ["tools", lang === "en" ? "Tools & Updates" : "Outils & MàJ"],
  ];

  const svgResult = renderFleetSvg(machines, candidates, effectiveSel, activeLayer, lang, fleetLayout || {});
  const topoHtml = `<section class="topo-card">
    <div class="topo-head">
      <div class="topo-title-grp">
        <h2>${lang === "en" ? "Fleet & Servers" : "Flotte & Serveurs"}</h2>
        <span class="pill ${online === machines.length ? "ok" : "warn"}">${online}/${machines.length} ${lang === "en" ? "online" : "en ligne"}</span>
        ${candidates.length ? `<span class="pill lag">+${candidates.length} Tailscale</span>` : ""}
      </div>
      <div class="topo-controls">
        ${svgResult.layout.hasCustom ? `<button type="button" class="btn subtle sm" id="resetFleetLayoutBtn" title="${lang === "en" ? "Restore default 3-tier layout" : "Revenir à la disposition par défaut"}">↺ ${lang === "en" ? "Reset layout" : "Réinitialiser la carte"}</button>` : ""}
        <div class="layer-bar" role="tablist">
          ${layers.map(([id, lbl]) => `<button type="button" class="layer-btn${activeLayer === id ? " active" : ""}" data-fleet-layer="${id}">${esc(lbl)}</button>`).join("")}
        </div>
      </div>
    </div>
    ${svgResult.html}
  </section>`;

  const dockHtml = selectedMachine
    ? renderActiveMachineDock(selectedMachine, lang)
    : renderEnrollmentDock(effectiveSel, candidates, lang);

  const clientPills = [...byClient.values()].map((g) =>
    `<button class="btn sm ${g.outdated > 0 ? "primary" : "subtle"}" type="button" data-batch-client="${esc(g.id)}">${vendorLogoSvg(g.id, 13)}<span>${esc(g.label)} (${g.items.length}${g.outdated > 0 ? ` · ${g.outdated} MàJ` : ""})</span></button>`
  ).join("");

  const batchBar = `<div class="batch-bar">
    <div class="batch-bar-meta">${outdatedAll.length > 0
      ? `<strong>${outdatedAll.length} ${lang === "en" ? "CLI update(s) ready" : "mise(s) à jour CLI prête(s)"}</strong> ${lang === "en" ? "across online machines." : "sur les machines joignables."}`
      : (lang === "en" ? "All verifiable CLI tools are up to date." : "Tous les outils CLI vérifiables sont à jour.")}</div>
    <div class="batch-bar-actions">
      <button class="btn sm" type="button" id="reloadRegistryBtn" title="Recharger agents.json à chaud">↻ ${lang === "en" ? "Hot-reload registry" : "Recharger registre"}</button>
      ${outdatedAll.length > 0 ? `<button class="btn primary sm" type="button" id="batchUpdateOutdatedBtn">${lang === "en" ? "Update all" : "Tout mettre à jour"} (${outdatedAll.length})</button>` : ""}
      ${installedAll.length > 0 ? `<button class="btn sm" type="button" id="batchUpdateAllInstalledBtn">${lang === "en" ? "Check all CLIs" : "Tout vérifier"} (${installedAll.length})</button>` : ""}
    </div>
    ${clientPills ? `<div style="flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:8px;border-top:1px solid var(--border)">${clientPills}</div>` : ""}
  </div>`;

  const tableRows = machines.map((m) => {
    const out = (m.clients || []).filter((c) => c.installed && c.update_status === "update_available").length;
    const inst = (m.clients || []).filter((c) => c.installed).length;
    const diskCell = m.disk
      ? `<span class="${m.disk.low_disk ? "u-err" : (m.disk.free_pct < 25 ? "u-warn" : "u-ok")}">${esc(fmtGb(m.disk.free_bytes))} (${m.disk.free_pct} %)</span>`
      : `<span class="u-muted">-</span>`;
    return `<tr class="clickable${m.machine_id === effectiveSel ? " is-row-sel" : ""}" data-tbl-node="${esc(m.machine_id)}">
      <td><span class="dot ${m.reachable ? "ok" : "err"}" style="margin-right:7px"></span><strong>${esc(m.machine_id)}</strong></td>
      <td>${m.is_master ? (lang === "en" ? "Master" : "Maître") : (m.is_local ? "Local" : "Worker")} · <span class="u-muted">${esc(m.os || "-")}</span></td>
      <td>${diskCell}</td>
      <td>${inst} CLI${out > 0 ? ` · <span class="u-warn">${out} MàJ</span>` : ""}</td>
      <td style="text-align:right"><span class="pill ${m.reachable ? "ok" : "err"}">${m.reachable ? (lang === "en" ? "Online" : "En ligne") : (lang === "en" ? "Offline" : "Hors ligne")}</span></td>
    </tr>`;
  }).join("");

  const tableHtml = `<section class="fleet-table-card">
    <table class="fleet-table">
      <thead><tr><th>Machine</th><th>${lang === "en" ? "Role" : "Rôle"}</th><th>${lang === "en" ? "Free disk" : "Disque libre"}</th><th>CLI</th><th style="text-align:right">${lang === "en" ? "Status" : "État"}</th></tr></thead>
      <tbody>${tableRows}</tbody>
    </table>
  </section>`;

  root.innerHTML = topoHtml + dockHtml + batchBar + tableHtml;

  const byId = new Map(machines.map((m) => [m.machine_id, m]));
  for (const b of root.querySelectorAll("[data-fleet-layer]")) {
    b.onclick = () => onSetLayer && onSetLayer(b.getAttribute("data-fleet-layer"));
  }
  const resetLayoutBtn = document.getElementById("resetFleetLayoutBtn");
  if (resetLayoutBtn && onResetLayout) resetLayoutBtn.onclick = () => onResetLayout();

  const topoSvg = document.getElementById("fleetTopoSvg");
  if (topoSvg) {
    const { boxes, edges, width: svgW, height: svgH } = svgResult.layout;
    const nodesLayer = topoSvg.querySelector('[data-svg-layer="nodes"]');
    const edgeEls = new Map();
    for (const p of topoSvg.querySelectorAll("[data-svg-edge]")) {
      edgeEls.set(p.getAttribute("data-svg-edge"), p);
    }
    const pillEls = new Map();
    for (const g of topoSvg.querySelectorAll("[data-svg-pill]")) {
      pillEls.set(g.getAttribute("data-svg-pill"), g);
    }
    const clientToSvg = (clientX, clientY) => {
      const ctm = topoSvg.getScreenCTM();
      if (!ctm) return { x: clientX, y: clientY };
      const pt = topoSvg.createSVGPoint();
      pt.x = clientX;
      pt.y = clientY;
      const mapped = pt.matrixTransform(ctm.inverse());
      return { x: mapped.x, y: mapped.y };
    };
    const refreshEdgesFor = (nodeId) => {
      for (const edge of edges) {
        if (edge.src !== nodeId && edge.dst !== nodeId) continue;
        const srcBox = boxes.get(edge.src);
        const dstBox = boxes.get(edge.dst);
        if (!srcBox || !dstBox) continue;
        const geom = computeEdgeGeometry(srcBox, dstBox);
        const pathEl = edgeEls.get(edge.id);
        if (pathEl) pathEl.setAttribute("d", geom.d);
        if (edge.hasPill) {
          const pillEl = pillEls.get(edge.id);
          if (pillEl) pillEl.setAttribute("transform", `translate(${geom.midX - 44},${geom.midY - 10})`);
        }
      }
    };

    for (const nodeEl of topoSvg.querySelectorAll("[data-svg-node]")) {
      const nodeId = nodeEl.getAttribute("data-svg-node");
      let drag = null;

      nodeEl.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        const box = boxes.get(nodeId);
        if (!box) return;
        const startPt = clientToSvg(ev.clientX, ev.clientY);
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
        const pt = clientToSvg(ev.clientX, ev.clientY);
        const maxX = Math.max(svgW - box.w - 12, 12);
        const maxY = Math.max(svgH - box.h - 12, 12);
        box.x = Math.max(12, Math.min(maxX, snapGrid(pt.x - drag.offsetX)));
        box.y = Math.max(12, Math.min(maxY, snapGrid(pt.y - drag.offsetY)));
        nodeEl.setAttribute("transform", `translate(${box.x},${box.y})`);
        refreshEdgesFor(nodeId);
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
            onSaveLayout({ ...(fleetLayout || {}), [nodeId]: { x: box.x, y: box.y } });
          }
        } else if (onSelectNode) {
          onSelectNode(nodeId);
        }
      };

      nodeEl.addEventListener("pointerup", (ev) => finishDrag(ev, false));
      nodeEl.addEventListener("pointercancel", (ev) => finishDrag(ev, true));
    }
  }
  for (const r of root.querySelectorAll("[data-tbl-node]")) {
    r.onclick = () => onSelectNode && onSelectNode(r.getAttribute("data-tbl-node"));
  }
  for (const t of root.querySelectorAll("[data-svg-retest]")) {
    t.onclick = (ev) => { ev.stopPropagation(); if (onRefreshMachines) onRefreshMachines(true); };
  }
  const batchOutBtn = document.getElementById("batchUpdateOutdatedBtn");
  if (batchOutBtn && onBatchUpdate) batchOutBtn.onclick = () => onBatchUpdate(outdatedAll, `Mettre à jour ${outdatedAll.length} client(s) CLI en retard`);
  const batchAllBtn = document.getElementById("batchUpdateAllInstalledBtn");
  if (batchAllBtn && onBatchUpdate) batchAllBtn.onclick = () => onBatchUpdate(installedAll, `Vérifier / mettre à jour ${installedAll.length} client(s) CLI installés`);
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
