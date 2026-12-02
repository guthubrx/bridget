import { vendorLogoSvg } from "../logos.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function formatResetShort(resetsAt, now, withPrefix) {
  if (!resetsAt) return "";
  const diff = resetsAt - (now || Math.floor(Date.now() / 1000));
  if (diff <= 0) return "réinitialisé";
  const hours = Math.floor(diff / 3600), mins = Math.floor((diff % 3600) / 60);
  const dt = formatDateTime(resetsAt);
  const dur = hours >= 24 ? `${Math.floor(hours / 24)}j ${hours % 24}h` : (hours > 0 ? `${hours}h ${String(mins).padStart(2, "0")}m` : `${mins} min`);
  const full = dt ? `${dt} (${dur})` : dur;
  return withPrefix ? `reset ${full}` : full;
}
function formatDateTime(epochSecs) {
  try { return new Date(epochSecs * 1000).toLocaleString("fr-FR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
}
function formatShortDate(epochSecs) {
  try { return new Date(epochSecs * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" }); } catch { return ""; }
}
const toneForRem = (rem, status) => (status === "rejected" || rem <= 10 ? "err" : (rem <= 30 ? "warn" : "ok"));

function vendorSubs(subs, engine) {
  const all = subs.filter((s) => s.engine === engine);
  const active = all.filter((s) =>
    ["live_probe", "observed", "connected_no_quota", "stale_reset", "inactive_cached"].includes(s.source_state)
  );
  return active.length ? active : all;
}

function renderChips(sub) {
  if (sub.source_state === "inactive_cached") {
    return `<div class="u-chips"><span class="u-chip">Hors session</span></div>`;
  }
  const hosts = (sub.machines && sub.machines.length) ? sub.machines : (sub.machine_id ? [sub.machine_id] : []);
  return `<div class="u-chips">${hosts.map((m) => `<span class="u-chip">${esc(m)}</span>`).join("")}</div>`;
}

function findYieldAccount(data, sub) {
  const recs = (data && data.arbitrage) || [];
  const key = sub.account_email || sub.account_id || sub.id;
  for (const r of recs) {
    if (r.engine !== sub.engine) continue;
    const hit = (r.ranking || []).find((a) => a.account_key === key || a.account_label === sub.account_label);
    if (hit) return hit;
  }
  return null;
}

function renderPlanBadge(data, sub) {
  const ya = findYieldAccount(data, sub);
  const lbl = (ya && ya.plan_label) || sub.plan_type || "";
  const price = ya && ya.monthly_price ? `${ya.monthly_price} ${ya.currency || "$"}/mois` : "";
  const txt = lbl && price ? `${lbl} · ${price}` : (lbl || price || "Forfait ?");
  const acctKey = sub.account_email || sub.account_id || sub.id;
  return `<button type="button" class="arb-plan-btn" style="margin-left:6px" data-usage-plan-eng="${esc(sub.engine)}" data-usage-plan-key="${esc(acctKey)}" title="Modifier la nature ou le prix mensuel de cet abonnement">${esc(txt)} ✎</button>`;
}

function renderResets(sub, now, data) {
  if ((sub.engine !== "codex" && sub.engine !== "claude") || typeof sub.manual_resets_available !== "number") {
    return `<div class="u-resets"><div class="u-muted">—</div></div>`;
  }
  const n = sub.manual_resets_available;
  const exps = (sub.manual_reset_expirations || []).filter((t) => t > now).sort((a, b) => a - b);
  const expLines = n > 0 && exps.length
    ? exps.slice(0, 3).map((t) => `exp. ${formatShortDate(t)} (${Math.max(1, Math.round((t - now) / 86400))}j)`).join("<br/>")
    : "—";
  const ya = findYieldAccount(data, sub);
  const canTrigger = n > 0 && sub.logged_in !== false && ((ya && ya.reset_url) || sub.engine === "claude" || sub.engine === "codex");
  const triggerBtn = canTrigger
    ? `<div style="margin-top:4px"><button type="button" class="u-btn" data-usage-reset="${esc(sub.id)}">Activer</button></div>`
    : "";
  return `<div class="u-resets"><div><strong>${n}</strong> reset${n > 1 ? "s" : ""}</div><div class="u-rsub">${expLines}</div>${triggerBtn}</div>`;
}

function renderActs(sub, refreshing, refreshingId, withRefresh) {
  const isBusy = refreshing && refreshingId === sub.id;
  const refBtn = withRefresh && sub.source_state !== "inactive_cached"
    ? `<button class="u-btn" type="button" title="Actualiser" data-refresh-sub="${esc(sub.id)}" ${refreshing ? "disabled" : ""}>${isBusy ? '<span class="spinner"></span>' : "↻"}</button>`
    : "";
  const disconnected = sub.logged_in === false;
  const lbl = disconnected ? "Connecter" : "Changer";
  const cls = disconnected ? "u-btn warn-b" : "u-btn";
  return `<div class="u-acts">${refBtn}<button class="${cls}" type="button" data-manage-sub="${esc(sub.id)}">${lbl}</button></div>`;
}

function renderMachineCell(machineId, engine, cell) {
  if (!cell) return `<td class="u-muted">—</td>`;
  if (cell.status === "offline") return `<td class="u-muted">Hors ligne</td>`;
  const dotCls = cell.tone === "danger" ? "err" : (cell.tone === "warn" ? "warn" : (cell.tone === "ok" ? "ok" : "off"));
  const line = cell.account
    ? esc(cell.account)
    : `<span class="u-muted">${esc(cell.summary || "Non connecté")}</span>`;
  const subParts = [];
  if (cell.account && cell.summary) {
    const isPct = cell.summary.endsWith("%") && !cell.summary.includes("/");
    subParts.push(isPct ? `<span class="u-${dotCls}">${esc(cell.summary)}</span>` : esc(cell.summary));
  }
  if (cell.extra) subParts.push(esc(cell.extra));
  const subHtml = subParts.length ? `<div class="u-csub">${subParts.join(" · ")}</div>` : "";
  const clickAttr = cell.connection_id
    ? ` class="u-mcell" data-mcell-machine="${esc(machineId)}" data-mcell-engine="${esc(engine)}" title="Cliquer pour connecter ou changer le compte sur ${esc(machineId)}"`
    : "";
  return `<td${clickAttr}><div class="u-cell"><div class="u-cline"><span class="dot ${dotCls}"></span>${line}</div>${subHtml}</div></td>`;
}

function renderVendorArbitrageBar(data, engine) {
  const recs = (data.arbitrage || []).filter((r) => r.engine === engine);
  if (!recs.length) return "";
  const interesting = recs.some((r) => r.accounts_count >= 2 || (r.banked_reset_ready_accounts && r.banked_reset_ready_accounts.length > 0));
  if (!interesting) return "";
  const modeLabels = { auto: "Auto · Zéro gâchis", relay: "Relais", manual: "Manuel" };
  const parts = recs.map((r) => {
    const modeTxt = modeLabels[r.mode] || r.mode;
    const poolPrefix = r.pool !== "default" ? `${esc(r.pool_label)} : ` : "";
    const winner = r.recommended_label ? `<strong>${esc(r.recommended_label)}</strong>` : "aucun";
    const ready = (r.banked_reset_ready_accounts && r.banked_reset_ready_accounts.length)
      ? ` <span class="arb-pill warn">Reset en banque prêt</span>`
      : "";
    return `<span>[${esc(modeTxt)}] ${poolPrefix}${winner} · ${esc(r.reason)}${ready}</span>`;
  });
  return `<div class="u-arb-bar"><div>${parts.join(" &nbsp;|&nbsp; ")}</div><button class="u-btn" type="button" data-open-accounts="1">Piloter / Basculer</button></div>`;
}

export function renderUsageView(ctx) {
  const { data, filter, refreshing, refreshingId, onFilter, onRefresh, onManageAccount, onManageCell, onOpenAccounts, onEditProfile, onTriggerReset } = ctx;
  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");

  document.getElementById("viewTitle").textContent = "Quotas & Abonnements";
  if (!data) {
    document.getElementById("viewSummary").textContent = "Chargement…";
    root.innerHTML = `<div class="empty-box">Lecture des comptes et quotas…</div>`;
    return;
  }

  const now = data.generated_at || Math.floor(Date.now() / 1000);
  const subs = data.subscriptions || [];
  const activeFilter = filter || "all";
  document.getElementById("viewSummary").textContent = "";

  const filters = [
    ["all", "Tous"],
    ["codex", "Codex"],
    ["antigravity", "Antigravity"],
    ["claude", "Claude"],
    ["other", "Autres"],
  ];

  const toolbar = `<div class="quota-toolbar">
    <div class="filter-pills" role="tablist">
      ${filters.map(([id, lbl]) => {
        const ico = (id !== "all" && id !== "other") ? vendorLogoSvg(id, 14) : "";
        return `<button class="filter-pill${activeFilter === id ? " active" : ""}" type="button" data-usage-filter="${id}">${ico}<span>${lbl}</span></button>`;
      }).join("")}
    </div>
    <button class="btn primary" type="button" id="usageForceRefreshBtn" ${refreshing ? "disabled" : ""}>
      ${refreshing && !refreshingId ? '<span class="spinner"></span> Actualisation…' : "↻ Actualiser"}
    </button>
  </div>`;

  const subById = new Map(subs.map((s) => [s.id, s]));
  const sections = [];

  if (activeFilter === "all" || activeFilter === "codex") {
    const list = vendorSubs(subs, "codex");
    if (list.length) {
      const tot = (data.provider_totals || []).find((t) => t.engine === "codex");
      const meta = tot
        ? `<span class="u-${tot.remaining_sum === 0 ? "err" : "ok"}">${tot.remaining_sum} %</span> / ${tot.capacity_max} % · ${tot.credentials_count} compte${tot.credentials_count > 1 ? "s" : ""}`
        : `${list.length} compte${list.length > 1 ? "s" : ""}`;
      const rows = list.map((s) => {
        const plan = s.plan_type ? `<span class="u-plan">${esc(s.plan_type)}</span>` : "";
        const w = (s.windows || []).find((x) => x.label === "7j") || (s.windows || [])[0];
        let gauge = `<div class="u-muted">${esc(s.source_label)}</div>`;
        if (w) {
          const rem = typeof w.remaining_percent === "number" ? w.remaining_percent : 0;
          const tone = toneForRem(rem, w.status);
          const left = (rem === 0 || w.status === "rejected")
            ? "épuisé"
            : (typeof w.delta_1h === "number" ? `${w.delta_1h > 0 ? `+${w.delta_1h}` : w.delta_1h} %/1h` : "");
          const right = formatResetShort(w.resets_at, now, true);
          gauge = `<div class="u-gauge">
            <div class="u-gtop"><span class="u-muted">${esc(w.label)}</span><span class="u-${tone} u-nw">${rem} %</span></div>
            <div class="u-track"><div class="u-fill ${tone}" style="width:${rem}%"></div></div>
            <div class="u-gsub"><span>${esc(left)}</span><span>${esc(right)}</span></div>
          </div>`;
        }
        return `<div class="u-row">
          <div class="u-who"><div><span class="u-email">${esc(s.account_label)}</span>${renderPlanBadge(data, s)}</div>${renderChips(s)}</div>
          ${gauge}${renderResets(s, now, data)}${renderActs(s, refreshing, refreshingId, true)}
        </div>`;
      }).join("");
      sections.push(`<section class="u-vendor"><div class="u-vhead"><span class="u-vname">${vendorLogoSvg("codex", 17)}<span>Codex</span></span><span class="u-vmeta">${meta}</span></div>${rows}${renderVendorArbitrageBar(data, "codex")}</section>`);
    }
  }

  if (activeFilter === "all" || activeFilter === "antigravity") {
    const list = vendorSubs(subs, "antigravity");
    if (list.length) {
      const rows = list.map((s) => {
        const gauges = (s.windows || []).length
          ? `<div class="u-gauges-2">${s.windows.map((w) => {
              const isReset = w.status === "reset_elapsed";
              const rem = typeof w.remaining_percent === "number" ? w.remaining_percent : (isReset ? 100 : 0);
              const tone = isReset ? "ok" : toneForRem(rem, w.status);
              const subLbl = w.resets_at ? formatResetShort(w.resets_at, now, false) : (rem === 100 ? "disponible" : "");
              return `<div class="u-gauge">
                <div class="u-gtop"><span class="u-muted">${esc(w.label)}</span><span class="u-${tone} u-nw">${rem} %</span></div>
                <div class="u-track"><div class="u-fill ${tone}" style="width:${rem}%"></div></div>
                <div class="u-gsub"><span>${esc(subLbl)}</span></div>
              </div>`;
            }).join("")}</div>`
          : `<div class="u-muted">${esc(s.source_label)}</div>`;
        return `<div class="u-row">
          <div class="u-who"><div><span class="u-email">${esc(s.account_label)}</span>${renderPlanBadge(data, s)}</div>${renderChips(s)}</div>
          ${gauges}${renderResets(s, now, data)}${renderActs(s, refreshing, refreshingId, true)}
        </div>`;
      }).join("");
      sections.push(`<section class="u-vendor"><div class="u-vhead"><span class="u-vname">${vendorLogoSvg("antigravity", 17)}<span>Antigravity</span></span><span class="u-vmeta">${list.length} compte${list.length > 1 ? "s" : ""}</span></div>${rows}${renderVendorArbitrageBar(data, "antigravity")}</section>`);
    }
  }

  if (activeFilter === "all" || activeFilter === "claude") {
    const list = vendorSubs(subs, "claude");
    if (list.length) {
      const tot = (data.provider_totals || []).find((t) => t.engine === "claude");
      const meta = tot
        ? `<span class="u-${tot.remaining_sum === 0 ? "err" : "ok"}">${tot.remaining_sum} %</span> / ${tot.capacity_max} % · ${tot.credentials_count} compte${tot.credentials_count > 1 ? "s" : ""}`
        : `${list.length} compte${list.length > 1 ? "s" : ""}`;
      const renderClaudeWin = (lbl, w) => {
        if (!w || w.status === "reset_elapsed") {
          return `<div class="u-gauge"><div class="u-gtop"><span class="u-muted">${lbl}</span><span class="u-muted u-nw">—</span></div><div class="u-track"></div><div class="u-gsub"><span>via StatusLine</span></div></div>`;
        }
        const sub = w.status === "idle" ? "inactif" : (formatResetShort(w.resets_at, now, true) || "via StatusLine");
        if (typeof w.remaining_percent === "number") {
          const tone = toneForRem(w.remaining_percent, w.status);
          return `<div class="u-gauge"><div class="u-gtop"><span class="u-muted">${lbl}</span><span class="u-${tone} u-nw">${w.remaining_percent} %</span></div><div class="u-track"><div class="u-fill ${tone}" style="width:${w.remaining_percent}%"></div></div><div class="u-gsub"><span>${esc(sub)}</span></div></div>`;
        }
        return `<div class="u-gauge"><div class="u-gtop"><span class="u-muted">${lbl}</span><span class="u-ok u-nw">Disponible</span></div><div class="u-track"><div class="u-fill neutral" style="width:100%"></div></div><div class="u-gsub"><span>${esc(sub)}</span></div></div>`;
      };
      const rows = list.map((s) => {
        const plan = s.plan_type ? `<span class="u-plan">${esc(s.plan_type)}</span>` : "";
        const w5 = (s.windows || []).find((w) => w.label === "5h");
        const w7 = (s.windows || []).find((w) => w.label === "7j");
        return `<div class="u-row">
          <div class="u-who"><div><span class="u-email">${esc(s.account_label)}</span>${renderPlanBadge(data, s)}</div>${renderChips(s)}</div>
          <div class="u-gauges-2">${renderClaudeWin("5h", w5)}${renderClaudeWin("7j", w7)}</div>
          ${renderResets(s, now, data)}${renderActs(s, refreshing, refreshingId, true)}
        </div>`;
      }).join("");
      sections.push(`<section class="u-vendor"><div class="u-vhead"><span class="u-vname">${vendorLogoSvg("claude", 17)}<span>Claude</span></span><span class="u-vmeta">${meta}</span></div>${rows}${renderVendorArbitrageBar(data, "claude")}</section>`);
    }
  }

  if (activeFilter === "all" || activeFilter === "other") {
    const list = subs.filter((s) => s.engine === "glm" || s.engine === "cursor");
    if (list.length) {
      const rows = list.map((s) => {
        const stCls = s.logged_in === true ? "u-ok" : (s.logged_in === false ? "u-warn" : "u-muted");
        const stTxt = s.logged_in === true ? "Connecté" : (s.logged_in === false ? "Non connecté" : s.source_label);
        return `<div class="u-row">
          <div class="u-who"><div class="v-label-inline">${vendorLogoSvg(s.engine, 15)}<span class="u-email">${esc(s.account_label)}</span></div>${renderChips(s)}</div>
          <div class="${stCls}">${esc(stTxt)}</div>
          ${renderResets(s, now)}${renderActs(s, refreshing, refreshingId, false)}
        </div>`;
      }).join("");
      sections.push(`<section class="u-vendor"><div class="u-vhead"><span class="u-vname">Autres</span></div>${rows}</section>`);
    }
  }

  const machines = activeFilter === "all" ? (data.machines || []) : [];
  if (machines.length) {
    const tbody = machines.map((m) => `<tr${m.online ? "" : ' class="u-off"'}>
      <td class="u-m">${esc(m.machine_id)}</td>
      ${renderMachineCell(m.machine_id, "codex", m.codex)}
      ${renderMachineCell(m.machine_id, "claude", m.claude)}
      ${renderMachineCell(m.machine_id, "antigravity", m.antigravity)}
      ${renderMachineCell(m.machine_id, "cursor", m.cursor)}
    </tr>`).join("");
    sections.push(`<section class="u-vendor"><div class="u-vhead"><span class="u-vname">Machines</span></div>
      <table class="u-table"><thead><tr><th>Machine</th><th><span class="v-label-inline">${vendorLogoSvg("codex", 14)}<span>Codex</span></span></th><th><span class="v-label-inline">${vendorLogoSvg("claude", 14)}<span>Claude</span></span></th><th><span class="v-label-inline">${vendorLogoSvg("antigravity", 14)}<span>Antigravity</span></span></th><th><span class="v-label-inline">${vendorLogoSvg("cursor", 14)}<span>Cursor</span></span></th></tr></thead><tbody>${tbody}</tbody></table>
    </section>`);
  }

  root.innerHTML = toolbar + `<div class="u-wrap">${sections.length ? sections.join("") : '<div class="empty-box">Aucun abonnement pour ce filtre.</div>'}</div>`;

  for (const b of root.querySelectorAll("[data-usage-filter]")) {
    b.onclick = () => onFilter(b.getAttribute("data-usage-filter"));
  }
  const forceBtn = document.getElementById("usageForceRefreshBtn");
  if (forceBtn) forceBtn.onclick = () => onRefresh(true, null);
  for (const rb of root.querySelectorAll("[data-refresh-sub]")) {
    rb.onclick = () => onRefresh(true, rb.getAttribute("data-refresh-sub"));
  }
  for (const mb of root.querySelectorAll("[data-manage-sub]")) {
    mb.onclick = () => {
      const sub = subById.get(mb.getAttribute("data-manage-sub"));
      if (sub && onManageAccount) onManageAccount(sub);
    };
  }
  const byMachine = new Map(machines.map((m) => [m.machine_id, m]));
  for (const td of root.querySelectorAll("[data-mcell-machine]")) {
    td.onclick = () => {
      const mid = td.getAttribute("data-mcell-machine");
      const eng = td.getAttribute("data-mcell-engine");
      const row = byMachine.get(mid);
      if (row && row[eng] && onManageCell) onManageCell(mid, eng, row[eng]);
    };
  }
  for (const ab of root.querySelectorAll("[data-open-accounts]")) {
    ab.onclick = () => { if (onOpenAccounts) onOpenAccounts(); };
  }
  for (const pb of root.querySelectorAll("[data-usage-plan-eng]")) {
    pb.onclick = () => {
      const eng = pb.getAttribute("data-usage-plan-eng");
      const key = pb.getAttribute("data-usage-plan-key");
      const sub = subs.find((s) => s.engine === eng && (s.account_email === key || s.account_id === key || s.id === key));
      const ya = sub ? findYieldAccount(data, sub) : null;
      if (onEditProfile) onEditProfile(eng, key, ya || { plan_label: sub && sub.plan_type });
    };
  }
  for (const rb of root.querySelectorAll("[data-usage-reset]")) {
    rb.onclick = () => {
      const sub = subById.get(rb.getAttribute("data-usage-reset"));
      if (!sub || !onTriggerReset) return;
      const ya = findYieldAccount(data, sub);
      onTriggerReset({
        engine: sub.engine,
        subscriptionId: sub.id,
        account: ya || {
          account_key: sub.account_email || sub.id,
          account_label: sub.account_label,
          plan_label: sub.plan_type,
          manual_resets_available: sub.manual_resets_available || 0,
          manual_reset_expirations: sub.manual_reset_expirations || [],
          reset_url: sub.engine === "claude" ? "https://claude.ai/settings/usage" : "https://chatgpt.com/codex/settings/usage",
        },
      });
    };
  }
}
