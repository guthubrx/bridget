import {
  actIntrospection24h,
  apiRequest,
  fetchInstanceSettings,
  fetchIntrospection24h,
  runIntrospection24h,
  saveInstanceSettings,
} from "./api.js";
import { computeActionItems, renderAccountsView } from "./views/accounts.js";
import { renderActivityView, resetActivityDagZoom } from "./views/activity.js";
import { renderMachinesView } from "./views/machines.js";
import { renderSettingsView } from "./views/settings.js";
import { renderUsageView, vendorSubs } from "./views/usage.js";
import {
  appliquerDeclinaisonBridget,
  humaniserTexteVisible,
  initialiserDeclinaisonBridget,
  lireIdGrammaireActif,
  pctWidthCls,
} from "./grammaire.js";

function setFillWidthPct(el, pct) {
  if (!el) return;
  for (const cls of [...el.classList]) {
    if (cls.startsWith("gk-w-")) el.classList.remove(cls);
  }
  el.classList.add(pctWidthCls(pct));
}

const UI_PREFS_KEY = "bridget_console_prefs_v1";
const mediaDark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
const initialUrlParams = new URLSearchParams(window.location.search);
const initialEmbedMode = (initialUrlParams.get("embed") === "drawer" || document.documentElement.getAttribute("data-embed") === "drawer") ? "drawer" : "full";
function loadBrowserUiPrefs() {
  try {
    const raw = localStorage.getItem(UI_PREFS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch { return {}; }
}
const savedPrefs = loadBrowserUiPrefs();
function saveBrowserUiPrefs() {
  if (state.embedMode === "drawer") return;
  try {
    localStorage.setItem(UI_PREFS_KEY, JSON.stringify({
      activeView: state.activeView,
      usageFilter: state.usageFilter,
      usageTab: state.usageTab,
      usageAnalyticsWindow: state.usageAnalyticsWindow,
      activityMulti: state.activityMulti,
      activityKind: state.activityKind,
      activityState: state.activityState,
      activityEngine: state.activityEngine,
      activityKairn: state.activityKairn,
      activitySort: state.activitySort,
      activityQuery: state.activityQuery,
      activityRailOpen: state.activityRailOpen,
      railExpanded,
    }));
    localStorage.setItem("bridget_usage_filter", state.usageFilter);
    localStorage.setItem("bridget_active_view", state.activeView);
    localStorage.setItem("bridget_rail_expanded", railExpanded ? "1" : "0");
  } catch {}
}
let state = {
  data: null,
  activityData: null,
  activityDetail: null,
  activitySelected: null, // { kind, id }
  activityPinnedDeepLink: false,
  activityStepId: null,
  activityMulti: Boolean(savedPrefs.activityMulti),
  activityKind: ["all", "graph", "task"].includes(savedPrefs.activityKind) ? savedPrefs.activityKind : "all",
  activityState: ["all", "active", "failed"].includes(savedPrefs.activityState) ? savedPrefs.activityState : "all",
  activityEngine: typeof savedPrefs.activityEngine === "string" && savedPrefs.activityEngine ? savedPrefs.activityEngine : "all",
  activityKairn: typeof savedPrefs.activityKairn === "string" && savedPrefs.activityKairn ? savedPrefs.activityKairn : "all",
  activitySort: ["recent", "oldest", "active", "duration", "cost"].includes(savedPrefs.activitySort) ? savedPrefs.activitySort : "recent",
  activityQuery: typeof savedPrefs.activityQuery === "string" ? savedPrefs.activityQuery : "",
  activityRailOpen: typeof savedPrefs.activityRailOpen === "boolean" ? savedPrefs.activityRailOpen : (initialEmbedMode !== "drawer"),
  activityWatermark: null,
  activityReplay: { enabled: false, index: 0, playing: false },
  activityLoading: false,
  activityError: null,
  embedMode: initialEmbedMode,
  machinesData: null,
  incidentsData: null,
  supportTickets: [],
  supportReglages: null,
  settingsData: null,
  instanceSettingsData: null,
  introspectionData: null,
  settingsTab: (initialUrlParams.get("view") === "settings" && (initialUrlParams.get("sub") || initialUrlParams.get("tab") || initialUrlParams.get("section"))) || "appearance",
  settingsFleetSub: "updates",
  settingsScope: "global",
  kairnTestResult: null,
  maintenanceData: null,
  updatesData: null,
  usageData: null,
  kairnCostsData: null,
  arbitrageData: null,
  usageFilter: (() => {
    if (typeof savedPrefs.usageFilter === "string" && savedPrefs.usageFilter) return savedPrefs.usageFilter;
    try { return localStorage.getItem("bridget_usage_filter") || "all"; } catch { return "all"; }
  })(),
  usageTab: (() => {
    const urlTab = initialUrlParams.get("tab");
    if (["cost", "tokens", "efficiency", "limits"].includes(urlTab)) return urlTab;
    if (["cost", "tokens", "efficiency", "limits"].includes(savedPrefs.usageTab)) return savedPrefs.usageTab;
    return "limits";
  })(),
  usageAnalyticsWindow: (() => {
    const urlWin = Number(initialUrlParams.get("window"));
    if ([1, 7, 30, 90].includes(urlWin)) return urlWin;
    const savedWin = Number(savedPrefs.usageAnalyticsWindow);
    return [1, 7, 30, 90].includes(savedWin) ? savedWin : 30;
  })(),
  usageAnalyticsMachine: "all",
  usageAnalyticsProvider: "all",
  usageAnalyticsBreakdown: "model",
  usageAnalyticsData: null,
  usageAnalyticsLoading: false,
  usageAnalyticsLoadedWindow: null,
  efficiencyStep: (() => {
    const s = initialUrlParams.get("step");
    return ["hour", "day", "month"].includes(s) ? s : null;
  })(),
  efficiencyProject: "all",
  efficiencyData: null,
  efficiencyLoading: false,
  efficiencyLoadedKey: null,
  efficiencySimParams: { produce_s_to_a_pct: 80, standalone_s_to_a_pct: 50, verify_s_to_a_pct: 100, escalation_to_s_pct: 20, preverify_a_to_b: true },
  efficiencySimResult: null,
  efficiencySimLoading: false,
  usageRefreshing: false,
  usageRefreshingId: null,
  activeView: "fleet",
  fleetSelectedId: null,
  fleetLayer: "health",
  fleetFullscreen: false,
  fleetLayout: (() => {
    try {
      const raw = localStorage.getItem("bridget_fleet_layout_v2");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return {
            preset: ["concentric", "horizontal", "vertical"].includes(parsed.preset) ? parsed.preset : "concentric",
            positions: (parsed.positions && typeof parsed.positions === "object") ? parsed.positions : {},
            viewport: (parsed.viewport && typeof parsed.viewport === "object") ? parsed.viewport : null,
            canvas_height: typeof parsed.canvas_height === "number" ? parsed.canvas_height : 460,
          };
        }
      }
    } catch {}
    return { preset: "concentric", positions: {}, viewport: null, canvas_height: 460 };
  })(),
  tsPeersData: null,
  snoozes: {},
  themePref: document.documentElement.getAttribute("data-theme-pref") || "system",
  lang: document.documentElement.getAttribute("data-lang-pref") === "en" ? "en" : "fr",
};
let navIdx = (window.history.state && typeof window.history.state.idx === "number") ? window.history.state.idx : 0;
let navMax = navIdx;
let usageAutoTimer = null;
let activityPollTimer = null;
let activityReplayTimer = null;
let activityPollInFlight = false;
let activityPollFailures = 0;
let activitySearchTimer = null;
let lastActivityRenderSig = "";
let loginCtx = { sessionId: null, pollTimer: null, offset: 0, authUrl: null, deviceCode: null, popup: null, running: false };
let deployCtx = { jobId: null, pollTimer: null, offset: 0, running: false };

function stopDeployPolling() {
  if (deployCtx.pollTimer) { clearInterval(deployCtx.pollTimer); deployCtx.pollTimer = null; }
}

function esc(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function closeLoginPopup() {
  if (loginCtx.popup && !loginCtx.popup.closed) { try { loginCtx.popup.close(); } catch {} }
  loginCtx.popup = null;
}

function stopLoginPolling() {
  if (loginCtx.pollTimer) { clearInterval(loginCtx.pollTimer); loginCtx.pollTimer = null; }
}

function resolveTheme(pref) {
  if (pref === "light" || pref === "dark") return pref;
  return mediaDark && mediaDark.matches ? "dark" : "light";
}

let socleAtelier = null;
let bridgetNavrailCtrl = null;
let syncThemeKitEnCours = false;

function initSocleAtelierBridget() {
  if (!window.AppShellKit?.initialiserSocleAtelier) return;
  try {
    socleAtelier = window.AppShellKit.initialiserSocleAtelier({
      cleStockageThemes: "bridget.themes",
      themeDefaut: "kairn-classique",
      modeDefaut: resolveTheme(state.themePref),
      styleIconesDefaut: "equilibre",
      surChangementTheme: (etat) => {
        if (syncThemeKitEnCours) return;
        document.documentElement.setAttribute("data-theme", etat.estSombre ? "dark" : "light");
        if (state.activeView === "energy" && state.usageData && typeof render === "function") render();
      },
    });
  } catch {}
}

function applyTheme(pref) {
  state.themePref = pref;
  const resolved = resolveTheme(pref);
  document.documentElement.setAttribute("data-theme-pref", pref);
  document.documentElement.setAttribute("data-theme", resolved);
  if (socleAtelier?.themeCtrl?.definirMode) {
    syncThemeKitEnCours = true;
    try { socleAtelier.themeCtrl.definirMode(resolved); } finally { syncThemeKitEnCours = false; }
  }
  for (const btn of document.querySelectorAll(".theme-opt[data-theme-value]")) {
    btn.setAttribute("aria-checked", String(btn.getAttribute("data-theme-value") === pref));
  }
  const lbl = document.getElementById("themeResolved");
  if (lbl) lbl.textContent = pref === "system" ? (resolved === "dark" ? "Système · Sombre actif" : "Système · Clair actif") : "";
  if (state.activeView === "energy" && state.usageData && typeof render === "function") render();
}

async function setThemePref(value) {
  applyTheme(value);
  try {
    await apiRequest("/api/ui-prefs", { method: "POST", body: JSON.stringify({ theme: value }) });
  } catch (e) {
    showFeedback("warn", "▲", `Thème appliqué mais non enregistré : ${e.message}`);
  }
}

function applyLangChrome() {
  const en = state.lang === "en";
  document.documentElement.lang = state.lang;
  document.documentElement.setAttribute("data-lang-pref", state.lang);
  const setTxt = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
  setTxt("langToggleBtn", en ? "EN" : "FR");
  setTxt("lblSearch", en ? "Search..." : "Rechercher...");
  setTxt("lblWorkspaces", en ? "WORKSPACES" : "ESPACES");
  setTxt("navLblFleet", en ? "Fleet & Servers" : "Flotte & Serveurs");
  setTxt("navLblActivity", en ? "Activity & Graphs" : "Activité & Graphes");
  setTxt("navLblEnergy", en ? "Energy & Routing" : "Énergie & Routage");
  setTxt("navLblActions", en ? "To verify" : "À vérifier");
  setTxt("navLblReportIncident", en ? "My incidents" : "Mes incidents");
  setTxt("navLblSettings", en ? "Settings" : "Paramètres");
  setTxt("navLblCollapse", railExpanded ? (en ? "Collapse menu" : "Replier le menu") : (en ? "Expand menu" : "Déplier le menu"));
  setTxt("lblRefresh", en ? "Refresh" : "Actualiser");
  setTxt("lblCopyLink", en ? "Copy link" : "Copier le lien");
  const cmdIn = document.getElementById("cmdkInput");
  if (cmdIn) cmdIn.placeholder = en ? "Jump to a machine, provider, graph or action..." : "Aller à une machine, un fournisseur, un graphe, une action...";
}

async function setLangPref(value) {
  const next = value === "en" ? "en" : "fr";
  state.lang = next;
  applyLangChrome();
  updateBreadcrumbs();
  render();
  try {
    await apiRequest("/api/ui-prefs", { method: "POST", body: JSON.stringify({ lang: next }) });
  } catch (e) {
    showFeedback("warn", "▲", `Langue appliquée mais non enregistrée : ${e.message}`);
  }
}

let railExpanded = true;
try {
  const savedRail = localStorage.getItem("bridget_rail_expanded");
  if (savedRail === "0") railExpanded = false;
} catch {}
function applySidebarState() {
  const sb = document.getElementById("mainSidebar");
  const sh = document.getElementById("appShell");
  const btn = document.getElementById("railCollapseBtn");
  if (sb) sb.classList.toggle("expanded", railExpanded);
  if (sh) {
    sh.classList.toggle("rail-expanded", railExpanded);
    sh.classList.toggle("is-navrail", !railExpanded);
  }
  if (btn) {
    btn.setAttribute("aria-expanded", String(railExpanded));
    const tip = railExpanded ? "Replier le menu" : "Déplier le menu";
    btn.title = tip;
    btn.setAttribute("data-tip", tip);
  }
}

function showFeedback(kind, icon, text) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const safeText = humaniserTexteVisible(text).replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const safeIcon = String(icon ?? "●").replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]));
  const toast = document.createElement("div");
  toast.className = `toast toast-${kind || "ok"}`;
  toast.innerHTML = `<span class="toast-ico" aria-hidden="true">${safeIcon}</span><span class="toast-msg">${safeText}</span><button class="toast-close" type="button" aria-label="Fermer">✕</button>`;

  while (stack.children.length >= 3) {
    stack.firstElementChild.remove();
  }
  stack.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add("is-visible"));

  const duration = kind === "err" ? 4800 : (kind === "warn" ? 3600 : 2600);
  let timer = null;
  const dismiss = () => {
    if (timer) { clearTimeout(timer); timer = null; }
    toast.classList.remove("is-visible");
    setTimeout(() => toast.remove(), 220);
  };
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(dismiss, duration);
  };
  toast.querySelector(".toast-close").onclick = dismiss;
  toast.addEventListener("mouseenter", () => { if (timer) { clearTimeout(timer); timer = null; } });
  toast.addEventListener("mouseleave", arm);
  arm();
}

function openModal(title, bodyHtml, footButtons, opts) {
  document.getElementById("modalTitle").textContent = title;
  const bodyEl = document.getElementById("modalBody");
  bodyEl.innerHTML = bodyHtml;
  bodyEl.scrollTop = 0;
  const card = document.querySelector("#modalBackdrop .modal-card");
  if (card) card.classList.toggle("modal-wide", Boolean(opts && opts.wide));
  const foot = document.getElementById("modalFoot");
  foot.innerHTML = "";
  for (const cfg of footButtons) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `btn${cfg.primary ? " primary" : ""}`;
    btn.textContent = cfg.label;
    btn.onclick = cfg.onClick;
    foot.appendChild(btn);
  }
  document.body.classList.add("modal-open");
  document.getElementById("modalBackdrop").classList.remove("hidden");
}

let batchCancelHook = null;

function closeModal() {
  if (batchCancelHook) {
    const fn = batchCancelHook;
    batchCancelHook = null;
    try { fn(); } catch {}
  }
  stopLoginPolling();
  closeLoginPopup();
  if (loginCtx.abort) { const abort = loginCtx.abort; loginCtx.abort = null; abort(); }
  if (loginCtx.running && loginCtx.sessionId) {
    const sid = loginCtx.sessionId;
    loginCtx.running = false;
    apiRequest("/api/login/cancel", { method: "POST", body: JSON.stringify({ session_id: sid }) }).catch(() => {});
  }
  loginCtx.sessionId = null;
  stopDeployPolling();
  if (deployCtx.running && deployCtx.jobId) {
    const jid = deployCtx.jobId;
    deployCtx.running = false;
    apiRequest("/api/clients/deploy/cancel", { method: "POST", body: JSON.stringify({ job_id: jid }) }).catch(() => {});
  }
  deployCtx.jobId = null;
  document.body.classList.remove("modal-open");
  const card = document.querySelector("#modalBackdrop .modal-card");
  if (card) card.classList.remove("modal-wide");
  document.getElementById("modalBackdrop").classList.add("hidden");
}

function openAuthPopup(url) {
  const w = 620, h = 760;
  const left = Math.max(40, Math.round((screen.width - w) / 2));
  const top = Math.max(40, Math.round((screen.height - h) / 2));
  const p = window.open(url, "bridget_oauth_popup", `width=${w},height=${h},left=${left},top=${top},noopener=no`);
  if (p) { loginCtx.popup = p; try { p.focus(); } catch {} }
  return p;
}

function loginWidgetsHtml(conn) {
  return `<div id="loginBanner" class="login-banner"><strong>Préparation de la session…</strong>Démarrage de la connexion sur ${esc(conn.machine_id)}.</div>
    <div id="loginDeviceBox" class="device-code-box hidden">
      <div class="device-code-meta"><span>Code à usage unique à saisir dans la fenêtre OpenAI</span><strong id="loginDeviceCode" class="device-code-value"></strong></div>
      <button class="btn primary" type="button" id="copyDeviceCodeBtn">Copier le code</button>
    </div>
    <div id="loginUrlRow" class="login-actions hidden"><button class="btn primary" type="button" id="openAuthUrlBtn">Ouvrir la page de connexion</button></div>
    <div id="loginKeychainBox" class="hidden u-flex-col-8">
      <div class="code-row">
        <input id="loginKeychainInput" type="password" placeholder="Mot de passe de la session macOS sur ${esc(conn.machine_id)} (non enregistré)" autocomplete="off" />
        <button class="btn primary" type="button" id="sendKeychainBtn">Déverrouiller</button>
      </div>
      <label class="row-sub u-label-check-row">
        <input id="loginKeychainPersist" type="checkbox" />
        <span>Garder le trousseau déverrouillé en veille sur ${esc(conn.machine_id)} (mode serveur worker)</span>
      </label>
      <div id="loginKeychainWarn" class="arb-note arb-note-warn hidden">
        <span><strong>Attention (sécurité macOS) :</strong> exécute <code>security set-keychain-settings</code> sans délai d'auto-verrouillage sur ${esc(conn.machine_id)} pour que Cursor, Claude et Antigravity restent utilisables en SSH même en veille. À n'activer que sur un Mac en lieu sûr dédié aux workers (réversible dans Trousseau d'accès).</span>
      </div>
    </div>
    <div id="loginCodeBox" class="code-row hidden">
      <input id="loginCodeInput" type="text" placeholder="Collez le code OAuth si la détection automatique ne l'a pas envoyé" autocomplete="off" />
      <button class="btn" type="button" id="pasteCodeBtn">Coller et envoyer</button>
      <button class="btn primary" type="button" id="sendCodeBtn">Envoyer</button>
    </div>
    <details id="loginLogDetails" class="tech-log"><summary>Journal technique</summary><pre id="loginLog" class="log-pre"></pre></details>`;
}

function setLoginBanner(cls, heading, sub) {
  const el = document.getElementById("loginBanner");
  if (!el) return;
  el.className = `login-banner${cls ? ` ${cls}` : ""}`;
  el.innerHTML = `<strong>${esc(heading)}</strong>${esc(sub)}`;
}

function setModalFootClose() {
  const foot = document.getElementById("modalFoot");
  if (!foot) return;
  foot.innerHTML = "";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn primary";
  btn.textContent = "Fermer";
  btn.onclick = closeModal;
  foot.appendChild(btn);
}

function looksLikeOAuthClipboardCode(engine, raw) {
  const s = String(raw || "").trim(), e = String(engine || "").toLowerCase(), p = s.split("#");
  if (s.length < 24 || s.length > 2048 || /\s/.test(s)) return false;
  if (e === "antigravity" || e === "gemini") return ((s.startsWith("4/0A") || s.startsWith("4/")) && s.length >= 30) || (s.startsWith("https://antigravity.google/oauth-callback?") && s.includes("code="));
  return e === "claude" && ((s.startsWith("https://platform.claude.com/oauth/code/callback?") && s.includes("code=")) || (p.length === 2 && p[0].length >= 20 && p[1].length >= 20 && /^[A-Za-z0-9._-]+$/.test(p[0]) && /^[A-Za-z0-9._-]+$/.test(p[1])));
}

// Déroule une session de connexion dans les widgets `login*` de la fenêtre ouverte.
// `keepPopup` garde la fenêtre OAuth ouverte pour la machine suivante d'un lot.
function runLoginSession(conn, logoutFirst, enableOnSuccess, { keepPopup = false } = {}) {
  stopLoginPolling();
  const popup = loginCtx.popup && !loginCtx.popup.closed ? loginCtx.popup : null;
  loginCtx = { sessionId: null, pollTimer: null, offset: 0, authUrl: null, deviceCode: null, popup, running: true, abort: null };
  return new Promise(async (resolve) => {
    let settled = false, clipCleanup = () => {};
    const finish = (result) => { if (settled) return; settled = true; clipCleanup(); loginCtx.abort = null; resolve(result); };
    loginCtx.abort = () => finish({ ok: false, cancelled: true, state: "Annulé" });
    try {
      const started = await apiRequest("/api/login/start", {
        method: "POST",
        body: JSON.stringify({
          connection_id: conn.connection_id,
          machine_id: conn.machine_id,
          logout_first: Boolean(logoutFirst),
          enable_on_success: Boolean(enableOnSuccess),
          open_in_browser: !(loginCtx.popup && !loginCtx.popup.closed),
        }),
      });
      if (settled) {
        apiRequest("/api/login/cancel", { method: "POST", body: JSON.stringify({ session_id: started.session_id }) }).catch(() => {});
        return;
      }
      loginCtx.sessionId = started.session_id;
      const openBtn = document.getElementById("openAuthUrlBtn");
      if (openBtn) openBtn.onclick = () => { if (loginCtx.authUrl) openAuthPopup(loginCtx.authUrl); };
      const copyDeviceBtn = document.getElementById("copyDeviceCodeBtn");
      if (copyDeviceBtn) {
        copyDeviceBtn.onclick = async () => {
          if (!loginCtx.deviceCode) return;
          try {
            await navigator.clipboard.writeText(loginCtx.deviceCode);
            copyDeviceBtn.textContent = "Code copié ✓";
            setTimeout(() => { if (copyDeviceBtn) copyDeviceBtn.textContent = "Copier le code"; }, 2000);
          } catch {
            const codeEl = document.getElementById("loginDeviceCode");
            if (codeEl && window.getSelection) {
              const r = document.createRange();
              r.selectNodeContents(codeEl);
              const sel = window.getSelection();
              sel.removeAllRanges();
              sel.addRange(r);
            }
          }
        };
      }
      const sendBtn = document.getElementById("sendCodeBtn"), pasteBtn = document.getElementById("pasteCodeBtn"), inputEl = document.getElementById("loginCodeInput");
      let browserCodeSent = false, clipWatcherArmed = false, clipEngine = conn.engine || "", initialClip = null;
      const submitOAuthCode = async (rawText, auto) => { const text = String(rawText || "").trim(); if (!loginCtx.sessionId || !text || browserCodeSent) return; browserCodeSent = true; if (inputEl) inputEl.value = ""; try { await apiRequest("/api/login/input", { method: "POST", body: JSON.stringify({ session_id: loginCtx.sessionId, text }) }); if (!keepPopup) closeLoginPopup(); const cb = document.getElementById("loginCodeBox"); if (cb) cb.classList.add("hidden"); setLoginBanner("", auto ? "Code détecté et envoyé automatiquement" : "Code envoyé…", `Finalisation de la session sur ${conn.machine_id}…`); } catch (e) { browserCodeSent = false; setLoginBanner("err", "Envoi impossible", e.message); } };
      const sendCode = () => submitOAuthCode(inputEl && inputEl.value, false);
      if (sendBtn) sendBtn.onclick = sendCode;
      if (inputEl) inputEl.onkeydown = (ev) => { if (ev.key === "Enter") sendCode(); };
      const tryBrowserClipboard = async (fromClick) => { if (settled || browserCodeSent || !loginCtx.sessionId || !navigator.clipboard || !navigator.clipboard.readText || (!fromClick && !clipWatcherArmed)) return; try { const clip = (await navigator.clipboard.readText() || "").trim(); if (!clip || (!fromClick && initialClip !== null && clip === initialClip)) return; if (looksLikeOAuthClipboardCode(clipEngine, clip)) await submitOAuthCode(clip, !fromClick); else if (fromClick && inputEl) { inputEl.value = clip; inputEl.focus(); setLoginBanner("warn", "Presse-papiers collé dans le champ", "Vérifiez le code puis cliquez sur « Envoyer »."); } } catch { if (fromClick && inputEl) { inputEl.focus(); setLoginBanner("warn", "Accès presse-papiers refusé par le navigateur", "Collez le code avec Cmd+V dans le champ ci-dessous puis appuyez sur Entrée."); } } };
      if (pasteBtn) pasteBtn.onclick = () => tryBrowserClipboard(true);
      const onClipWake = () => { if (!document.hidden && clipWatcherArmed && !browserCodeSent) tryBrowserClipboard(false); };
      window.addEventListener("focus", onClipWake); document.addEventListener("visibilitychange", onClipWake);
      const clipTimer = setInterval(() => { if (document.hasFocus()) onClipWake(); }, 1000);
      clipCleanup = () => { clearInterval(clipTimer); window.removeEventListener("focus", onClipWake); document.removeEventListener("visibilitychange", onClipWake); };
      if (navigator.clipboard && navigator.clipboard.readText && document.hasFocus()) navigator.clipboard.readText().then((t) => { initialClip = String(t || "").trim(); }).catch(() => {});

      const kcBtn = document.getElementById("sendKeychainBtn");
      const kcInput = document.getElementById("loginKeychainInput");
      const kcPersist = document.getElementById("loginKeychainPersist");
      const kcWarn = document.getElementById("loginKeychainWarn");
      if (kcPersist && kcWarn) {
        kcPersist.onchange = () => kcWarn.classList.toggle("hidden", !kcPersist.checked);
      }
      const sendKeychain = async () => {
        if (!loginCtx.sessionId || !kcInput || !kcInput.value) return;
        const text = kcInput.value;
        const persist = Boolean(kcPersist && kcPersist.checked);
        kcInput.value = "";
        try {
          await apiRequest("/api/login/input", { method: "POST", body: JSON.stringify({ session_id: loginCtx.sessionId, text, persist_keychain: persist }) });
          setLoginBanner("", `Déverrouillage du trousseau sur ${conn.machine_id}…`, persist ? "Déverrouillage + maintien ouvert en veille en cours…" : "Vérification en cours ; la connexion au fournisseur va s'enchaîner automatiquement.");
        } catch (e) { setLoginBanner("err", "Déverrouillage impossible", e.message); }
      };
      if (kcBtn) kcBtn.onclick = sendKeychain;
      if (kcInput) kcInput.onkeydown = (ev) => { if (ev.key === "Enter") sendKeychain(); };
      let kcPromptShown = false;

      const poll = async () => {
        if (!loginCtx.sessionId || settled) return;
        try {
          const res = await apiRequest(`/api/login/poll?session=${encodeURIComponent(loginCtx.sessionId)}&offset=${loginCtx.offset}`);
          if (settled) return;
          loginCtx.offset = res.next_offset || loginCtx.offset;
          if (res.chunk) {
            const pre = document.getElementById("loginLog");
            if (pre) { pre.textContent += res.chunk; pre.scrollTop = pre.scrollHeight; }
          }
          const kcBox = document.getElementById("loginKeychainBox");
          if (res.keychain_locked && !kcPromptShown) {
            kcPromptShown = true;
            if (kcBox) kcBox.classList.remove("hidden");
            setLoginBanner("warn", `Trousseau macOS verrouillé sur ${conn.machine_id}`, "En SSH, macOS verrouille son trousseau même si l'écran est allumé. Saisissez le mot de passe de votre session Mac ci-dessous (non enregistré, non journalisé) pour déverrouiller et poursuivre.");
            if (kcInput) try { kcInput.focus(); } catch {}
          } else if (!res.keychain_locked && kcPromptShown) {
            kcPromptShown = false;
            if (kcBox) kcBox.classList.add("hidden");
            if (res.running && !loginCtx.authUrl) {
              setLoginBanner("", `Trousseau déverrouillé sur ${conn.machine_id}`, "Lancement de la connexion fournisseur…");
            }
          }
          if (res.auth_url && res.auth_url !== loginCtx.authUrl) {
            loginCtx.authUrl = res.auth_url;
            if (loginCtx.popup && !loginCtx.popup.closed) {
              try { loginCtx.popup.location.href = loginCtx.authUrl; loginCtx.popup.focus(); } catch {}
            }
            const urlRow = document.getElementById("loginUrlRow");
            if (urlRow) urlRow.classList.remove("hidden");
            const isDeviceFlow = Boolean(res.device_code) || res.auth_url.includes("/device");
            const needsCode = res.engine !== "codex" && res.engine !== "cursor";
            if (needsCode) { clipEngine = res.engine || clipEngine; clipWatcherArmed = true; }
            const codeBox = document.getElementById("loginCodeBox");
            if (codeBox) codeBox.classList.toggle("hidden", !needsCode);
            if (isDeviceFlow) {
              setLoginBanner("", `Validez dans la fenêtre ouverte avec le code ci-dessous (${conn.machine_id})`, "Copiez le code à usage unique et collez-le sur la page OpenAI pour finaliser la connexion.");
            } else {
              setLoginBanner(
                "",
                needsCode ? `Validez dans la fenêtre ouverte puis cliquez « Copier » (${conn.machine_id})` : `Validez dans la fenêtre ouverte (${conn.machine_id})`,
                needsCode ? "Dès que vous copiez le code, Bridget l'envoie automatiquement à cette machine (ou collez-le ci-dessous)." : "La redirection navigateur est automatique pour cette connexion."
              );
            }
          }
          if (res.device_code && res.device_code !== loginCtx.deviceCode) {
            loginCtx.deviceCode = res.device_code;
            const deviceBox = document.getElementById("loginDeviceBox");
            const deviceCodeEl = document.getElementById("loginDeviceCode");
            if (deviceCodeEl) deviceCodeEl.textContent = res.device_code;
            if (deviceBox) deviceBox.classList.remove("hidden");
            setLoginBanner("", `Validez dans la fenêtre ouverte avec le code ci-dessous (${conn.machine_id})`, "Copiez le code à usage unique et collez-le sur la page OpenAI pour finaliser la connexion.");
          }
          if (res.running && res.code_auto_sent) {
            browserCodeSent = true;
            if (!keepPopup) closeLoginPopup();
            setLoginBanner("", "Code détecté et envoyé automatiquement", `Finalisation de la session sur ${conn.machine_id}…`);
            const codeBox = document.getElementById("loginCodeBox");
            if (codeBox) codeBox.classList.add("hidden");
          }
          if (!res.running) {
            loginCtx.running = false;
            stopLoginPolling();
            if (!keepPopup) closeLoginPopup();
            for (const id of ["loginUrlRow", "loginKeychainBox", "loginCodeBox", "loginDeviceBox"]) {
              const el = document.getElementById(id);
              if (el) el.classList.add("hidden");
            }
            const ok = res.exit_code === 0;
            if (!ok) {
              const det = document.getElementById("loginLogDetails");
              if (det) det.open = true;
            }
            finish({ ok, exitCode: res.exit_code, keychainFailed: Boolean(res.keychain_failed), who: res.logged_in_as || null, autoEnabled: Boolean(res.auto_enabled), state: ok ? "OK" : (res.keychain_failed ? "Trousseau verrouillé" : `code ${res.exit_code}`) });
          }
        } catch {}
      };
      loginCtx.pollTimer = setInterval(poll, 800);
      poll();
    } catch (e) {
      loginCtx.running = false;
      if (!keepPopup) closeLoginPopup();
      setLoginBanner("err", "Impossible de démarrer la connexion", e.message);
      finish({ ok: false, state: e.message || "Refusé" });
    }
  });
}

async function handleLogin(conn, logoutFirst, enableOnSuccess) {
  stopLoginPolling();
  closeLoginPopup();
  loginCtx = { sessionId: null, pollTimer: null, offset: 0, authUrl: null, deviceCode: null, popup: null, running: true, abort: null };
  openAuthPopup("about:blank");
  const title = `${logoutFirst ? "Changer de compte" : "Connexion"} · ${conn.account_label || conn.engine} (${conn.machine_id})`;
  openModal(title, loginWidgetsHtml(conn), [{ label: "Annuler", onClick: closeModal }]);
  const res = await runLoginSession(conn, logoutFirst, enableOnSuccess);
  if (res.cancelled) return;
  setModalFootClose();
  if (res.ok) {
    const who = res.who ? `Compte connecté : ${res.who}.` : "Session enregistrée et prête à l'emploi.";
    const extra = res.autoEnabled ? " Le nouveau compte dédié a été activé." : "";
    setLoginBanner("ok", "✓ Connexion réussie", who + extra);
  } else if (res.keychainFailed) {
    setLoginBanner("err", `✕ Trousseau macOS non déverrouillé (${conn.machine_id})`, "Mot de passe refusé ou annulé. Relancez la connexion et saisissez le mot de passe de votre session macOS sur cette machine.");
  } else if (res.exitCode !== undefined) {
    setLoginBanner("err", `✕ Connexion interrompue (code ${res.exitCode})`, "Ouvrez le journal technique ci-dessous pour voir le détail.");
  }
  loadStatus();
  if (state.activeView === "usage" || state.activeView === "energy") loadUsage(true, true);
}

// Connexion groupée : une seule fenêtre OAuth, machines traitées l'une après l'autre.
// L'ordre séquentiel garantit que le code copié depuis la page du fournisseur
// part vers la bonne machine (un code ne porte pas l'identité de son serveur).
async function handleBatchLogin(conns, forceLogoutFirst) {
  if (!conns || !conns.length) return;
  if (conns.length === 1) {
    const c = conns[0];
    const doLogout = typeof forceLogoutFirst === "boolean" ? forceLogoutFirst : c.auth_state === "authenticated";
    handleLogin(c, doLogout, false);
    return;
  }
  stopLoginPolling();
  closeLoginPopup();
  loginCtx = { sessionId: null, pollTimer: null, offset: 0, authUrl: null, deviceCode: null, popup: null, running: false, abort: null };
  openAuthPopup("about:blank");
  let cancelled = false;
  batchCancelHook = () => { cancelled = true; };
  const listHtml = conns.map((c, idx) =>
    `<div class="batch-item" id="blItem${idx}"><span><strong>${esc(c.machine_id)}</strong> · ${esc(c.account_label || c.engine)}${c.account_email ? ` <span class="row-sub">(${esc(c.account_email)})</span>` : ""}</span><span class="row-sub" id="blStat${idx}">En attente</span></div>`
  ).join("");
  const body = `<p>Une seule fenêtre de connexion s'ouvre. Bridget y charge chaque machine à son tour : validez le compte, cliquez « Copier » sur la page du fournisseur, puis la machine suivante s'affiche.</p>
    <div class="batch-list">${listHtml}</div>
    <div id="batchLoginWidgets"></div>`;
  const verb = forceLogoutFirst ? "Changement groupé" : "Connexion groupée";
  openModal(`${verb} · ${conns.length} profils`, body, [{ label: "Annuler", onClick: closeModal }]);
  let okCount = 0;
  const failures = [];
  for (let i = 0; i < conns.length; i += 1) {
    if (cancelled) break;
    const c = conns[i];
    const holder = document.getElementById("batchLoginWidgets");
    if (holder) holder.innerHTML = loginWidgetsHtml(c);
    const row = document.getElementById(`blItem${i}`);
    const st = document.getElementById(`blStat${i}`);
    if (row) row.classList.add("running");
    if (st) st.innerHTML = `<span class="spinner" aria-hidden="true"></span> En cours (${i + 1}/${conns.length})…`;
    const doLogout = typeof forceLogoutFirst === "boolean" ? forceLogoutFirst : c.auth_state === "authenticated";
    const r = await runLoginSession(c, doLogout, false, { keepPopup: true });
    if (r.cancelled || cancelled) break;
    if (row) { row.classList.remove("running"); row.classList.add(r.ok ? "done" : "err"); }
    if (st) st.textContent = r.ok ? `✓ ${r.who || "Connecté"}` : `✕ ${r.state}`;
    if (r.ok) okCount += 1; else failures.push(c.machine_id);
  }
  batchCancelHook = null;
  closeLoginPopup();
  if (cancelled) { loadStatus(); return; }
  const holder = document.getElementById("batchLoginWidgets");
  if (holder) holder.innerHTML = `<div id="loginBanner" class="login-banner"></div>`;
  setModalFootClose();
  if (failures.length === 0) {
    setLoginBanner("ok", `✓ ${okCount}/${conns.length} connexions réussies`, "Les comptes sont enregistrés sur chaque machine.");
  } else {
    setLoginBanner("warn", `▲ ${okCount}/${conns.length} connexions réussies`, `Échec sur : ${failures.join(", ")}. Relancez ces lignes seules pour voir leur journal.`);
  }
  showFeedback(failures.length ? "warn" : "ok", failures.length ? "▲" : "✓", `${verb} : ${okCount}/${conns.length} réussies.`);
  loadStatus();
  if (state.activeView === "usage" || state.activeView === "energy") loadUsage(true, true);
}

function handleOpenPrepare() {
  if (!state.data) return;
  const candidates = (state.data.connections || []).filter((c) => !c.managed && c.auth_state !== "machine_unreachable");
  if (!candidates.length) { showFeedback("warn", "▲", "Aucune machine joignable pour préparer un compte."); return; }
  const opts = candidates.map((c) =>
    `<option value="${esc(c.machine_id)}|${esc(c.connection_id)}">${esc(c.machine_id)} · ${esc(c.account_label || c.engine)} (${esc(c.connection_id)})</option>`
  ).join("");
  const body = `<p>Crée un compte isolé (profil dédié) puis lance immédiatement la connexion fournisseur.</p>
    <div class="field"><label for="prepSource">Machine et fournisseur</label><select id="prepSource">${opts}</select></div>
    <div class="field"><label for="prepName">Nom du compte (minuscules, chiffres, - ou _)</label><input id="prepName" type="text" placeholder="ex. perso, pro, backup" autocomplete="off" /></div>
    <div id="prepMsg" class="row-sub"></div>`;
  openModal("Ajouter un compte dédié", body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: "Préparer et connecter",
      primary: true,
      onClick: async () => {
        const val = document.getElementById("prepSource").value;
        const [machineId, fromConn] = val.split("|");
        const newId = document.getElementById("prepName").value.trim().toLowerCase();
        const msgEl = document.getElementById("prepMsg");
        if (!newId) { msgEl.textContent = "Indiquez un nom court (ex. perso)."; return; }
        msgEl.textContent = `Préparation sur ${machineId}…`;
        try {
          const res = await apiRequest("/api/prepare", {
            method: "POST",
            body: JSON.stringify({ machine_id: machineId, from_connection_id: fromConn, new_id: newId }),
          });
          await loadStatus();
          handleLogin({ connection_id: res.connection_id, machine_id: res.machine_id, engine: res.engine, account_label: `${res.engine} (${newId})` }, false, true);
        } catch (e) { msgEl.textContent = e.message; }
      },
    },
  ]);
}

async function handleTogglePreview(conn) {
  const action = conn.enabled ? "disable" : "enable";
  const verb = action === "enable" ? "Activer" : "Désactiver";
  try {
    const preview = await apiRequest("/api/accounts/preview", {
      method: "POST",
      body: JSON.stringify({ connection_id: conn.connection_id, machine_id: conn.machine_id, action }),
    });
    const body = `<p>Vérifiez la portée exacte avant d'écrire dans le registre.</p>
      <dl class="kv">
        <dt>Action</dt><dd>${verb} <code>${conn.connection_id}</code></dd>
        <dt>Propriétaire</dt><dd>${preview.owner_badge}</dd>
        <dt>Registre</dt><dd><code>${preview.registry_path}</code></dd>
        <dt>Champs modifiés</dt><dd><code>routing_policy.connections[].enabled</code>, <code>routing_policy.revision</code></dd>
        <dt>Empreinte SHA-256</dt><dd><code>${preview.expected_sha256.slice(0, 16)}…</code></dd>
      </dl>`;
    openModal(`${verb} le compte`, body, [
      { label: "Annuler", onClick: closeModal },
      {
        label: `Confirmer (${verb.toLowerCase()})`,
        primary: true,
        onClick: async () => {
          closeModal();
          try {
            const res = await apiRequest("/api/accounts/apply", {
              method: "POST",
              body: JSON.stringify({ preview_id: preview.preview_id }),
            });
            showFeedback("ok", "✓", res.ui_state || "Enregistré et relu - prise en compte à confirmer");
            await loadStatus();
          } catch (e) {
            const st = e.payload && e.payload.ui_state ? e.payload.ui_state : `Refusé : ${e.message}`;
            showFeedback(e.status === 409 ? "warn" : "err", e.status === 409 ? "▲" : "✕", st);
          }
        },
      },
    ]);
  } catch (e) {
    const st = e.payload && e.payload.ui_state ? e.payload.ui_state : `Refusé : ${e.message}`;
    showFeedback("err", "✕", st);
  }
}

function handleShowCli(conn) {
  const cmd = conn.cli_hint || `bridget accounts list --registry ${conn.registry_path || "<registre>"}`;
  const body = `<p>Cette cible est en <strong>lecture seule</strong> dans ce premier lot (ou relève d'une action CLI dédiée).</p>
    <dl class="kv">
      <dt>Machine</dt><dd>${conn.machine_id}</dd>
      <dt>Propriétaire</dt><dd>${conn.owner_badge || "Propriétaire indéterminé · Lecture seule"}</dd>
      <dt>Registre</dt><dd><code>${conn.registry_path || "non attesté"}</code></dd>
    </dl>
    <div class="cmd-box"><code>${cmd.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]))}</code></div>`;
  openModal("Commande CLI de référence", body, [{ label: "Fermer", primary: true, onClick: closeModal }]);
}

function handleOpenAddServerModal() {
  let preflightData = null;
  let previewData = null;
  let selectedIsSelfOwner = null;
  const body = `<p>Ajoutez un serveur via Tailscale ou en connexion SSH classique, avec détection du port (22 / 2222) et rechargement à chaud.</p>
    <div id="addSrvTsWrap">
      <div class="form-sec-note" id="addSrvTsHint">Recherche des machines Tailscale… (optionnel, SSH classique toujours disponible)</div>
      <div id="addSrvTsPeers" class="ts-peers"></div>
    </div>
    <div class="form-sec">
      <div class="form-sec-head"><span class="form-sec-title">Connexion SSH</span><span class="form-sec-note">Tailscale ou adresse classique</span></div>
      <div class="field-grid-2">
        <div class="field"><label for="addSrvId">Nom du serveur (alias)</label><input id="addSrvId" type="text" placeholder="ex. ines, masquiia" autocomplete="off" /></div>
        <div class="field"><label for="addSrvDisp">Libellé affiché (optionnel)</label><input id="addSrvDisp" type="text" placeholder="ex. Inès" autocomplete="off" /></div>
      </div>
      <div class="field-grid-3">
        <div class="field"><label for="addSrvHost">Adresse IP ou nom d'hôte</label><input id="addSrvHost" type="text" placeholder="ex. 100.68.151.98 ou 192.168.1.55" autocomplete="off" /></div>
        <div class="field"><label for="addSrvUser">Utilisateur SSH</label><input id="addSrvUser" type="text" placeholder="ex. moi, invite" autocomplete="off" /></div>
        <div class="field"><label for="addSrvPort">Port SSH</label><input id="addSrvPort" type="number" placeholder="Auto 22/2222" min="1" max="65535" /></div>
      </div>
      <div class="form-actions-row">
        <button class="btn" type="button" id="addSrvPreflightBtn">Tester SSH &amp; pré-vol</button>
        <button class="btn subtle" type="button" id="addSrvSshOnlyBtn">SSH seul…</button>
        <span id="addSrvProbeStatus" class="form-sec-note"></span>
      </div>
      <div id="addSrvPreflightBox" class="preflight-box hidden"></div>
    </div>
    <div class="form-sec">
      <div class="form-sec-head"><span class="form-sec-title">Compte Unix sur le serveur</span></div>
      <div class="choice-list">
        <label class="mode-card"><input type="radio" name="addSrvUnix" value="current" checked /><div><strong>Compte SSH actuel</strong><small>Utilise le compte saisi ci-dessus (aucun sudo requis).</small></div></label>
        <label class="mode-card" id="addSrvDedLabel"><input type="radio" name="addSrvUnix" value="dedicated" id="addSrvUnixDed" /><div><strong>Compte Unix dédié (droits 0700)</strong><small>Isole vos fichiers dans un compte Linux séparé (nécessite sudo sans mot de passe).</small><div class="choice-sub-input"><input id="addSrvDedUser" type="text" value="bridget_francois" placeholder="ex. bridget_francois" aria-label="Nom du compte Unix dédié" /></div></div></label>
      </div>
      <div id="addSrvSudoNote" class="form-sec-note"></div>
    </div>
    <div class="form-sec">
      <div class="form-sec-head"><span class="form-sec-title">Protection des skills et conversations</span><span class="form-sec-note">Combinable avec le compte Unix</span></div>
      <div class="choice-list">
        <label class="mode-card"><input type="radio" name="addSrvProt" value="standard" /><div><strong>Standard dans $HOME</strong><small>Profils classiques (~/.claude, ~/.codex). Adapté à vos propres machines.</small></div></label>
        <label class="mode-card"><input type="radio" name="addSrvProt" value="encrypted" checked /><div><strong>Protégé (skills en RAM /dev/shm + coffre chiffré)</strong><small>Skills filtrés en RAM et conversations dans un coffre gocryptfs/hdiutil (clé gardée uniquement sur cartae, aucun impact sur ~/.claude et ~/.codex existants). Données actives en clair en RAM pendant l'exécution.</small></div></label>
      </div>
    </div>
    <div id="addSrvPreviewBox" class="preflight-box hidden"></div>
    <div id="addSrvMsg" class="form-sec-note"></div>`;

  const isEncrypted = () => {
    const el = document.querySelector('input[name="addSrvProt"]:checked');
    return !el || el.value === "encrypted";
  };
  const dedicatedUser = () => {
    const el = document.querySelector('input[name="addSrvUnix"]:checked');
    if (!el || el.value !== "dedicated") return undefined;
    const v = (document.getElementById("addSrvDedUser").value || "").trim();
    return v || "bridget_francois";
  };
  const buildPayload = (withSha) => {
    const id = document.getElementById("addSrvId").value.trim();
    const disp = document.getElementById("addSrvDisp").value.trim();
    const host = document.getElementById("addSrvHost").value.trim();
    const portRaw = Number(document.getElementById("addSrvPort").value);
    const port = portRaw > 0 ? portRaw : (preflightData && preflightData.detected_port ? preflightData.detected_port : undefined);
    const engines = preflightData && preflightData.detected_engines && preflightData.detected_engines.length
      ? preflightData.detected_engines : ["codex", "claude"];
    const p = {
      machine_id: id,
      ssh_host: id,
      ssh_hostname: host || undefined,
      ssh_port: port,
      display_name: disp || undefined,
      encrypted_vault: isEncrypted(),
      dedicated_unix_user: dedicatedUser(),
      remote_os: preflightData ? preflightData.os : "Linux",
      remote_user: preflightData ? preflightData.remote_user : (document.getElementById("addSrvUser").value.trim() || "moi"),
      remote_home: preflightData ? preflightData.remote_home : undefined,
      engines,
    };
    if (withSha && previewData && previewData.registry_sha256) p.expected_sha256 = previewData.registry_sha256;
    return p;
  };

  openModal("Ajouter un serveur", body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: "Aperçu avant ajout",
      onClick: async () => {
        const msg = document.getElementById("addSrvMsg");
        const box = document.getElementById("addSrvPreviewBox");
        msg.textContent = "Calcul de l'aperçu sur le maître…";
        try {
          previewData = await apiRequest("/api/machines/add/preview", { method: "POST", body: JSON.stringify(buildPayload(false)) });
          const pl = previewData.plan || {};
          const ded = pl.dedicated_unix_user ? ` · compte Unix dédié <code>${esc(pl.dedicated_unix_user)}</code>` : "";
          const vp = pl.vault_paths ? `<br><strong>Coffre chiffré :</strong> <code>${esc(pl.vault_paths.cipher)}</code> · <strong>Skills RAM :</strong> <code>${esc(pl.vault_paths.skills_ram)}</code>` : "";
          box.innerHTML = `<strong>Aperçu validé</strong> · ${esc(pl.mode_label || pl.mode)}${ded} · agents : <code>${esc((pl.allowed_agent_types || []).join(", "))}</code>${vp}<br><span class="row-sub">Empreinte registre : <code>${esc((previewData.registry_sha256 || "").slice(0, 16))}…</code></span>`;
          box.classList.remove("hidden");
          box.scrollIntoView({ behavior: "smooth", block: "nearest" });
          msg.textContent = "Prêt à appliquer (avec rechargement à chaud automatique).";
        } catch (e) { previewData = null; box.classList.add("hidden"); msg.textContent = e.message; }
      },
    },
    {
      label: "Ajouter et recharger",
      primary: true,
      onClick: async () => {
        const msg = document.getElementById("addSrvMsg");
        if (!previewData || !previewData.registry_sha256) {
          msg.textContent = "Cliquez d'abord sur « Aperçu avant ajout » pour verrouiller l'empreinte du registre.";
          return;
        }
        msg.textContent = "Ajout atomique dans agents.json et rechargement à chaud…";
        try {
          const res = await apiRequest("/api/machines/add/apply", { method: "POST", body: JSON.stringify(buildPayload(true)) });
          const hr = res.hot_reload && res.hot_reload.reloaded ? " · registre rechargé à chaud" : "";
          const mid = res.registry && res.registry.machine_id || "";
          closeModal();
          showFeedback("ok", "✓", `Serveur ${mid} ajouté (${res.registry && res.registry.mode_label || ""})${hr}. Utilisez « Installer / démarrer worker » sur sa carte pour démarrer le worker distant.`);
          loadMachines(true);
          loadStatus();
        } catch (e) { msg.textContent = e.message; }
      },
    },
  ], { wide: true });

  document.getElementById("addSrvSshOnlyBtn").onclick = () => { closeModal(); handleOpenSshModal(null); };
  document.getElementById("addSrvHost").oninput = () => { selectedIsSelfOwner = null; };
  const dedInputInit = document.getElementById("addSrvDedUser");
  if (dedInputInit) {
    dedInputInit.onfocus = () => {
      const r = document.getElementById("addSrvUnixDed");
      if (r && !r.disabled) r.checked = true;
    };
  }

  (async () => {
    const hint = document.getElementById("addSrvTsHint");
    const peersEl = document.getElementById("addSrvTsPeers");
    if (!hint || !peersEl) return;
    try {
      const ts = await apiRequest("/api/machines/tailscale-peers", { method: "GET" });
      const peers = (ts && ts.peers) || [];
      if (!ts || !ts.available || !peers.length) {
        hint.textContent = "Tailscale non détecté ou aucun pair disponible : saisissez une connexion SSH classique ci-dessous.";
        return;
      }
      hint.textContent = "Machines Tailscale détectées (cliquez pour pré-remplir, ou saisissez une connexion SSH classique) :";
      peersEl.innerHTML = peers.map((p, idx) => {
        const dot = `<span class="ts-dot ${p.online ? "on" : "off"}" aria-hidden="true"></span>`;
        const tag = p.already_in_federation ? "Déjà fédéré" : (p.is_self_owner ? "À vous" : "Tiers");
        const cls = p.already_in_federation ? "ts-chip is-fed" : "ts-chip";
        return `<button type="button" class="${cls}" data-ts-idx="${idx}" title="${esc(p.owner_login || "")} · ${esc(p.ipv4)}">${dot}<strong>${esc(p.hostname)}</strong><span class="ts-tag">${esc(tag)}</span></button>`;
      }).join("");
      peersEl.querySelectorAll("[data-ts-idx]").forEach((btn) => {
        btn.onclick = () => {
          const p = peers[Number(btn.dataset.tsIdx)];
          if (!p) return;
          document.getElementById("addSrvId").value = p.hostname;
          document.getElementById("addSrvHost").value = p.ipv4;
          document.getElementById("addSrvPort").value = "";
          const userEl = document.getElementById("addSrvUser");
          userEl.value = p.is_self_owner ? "moi" : "";
          selectedIsSelfOwner = Boolean(p.is_self_owner);
          const protVal = p.is_self_owner ? "standard" : "encrypted";
          const protRadio = document.querySelector(`input[name="addSrvProt"][value="${protVal}"]`);
          if (protRadio) protRadio.checked = true;
          peersEl.querySelectorAll(".ts-chip").forEach((c) => c.classList.remove("is-selected"));
          btn.classList.add("is-selected");
          const st = document.getElementById("addSrvProbeStatus");
          if (st) st.textContent = p.is_self_owner ? "Pré-rempli (votre machine Tailscale)." : `Serveur tiers (${p.owner_login || "externe"}) : indiquez l'utilisateur SSH puis testez.`;
        };
      });
    } catch {
      hint.textContent = "Détection Tailscale indisponible : saisissez une connexion SSH classique ci-dessous.";
    }
  })();

  document.getElementById("addSrvPreflightBtn").onclick = async () => {
    const id = document.getElementById("addSrvId").value.trim();
    const st = document.getElementById("addSrvProbeStatus");
    const box = document.getElementById("addSrvPreflightBox");
    const sudoNote = document.getElementById("addSrvSudoNote");
    if (!id) { st.textContent = "Indiquez d'abord le nom du serveur."; return; }
    st.textContent = "Sonde SSH (port auto 22 / 2222) et pré-vol…";
    try {
      const host = document.getElementById("addSrvHost").value.trim();
      const portRaw = Number(document.getElementById("addSrvPort").value);
      preflightData = await apiRequest("/api/machines/preflight", {
        method: "POST",
        body: JSON.stringify({
          ssh_target: id,
          hostname: host || undefined,
          user: document.getElementById("addSrvUser").value.trim() || undefined,
          port: portRaw > 0 ? portRaw : undefined,
          ipv4_only: true,
          is_self_owner: selectedIsSelfOwner === null ? undefined : selectedIsSelfOwner,
        }),
      });
      if (preflightData.detected_port && !portRaw) {
        document.getElementById("addSrvPort").value = String(preflightData.detected_port);
      }
      const ep = preflightData.existing_profiles || {};
      const warns = (preflightData.warnings || []).map((w) => `<div class="u-text-warn">▲ ${esc(w)}</div>`).join("");
      box.innerHTML = `<strong>${esc(preflightData.os)} ${esc(preflightData.arch)}</strong> · port <code>${esc(preflightData.detected_port || 22)}</code> · utilisateur <code>${esc(preflightData.remote_user)}</code> (<code>${esc(preflightData.remote_home)}</code>)<br>`
        + `CLIs : <code>${esc((preflightData.detected_engines || []).join(", ") || "aucun")}</code> · sudo sans mot de passe : <strong>${preflightData.has_sudo_nopass ? "oui" : "non"}</strong> · coffre <code>${esc(preflightData.vault_tool)}</code> : ${preflightData.vault_tool_ready ? "prêt" : "absent"} · /dev/shm : ${esc(preflightData.shm_free_mb)} Mio<br>`
        + `Profils présents : Claude ${ep.claude ? "oui" : "non"}, Codex ${ep.codex ? "oui" : "non"}${warns}`;
      box.classList.remove("hidden");

      const dedRadio = document.getElementById("addSrvUnixDed");
      const dedInput = document.getElementById("addSrvDedUser");
      const canDed = Boolean(preflightData.can_create_dedicated_user);
      if (dedRadio) dedRadio.disabled = !canDed;
      if (dedInput) dedInput.disabled = !canDed;
      const recUnix = canDed && preflightData.recommended_unix_account === "dedicated_user" ? "dedicated" : "current";
      const unixRadio = document.querySelector(`input[name="addSrvUnix"][value="${recUnix}"]`);
      if (unixRadio) unixRadio.checked = true;
      if (sudoNote) {
        sudoNote.textContent = canDed
          ? "sudo sans mot de passe détecté : vous pouvez isoler dans un compte Unix dédié (combinable avec le coffre chiffré)."
          : "sudo absent sans mot de passe : le compte SSH actuel sera utilisé (le coffre chiffré fonctionne sans sudo).";
      }
      const recProt = preflightData.recommended_protection === "standard" ? "standard" : "encrypted";
      const protRadio = document.querySelector(`input[name="addSrvProt"][value="${recProt}"]`);
      if (protRadio) protRadio.checked = true;
      st.textContent = `Pré-vol réussi (port ${preflightData.detected_port || 22}).`;
    } catch (e) { preflightData = null; box.classList.add("hidden"); st.textContent = e.message; }
  };
}

async function handleReloadRegistry() {
  try {
    const res = await apiRequest("/api/registry/reload", { method: "POST" });
    const count = (res.machines || []).length;
    showFeedback("ok", "✓", `Registre rechargé à chaud (${count} machines actives, aucun redémarrage).`);
    loadMachines(true);
    loadStatus();
  } catch (e) { showFeedback("err", "✕", e.message); }
}

async function handleInstallWorker(machine) {
  showFeedback("ok", "…", `Installation et démarrage du worker sur ${machine.machine_id} (compte dédié si demandé, binaire, secret 0600, service systemd)…`);
  try {
    const res = await apiRequest("/api/machines/install-worker", {
      method: "POST",
      body: JSON.stringify({ machine_id: machine.machine_id }),
    });
    const steps = (res.steps || []).map((s) => `${s.step}: ${s.active || s.status}`).join(" · ");
    showFeedback("ok", "✓", `Worker installé sur ${machine.machine_id} (${res.effective_user || "?"}) : ${steps}`);
    loadMachines(true);
    loadStatus();
  } catch (e) { showFeedback("err", "✕", e.message); }
}

async function handleVaultAction(machine, action) {
  const labels = { status: "État du coffre", unlock: "Déverrouillage du coffre", lock: "Verrouillage et purge RAM", sync_skills: "Synchronisation des skills en RAM" };
  showFeedback("ok", "…", `${labels[action] || action} sur ${machine.machine_id}…`);
  try {
    const res = await apiRequest("/api/machines/vault", {
      method: "POST",
      body: JSON.stringify({ machine_id: machine.machine_id, action }),
    });
    if (action === "status") {
      const st = res.mounted ? "déverrouillé" : "verrouillé";
      showFeedback("ok", "●", `Coffre ${machine.machine_id} (${res.backend || "?"}) : ${st} · ${res.skills_count || 0} skills en RAM (${res.skills_kb || 0} Kio) · coffre chiffré ${res.cipher_kb || 0} Kio.`);
    } else if (action === "sync_skills") {
      showFeedback("ok", "✓", `Skills synchronisés sur ${machine.machine_id} : ${res.files_synced} fichiers (${res.total_mib} Mio) dans ${res.target_path}.`);
    } else if (action === "unlock") {
      showFeedback("ok", "✓", `Coffre ${machine.machine_id} déverrouillé (clé conservée uniquement sur le maître).`);
    } else {
      showFeedback("ok", "✓", `Coffre ${machine.machine_id} verrouillé et skills RAM purgés.`);
    }
  } catch (e) { showFeedback("err", "✕", e.message); }
}

function copyTextWithToast(text, okLabel) {
  if (!text) return;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showFeedback("ok", "✓", okLabel || "Copié dans le presse-papiers."),
      () => showFeedback("warn", "▲", text),
    );
  } else {
    showFeedback("warn", "▲", text);
  }
}

function handleOpenSshModal(existing) {
  const alias = existing ? existing.machine_id : "";
  const host = existing && existing.ssh_hostname ? existing.ssh_hostname : "";
  const user = existing && existing.ssh_user ? existing.ssh_user : "";
  const port = existing && existing.ssh_port ? existing.ssh_port : 22;
  const pubkey = (state.machinesData && state.machinesData.local_ssh_pubkey) || "";
  const body = `<p>Ajoute ou met à jour l'entrée dans <code>~/.ssh/config</code> (droits 0600) puis teste immédiatement la connexion SSH.</p>
    <div class="field"><label for="sshAlias">Nom de la machine (alias Bridget)</label><input id="sshAlias" type="text" value="${esc(alias)}" placeholder="ex. macbook-m1, vps-gpu" autocomplete="off" /></div>
    <div class="field-inline">
      <div class="field"><label for="sshHost">Adresse (IP, nom .home ou Tailscale)</label><input id="sshHost" type="text" value="${esc(host)}" placeholder="ex. 192.168.1.51 ou macbook.home" autocomplete="off" /></div>
      <div class="field"><label for="sshPort">Port</label><input id="sshPort" type="number" value="${esc(port)}" min="1" max="65535" /></div>
    </div>
    <div class="field"><label for="sshUser">Utilisateur SSH * (obligatoire)</label><input id="sshUser" type="text" value="${esc(user)}" placeholder="ex. francois, ubuntu" required autocomplete="off" /></div>
    <label class="check-line"><input type="checkbox" id="sshIpv4" checked /> Forcer IPv4 (évite les adresses IPv6 obsolètes sur réseau local)</label>
    <div id="sshMsg" class="row-sub"></div>`;
  openModal(existing ? `Configurer SSH · ${alias}` : "Ajouter une machine", body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: "Enregistrer et tester",
      primary: true,
      onClick: async () => {
        const msg = document.getElementById("sshMsg");
        const userEl = document.getElementById("sshUser");
        const userVal = (userEl.value || "").trim();
        if (!userVal) {
          userEl.classList.add("is-invalid");
          userEl.focus();
          msg.textContent = "Renseignez l'utilisateur SSH (aucun utilisateur par défaut).";
          return;
        }
        userEl.classList.remove("is-invalid");
        msg.textContent = "Enregistrement dans ~/.ssh/config et test SSH…";
        try {
          const res = await apiRequest("/api/machines/ssh-add", {
            method: "POST",
            body: JSON.stringify({
              alias: document.getElementById("sshAlias").value.trim(),
              hostname: document.getElementById("sshHost").value.trim(),
              user: userVal,
              port: Number(document.getElementById("sshPort").value) || 22,
              ipv4_only: document.getElementById("sshIpv4").checked,
              accept_host_key: true,
            }),
          });
          if (res.status === "connected") {
            closeModal();
            showFeedback("ok", "✓", res.ui_state);
            loadMachines(true);
            loadStatus();
          } else {
            msg.innerHTML = `<div class="ssh-diag-box u-mt-8">
              <div class="ssh-diag-title">✕ ${esc(res.ui_state || "Connexion SSH refusée")}</div>
              ${res.detail ? `<div class="ssh-diag-raw">${esc(res.detail)}</div>` : ""}
              <div class="ssh-diag-actions">
                ${pubkey ? `<button class="btn sm" type="button" id="sshModalCopyPub">Copier ma clé publique SSH</button>` : ""}
                ${res.copy_key_hint ? `<button class="btn sm" type="button" id="sshModalCopyId">Copier ssh-copy-id</button>` : ""}
              </div>
            </div>`;
            const bPub = document.getElementById("sshModalCopyPub");
            if (bPub) bPub.onclick = () => copyTextWithToast(pubkey, "Clé publique SSH locale copiée.");
            const bId = document.getElementById("sshModalCopyId");
            if (bId) bId.onclick = () => copyTextWithToast(res.copy_key_hint, "Commande ssh-copy-id copiée.");
            loadMachines(true);
          }
        } catch (e) { msg.textContent = e.message; }
      },
    },
  ]);
  const userElInit = document.getElementById("sshUser");
  if (userElInit) {
    userElInit.oninput = () => userElInit.classList.remove("is-invalid");
    if (existing && !existing.reachable && existing.ssh_error_kind === "auth_denied") {
      setTimeout(() => { userElInit.focus(); userElInit.select(); }, 40);
    }
  }
}

// Spec 320 : aperçu sans effet, puis retrait/suppression confirmé par le nom exact (supporte serveur sans accès SSH).
async function handleRemoveMachine(machineOrId) {
  const id = typeof machineOrId === "string" ? machineOrId : machineOrId.machine_id;
  const reachable = typeof machineOrId === "object" ? !!machineOrId.reachable : false;
  const inFed = typeof machineOrId === "object" ? machineOrId.in_federation !== false : true;
  openModal(`Supprimer ${id}`, `<p>Lecture des éléments présents sur le maître et en local…</p>`, [{ label: "Fermer", onClick: closeModal }]);
  let plan;
  try {
    plan = await apiRequest("/api/machines/remove/preview", { method: "POST", body: JSON.stringify({ machine_id: id }) });
  } catch (e) {
    openModal(`Supprimer ${id}`, `<p>${esc(e.message)}</p><p>Rien n'a été modifié.</p>`, [{ label: "Fermer", primary: true, onClick: closeModal }]);
    return;
  }
  const r = plan.registry || {}, ssh = plan.ssh_config || {}, fed = plan.federation || {};
  const list = (xs) => (xs && xs.length ? xs.map((x) => `<code>${esc(x)}</code>`).join(", ") : "aucune");
  const step = { to_remove: "sera retirée", absent: "absente" };
  const sshLabel = ssh.state === "to_remove"
    ? `${list(ssh.aliases)}${ssh.hostname ? ` (${esc(ssh.hostname)})` : ""}`
    : "absente";
  const opts = [
    fed.state === "to_remove" ? `<label class="u-label-check-start"><input id="removeLocalOnly" type="checkbox"${!reachable ? " checked" : ""} /><span>Serveur disparu / sans accès SSH : purger le tunnel localement sur le maître sans le contacter</span></label>` : "",
    ssh.state === "to_remove" ? `<label class="u-label-check-start"><input id="removeSshCfg" type="checkbox"${!inFed || !reachable ? " checked" : ""} /><span>Supprimer aussi l'entrée SSH locale (<code>~/.ssh/config</code>, sauvegarde automatique)</span></label>` : "",
  ].filter(Boolean).join("");
  const body = `<p>Les éléments cochés pour <strong>${esc(id)}</strong> seront retirés. Ses tâches, résultats, fichiers et clés SSH sont conservés.</p>
    <dl class="kv">
      <dt>Registre maître</dt><dd>${r.state === "absent" ? "déjà absent" : `connexions : ${list(r.connections)} · agents : ${list(r.agent_types_removed)}`}</dd>
      <dt>Travaux lourds</dt><dd>${esc(step[plan.heavy_work?.state] || plan.heavy_work?.state)}</dd>
      <dt>Liaison SSH maître</dt><dd>${esc(step[fed.state] || fed.state)}</dd>
      <dt>Config SSH locale</dt><dd>${sshLabel}</dd>
    </dl>
    ${opts ? `<div class="field">${opts}</div>` : ""}
    <div class="field"><label for="removeConfirm">Tapez <strong>${esc(id)}</strong> pour confirmer</label><input id="removeConfirm" type="text" autocomplete="off" /></div>
    <div id="removeMsg" class="row-sub"></div>`;
  openModal(`Supprimer ${id}`, body, [
    { label: "Annuler", onClick: closeModal },
    { label: "Supprimer définitivement", primary: true, onClick: async () => {
      const msg = document.getElementById("removeMsg");
      const confirm = document.getElementById("removeConfirm").value.trim();
      if (confirm !== id) { msg.textContent = `Tapez exactement « ${id} ».`; return; }
      const local_only = !!document.getElementById("removeLocalOnly")?.checked;
      const remove_ssh_config = !!document.getElementById("removeSshCfg")?.checked;
      msg.textContent = "Suppression en cours…";
      try {
        const res = await apiRequest("/api/machines/remove/apply", { method: "POST",
          body: JSON.stringify({ machine_id: id, confirm, expected_sha256: plan.registry_sha256, local_only, remove_ssh_config }) });
        closeModal();
        const rf = res.federation || {}, rs = res.ssh_config || {};
        const notes = [
          res.registry_backup ? `Sauvegarde registre : ${res.registry_backup}.` : "",
          rf.state === "removed_local_only" ? "Tunnel purgé localement sur le maître (sans SSH)." : (rf.action || ""),
          rs.state === "removed" ? `Config SSH nettoyée (sauvegarde : ${rs.backup}).` : (rs.detail || ""),
        ].filter(Boolean).join(" ");
        showFeedback(rf.state === "stopped_files_kept" || rs.state === "failed" ? "warn" : "ok", "✓", `${id} supprimé. ${notes}`);
        loadMachines();
      } catch (e) { msg.textContent = `${e.message} Rien n'a été retiré.`; }
    } },
  ]);
}

function handleRepairMachine(machine, repair) {
  if (repair.action === "macos_keychain_unlock_guide") {
    const cmd = `ssh -t ${machine.machine_id} 'security unlock-keychain ~/Library/Keychains/login.keychain-db && security set-keychain-settings ~/Library/Keychains/login.keychain-db'`;
    const body = `<p>Sur <strong>${esc(machine.machine_id)}</strong> (macOS), le trousseau est actuellement verrouillé. Par sécurité, Apple demande votre mot de passe de session une fois pour le déverrouiller - aucun mot de passe ne transite par cette page.</p>
      <p>Cliquez sur <strong>Ouvrir dans Terminal</strong> : une fenêtre Terminal s'ouvre directement sur la demande de mot de passe, déverrouille le trousseau et <strong>désactive son verrouillage automatique</strong> jusqu'au prochain redémarrage du Mac.</p>
      <details class="tech-log"><summary>Voir ou copier la commande manuellement</summary><div class="cmd-box u-m-8"><code>${esc(cmd)}</code></div></details>
      <div id="copyKcMsg" class="row-sub"></div>`;
    openModal(`Déverrouiller macOS · ${machine.machine_id}`, body, [
      { label: "Fermer", onClick: closeModal },
      {
        label: "Copier la commande",
        onClick: async () => {
          try {
            await navigator.clipboard.writeText(cmd);
            const el = document.getElementById("copyKcMsg");
            if (el) el.textContent = "✓ Commande copiée. Collez-la dans un terminal puis cliquez sur Actualiser.";
          } catch {
            const el = document.getElementById("copyKcMsg");
            if (el) el.textContent = "Sélectionnez la commande ci-dessus et faites ⌘C.";
          }
        },
      },
      {
        label: "Ouvrir dans Terminal",
        primary: true,
        onClick: async (ev) => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          const el = document.getElementById("copyKcMsg");
          if (el) el.textContent = "Ouverture de Terminal…";
          try {
            const res = await apiRequest("/api/machines/repair", {
              method: "POST",
              body: JSON.stringify({ machine_id: machine.machine_id, action: "macos_keychain_open_terminal" }),
            });
            if (el) el.textContent = `✓ ${res.ui_state}`;
            btn.disabled = false;
            btn.textContent = "Vérifier maintenant";
            btn.onclick = () => { closeModal(); loadMachines(); loadStatus(); };
          } catch (e) {
            btn.disabled = false;
            if (el) el.textContent = `✕ ${e.message}`;
          }
        },
      },
    ]);
    return;
  }
  const body = `<p>Vérifiez l'action de maintenance avant de l'exécuter sur <strong>${esc(machine.machine_id)}</strong>.</p>
    <dl class="kv">
      <dt>Machine</dt><dd>${esc(machine.machine_id)} (${esc(machine.os)} ${esc(machine.arch)})</dd>
      <dt>Action</dt><dd>${esc(repair.label)}</dd>
      <dt>Effet</dt><dd>${esc(repair.detail)}</dd>
    </dl>
    <div id="repMsg" class="row-sub"></div>`;
  openModal(`Réparer · ${machine.machine_id}`, body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: "Exécuter",
      primary: true,
      onClick: async () => {
        const msg = document.getElementById("repMsg");
        msg.textContent = "Opération en cours…";
        try {
          const res = await apiRequest("/api/machines/repair", {
            method: "POST",
            body: JSON.stringify({ machine_id: machine.machine_id, action: repair.action }),
          });
          closeModal();
          showFeedback("ok", "✓", res.ui_state);
          loadMachines();
          loadStatus();
          if (state.activeView === "usage") loadUsage(true, true);
        } catch (e) { msg.textContent = e.message; }
      },
    },
  ]);
}

function handleBatchUpdateClients(items, title) {
  if (!items || !items.length) return;
  stopDeployPolling();
  let cancelled = false, running = false, activeResolve = null;
  batchCancelHook = () => {
    cancelled = true;
    if (activeResolve) { const done = activeResolve; activeResolve = null; done({ ok: false, state: "Annulé" }); }
  };
  const rowsHtml = items.map((it, idx) => {
    const ver = it.client.latest_version ? ` (${esc(it.client.version || "?")} -> ${esc(it.client.latest_version)})` : (it.client.version ? ` (${esc(it.client.version)})` : "");
    return `<div class="batch-item" id="bItem${idx}"><label class="u-label-batch-chk"><input type="checkbox" id="bChk${idx}" checked /><span><strong>${esc(it.machine.machine_id)}</strong> · ${esc(it.client.label)}<span class="row-sub">${ver}</span></span></label><span class="row-sub" id="bStat${idx}">En attente</span></div>`;
  }).join("");
  const toggleBar = items.length > 1 ? `<div class="u-flex-row-8-mb8"><button type="button" class="btn subtle" id="bSelAll">Tout cocher</button><button type="button" class="btn subtle" id="bSelNone">Tout décocher</button></div>` : "";
  const body = `<p>Mise à jour officielle séquentielle sur les machines joignables. Cochez les cibles souhaitées. Aucun compte ni service Bridget existant ne sera modifié.</p>${toggleBar}<div class="batch-list">${rowsHtml}</div><details id="batchLogDetails" class="tech-log"><summary>Voir la sortie en direct</summary><pre id="batchLog" class="live-terminal"></pre></details><div id="batchResult" class="login-banner hidden"></div>`;

  const runOne = (item) => new Promise(async (resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; activeResolve = null; resolve(res); } };
    activeResolve = finish;
    try {
      const started = await apiRequest("/api/clients/deploy", { method: "POST", body: JSON.stringify({ machine_id: item.machine.machine_id, client_id: item.client.id, mode: "update" }) });
      if (cancelled) {
        apiRequest("/api/clients/deploy/cancel", { method: "POST", body: JSON.stringify({ job_id: started.job_id }) }).catch(() => {});
        return finish({ ok: false, state: "Annulé" });
      }
      deployCtx = { jobId: started.job_id, pollTimer: null, offset: 0, running: true };
      const pre = document.getElementById("batchLog");
      if (pre) pre.textContent += `\n=== ${item.machine.machine_id} · ${item.client.label} ===\n`;
      const poll = async () => {
        if (cancelled) { stopDeployPolling(); return finish({ ok: false, state: "Annulé" }); }
        try {
          const res = await apiRequest(`/api/clients/deploy/poll?job=${encodeURIComponent(started.job_id)}&offset=${deployCtx.offset}`);
          deployCtx.offset = res.next_offset || deployCtx.offset;
          if (res.chunk && pre) { pre.textContent += res.chunk; pre.scrollTop = pre.scrollHeight; }
          if (!res.running) { deployCtx.running = false; stopDeployPolling(); finish({ ok: res.exit_code === 0, state: res.ui_state || (res.exit_code === 0 ? "OK" : "Échec") }); }
        } catch (err) { deployCtx.running = false; stopDeployPolling(); finish({ ok: false, state: err.message || "Erreur" }); }
      };
      deployCtx.pollTimer = setInterval(poll, 500);
      poll();
    } catch (err) { finish({ ok: false, state: err.message || "Refusé" }); }
  });

  openModal(title || "Mettre à jour les CLI", body, [
    { label: "Annuler", onClick: () => { cancelled = true; closeModal(); } },
    {
      label: `Lancer (${items.length})`, primary: true,
      onClick: async (ev) => {
        if (running) return;
        const selected = items.map((_, i) => i).filter((i) => document.getElementById(`bChk${i}`)?.checked);
        if (!selected.length) return;
        running = true;
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" aria-hidden="true"></span> Mise à jour…`;
        for (const id of ["bSelAll", "bSelNone"]) { const el = document.getElementById(id); if (el) el.disabled = true; }
        for (let i = 0; i < items.length; i += 1) {
          const chk = document.getElementById(`bChk${i}`);
          if (chk) chk.disabled = true;
          if (!selected.includes(i)) { const st = document.getElementById(`bStat${i}`); if (st) st.textContent = "Ignoré"; }
        }
        let okCount = 0, errCount = 0;
        for (const i of selected) {
          if (cancelled) break;
          const row = document.getElementById(`bItem${i}`), st = document.getElementById(`bStat${i}`);
          if (row) row.classList.add("running");
          if (st) st.innerHTML = `<span class="spinner" aria-hidden="true"></span> En cours…`;
          const r = await runOne(items[i]);
          if (row) { row.classList.remove("running"); row.classList.add(r.ok ? "done" : "err"); }
          if (st) st.textContent = r.ok ? "✓ OK" : `✕ ${r.state}`;
          if (r.ok) okCount += 1; else errCount += 1;
        }
        running = false; batchCancelHook = null;
        if (cancelled) { loadMachines(true); return; }
        const total = selected.length;
        const resBox = document.getElementById("batchResult");
        if (resBox) { resBox.className = `login-banner ${errCount === 0 ? "ok" : "warn"}`; resBox.innerHTML = `<strong>${errCount === 0 ? "✓" : "▲"} ${okCount}/${total} ${total > 1 ? "clients" : "client"} mis à jour${errCount > 0 ? ` · ${errCount} ${errCount > 1 ? "échecs" : "échec"}` : ""}</strong>`; resBox.classList.remove("hidden"); }
        if (errCount > 0) { const det = document.getElementById("batchLogDetails"); if (det) det.open = true; }
        const foot = document.getElementById("modalFoot");
        if (foot) { foot.innerHTML = ""; const closeB = document.createElement("button"); closeB.type = "button"; closeB.className = "btn primary"; closeB.textContent = "Fermer"; closeB.onclick = closeModal; foot.appendChild(closeB); }
        showFeedback(errCount === 0 ? "ok" : "warn", errCount === 0 ? "✓" : "▲", `Mises à jour CLI terminées : ${okCount}/${total} réussies.`);
        loadMachines(true); loadStatus();
      },
    },
  ]);
  const syncCount = () => {
    if (running) return;
    const n = items.filter((_, i) => document.getElementById(`bChk${i}`)?.checked).length;
    const launchBtn = document.querySelector("#modalFoot .btn.primary");
    if (launchBtn) { launchBtn.textContent = `Lancer (${n})`; launchBtn.disabled = n === 0; }
  };
  for (let i = 0; i < items.length; i += 1) {
    const chk = document.getElementById(`bChk${i}`);
    if (chk) chk.onchange = syncCount;
  }
  const setAll = (val) => { for (let i = 0; i < items.length; i += 1) { const c = document.getElementById(`bChk${i}`); if (c && !c.disabled) c.checked = val; } syncCount(); };
  const sAll = document.getElementById("bSelAll"), sNone = document.getElementById("bSelNone");
  if (sAll) sAll.onclick = () => setAll(true);
  if (sNone) sNone.onclick = () => setAll(false);
}

function handleDeployClient(machine, client, mode) {
  stopDeployPolling();
  deployCtx = { jobId: null, pollTimer: null, offset: 0, running: false };
  const isUpdate = mode === "update";
  const verb = isUpdate ? "Mettre à jour" : "Installer";
  const cmdSummary = isUpdate ? client.update_summary : client.install_summary;
  const body = `<p>Déploiement officiel sur <strong>${esc(machine.machine_id)}</strong>. Aucun compte ni service Bridget existant ne sera modifié.</p>
    <dl class="kv">
      <dt>Client CLI</dt><dd>${esc(client.label)} (<code>${esc(client.binary)}</code>)</dd>
      <dt>Machine</dt><dd>${esc(machine.machine_id)}</dd>
      <dt>Méthode officielle</dt><dd>${esc(cmdSummary)}</dd>
      <dt>Connexion ensuite</dt><dd><code>${esc(client.login_hint)}</code> (ou bouton Connecter)</dd>
    </dl>
    <div id="depProgress" class="deploy-progress hidden">
      <div class="deploy-head">
        <span id="depStepText"><span class="spinner" aria-hidden="true"></span> Démarrage…</span>
        <span id="depTimer" class="deploy-timer mono">00:00</span>
      </div>
      <div class="step-pills">
        <div id="depPill1" class="step-pill active">1. Préparation</div>
        <div id="depPill2" class="step-pill">2. Installation</div>
        <div id="depPill3" class="step-pill">3. Vérification</div>
      </div>
      <div class="progress-bar"><div id="depFill" class="progress-fill running gk-w-15"></div></div>
      <details id="depLogDetails" class="tech-log"><summary>Voir les commandes et la sortie en direct</summary><pre id="depLog" class="live-terminal"></pre></details>
    </div>
    <div id="depResult" class="login-banner hidden"></div>`;

  openModal(`${verb} ${client.label}`, body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: `${verb} maintenant`,
      primary: true,
      onClick: async (ev) => {
        if (deployCtx.running) return;
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" aria-hidden="true"></span> ${isUpdate ? "Mise à jour…" : "Installation…"}`;
        document.getElementById("depProgress").classList.remove("hidden");
        const setPills = (idx, failed, doneAll) => {
          for (let n = 1; n <= 3; n++) {
            const p = document.getElementById(`depPill${n}`);
            if (!p) continue;
            p.className = "step-pill";
            if (doneAll) p.classList.add("done");
            else if (failed && n === idx) p.classList.add("err");
            else if (n < idx) p.classList.add("done");
            else if (n === idx) p.classList.add("active");
          }
        };
        const fmtSec = (s) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
        try {
          const started = await apiRequest("/api/clients/deploy", {
            method: "POST",
            body: JSON.stringify({ machine_id: machine.machine_id, client_id: client.id, mode }),
          });
          deployCtx.jobId = started.job_id;
          deployCtx.running = true;
          const poll = async () => {
            if (!deployCtx.jobId) return;
            try {
              const res = await apiRequest(`/api/clients/deploy/poll?job=${encodeURIComponent(deployCtx.jobId)}&offset=${deployCtx.offset}`);
              deployCtx.offset = res.next_offset || deployCtx.offset;
              const pre = document.getElementById("depLog");
              if (res.chunk && pre) { pre.textContent += res.chunk; pre.scrollTop = pre.scrollHeight; }
              const timer = document.getElementById("depTimer");
              if (timer) timer.textContent = fmtSec(res.elapsed_secs || 0);
              const fill = document.getElementById("depFill");
              setFillWidthPct(fill, res.percent || 20);
              const stepTxt = document.getElementById("depStepText");
              if (res.running) {
                if (stepTxt) stepTxt.innerHTML = `<span class="spinner" aria-hidden="true"></span> ${esc(res.step_label || "En cours…")}`;
                setPills(res.step_index || 1, false, false);
              } else {
                deployCtx.running = false;
                stopDeployPolling();
                const ok = res.exit_code === 0;
                if (stepTxt) stepTxt.textContent = ok ? "✓ Terminé" : `✕ ${res.step_label || "Échec"}`;
                if (fill) { fill.classList.remove("running"); fill.classList.add(ok ? "ok" : "err"); setFillWidthPct(fill, 100); }
                setPills(res.step_index || 2, !ok, ok);
                const resBox = document.getElementById("depResult");
                if (resBox) {
                  resBox.className = `login-banner ${ok ? "ok" : "err"}`;
                  resBox.innerHTML = ok
                    ? `<strong>✓ ${esc(res.ui_state)}</strong>Vous pouvez fermer cette fenêtre ou connecter le compte.`
                    : `<strong>✕ ${esc(res.ui_state)}</strong>Consultez le détail déplié ci-dessus pour voir la cause exacte.`;
                  resBox.classList.remove("hidden");
                }
                if (!ok) {
                  const det = document.getElementById("depLogDetails");
                  if (det) det.open = true;
                }
                const foot = document.getElementById("modalFoot");
                if (foot) {
                  foot.innerHTML = "";
                  const closeB = document.createElement("button");
                  closeB.type = "button";
                  closeB.className = "btn primary";
                  closeB.textContent = "Fermer";
                  closeB.onclick = closeModal;
                  foot.appendChild(closeB);
                }
                if (ok) showFeedback("ok", "✓", res.ui_state);
                loadMachines();
                loadStatus();
              }
            } catch {}
          };
          deployCtx.pollTimer = setInterval(poll, 450);
          poll();
        } catch (e) {
          btn.disabled = false;
          btn.textContent = `${verb} maintenant`;
          const resBox = document.getElementById("depResult");
          if (resBox) {
            resBox.className = "login-banner err";
            resBox.innerHTML = `<strong>✕ Impossible de démarrer</strong>${esc(e.message)}`;
            resBox.classList.remove("hidden");
          }
        }
      },
    },
  ]);
}

async function handleSaveMaintenance(payload) {
  try {
    await apiRequest("/api/maintenance/config", { method: "POST", body: JSON.stringify(payload) });
    showFeedback("ok", "✓", "Réglages d'auto-maintenance disque enregistrés sur le maître.");
    loadSettings();
  } catch (e) { showFeedback("err", "✕", e.message); }
}

async function handleRunMaintenance() {
  showFeedback("warn", "⏳", "Purge SQLite, rotation des sauvegardes et compactage VACUUM en cours sur le maître…");
  try {
    const res = await apiRequest("/api/maintenance/run", { method: "POST", body: JSON.stringify({}) });
    const r = res.report || {};
    const mb = ((r.reclaimed_bytes || 0) / 1048576).toFixed(1);
    const bRem = Number(r.backups_removed || 0);
    showFeedback("ok", "✓", `Purge terminée : ${r.total_rows_deleted || 0} lignes supprimées, ${mb} Mo récupérés sur bridget.db (${bRem} ${bRem > 1 ? "anciennes sauvegardes retirées" : "ancienne sauvegarde retirée"}).`);
    loadSettings();
  } catch (e) { showFeedback("err", "✕", e.message); }
}

async function handleSaveAutomanaged(payload) {
  try {
    const res = await apiRequest("/api/settings/automanaged", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const okRemotes = (res.propagated || []).filter((r) => r.propagated).length;
    const totRemotes = (res.propagated || []).length;
    showFeedback("ok", "✓", `Paramètres enregistrés (${okRemotes}/${totRemotes} machines distantes synchronisées).`);
    loadSettings();
  } catch (e) { showFeedback("err", "✕", e.message); }
}

async function handleSyncFleet() {
  showFeedback("warn", "⏳", "Synchronisation des CLI et des modèles sur la flotte en cours…");
  try {
    const res = await apiRequest("/api/settings/sync", {
      method: "POST",
      body: JSON.stringify({ cli: true, models: true }),
    });
    const okRemotes = (res.remotes || []).filter((r) => r.status === "ok").length;
    const totRemotes = (res.remotes || []).length;
    showFeedback("ok", "✓", `Synchronisation terminée (local + ${okRemotes}/${totRemotes} machines distantes).`);
    loadSettings();
  } catch (e) { showFeedback("err", "✕", e.message); }
}

async function handleSaveKairn(payload) {
  state.kairnTestResult = null;
  try {
    const res = await apiRequest("/api/settings/kairn", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (res && res.kairn_bridge && state.settingsData) {
      state.settingsData.kairn_bridge = res.kairn_bridge;
    }
    showFeedback("ok", "✓", "Liaison Kairn enregistrée en 0600 et rechargée à chaud sur le serveur Bridget.");
    await Promise.all([loadSettings(), loadStatus()]);
  } catch (e) {
    showFeedback("err", "✕", e.message);
  }
}

async function handleTestKairn(payload) {
  state.kairnTestResult = null;
  showFeedback("warn", "⏳", "Test de connexion vers Kairn en cours…");
  try {
    const res = await apiRequest("/api/settings/kairn/test", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const t = (res && res.test) || { ok: false, message: "Réponse de test absente." };
    state.kairnTestResult = t;
    showFeedback(t.ok ? "ok" : "err", t.ok ? "✓" : "✕", t.message);
    render();
  } catch (e) {
    state.kairnTestResult = { ok: false, message: e.message };
    showFeedback("err", "✕", e.message);
    render();
  }
}

function handleUnlinkKairn() {
  openModal(
    "Délier Kairn",
    "<p>Supprimer le jeton API Kairn enregistré sur le serveur Bridget et arrêter l'envoi de présence ?</p><p>Bridget continuera de fonctionner normalement en mode autonome.</p>",
    [
      { label: "Annuler", onClick: () => closeModal() },
      {
        label: "Délier",
        primary: true,
        onClick: async () => {
          closeModal();
          state.kairnTestResult = null;
          try {
            const res = await apiRequest("/api/settings/kairn/unlink", {
              method: "POST",
              body: JSON.stringify({}),
            });
            if (res && res.kairn_bridge && state.settingsData) {
              state.settingsData.kairn_bridge = res.kairn_bridge;
            }
            showFeedback("ok", "✓", "Liaison Kairn supprimée et pont désactivé à chaud.");
            await Promise.all([loadSettings(), loadStatus()]);
          } catch (e) {
            showFeedback("err", "✕", e.message);
          }
        },
      },
    ],
  );
}

async function handleRoutingPreview(mutation) {
  try {
    const preview = await apiRequest("/api/settings/routing/preview", {
      method: "POST",
      body: JSON.stringify(mutation),
    });
    const body = `<p>Vérifiez la modification de routage avant écriture (sauvegarde automatique préalable).</p>
      <dl class="kv">
        <dt>Modification</dt><dd>${esc(preview.summary)}</dd>
        <dt>Registre</dt><dd><code>${esc(preview.registry_path)}</code></dd>
        <dt>Champs</dt><dd><code>${esc((preview.fields_touched || []).join(", "))}</code></dd>
        <dt>SHA-256</dt><dd><code>${esc((preview.expected_sha256 || "").slice(0, 16))}…</code></dd>
      </dl>`;
    openModal("Confirmer la modification", body, [
      { label: "Annuler", onClick: () => { closeModal(); loadSettings(); } },
      {
        label: "Appliquer",
        primary: true,
        onClick: async () => {
          closeModal();
          try {
            const res = await apiRequest("/api/settings/routing/apply", {
              method: "POST",
              body: JSON.stringify({ preview_id: preview.preview_id }),
            });
            showFeedback("ok", "✓", res.ui_state || "Enregistré et relu");
            loadSettings();
            loadStatus();
          } catch (e) {
            const st = e.payload && e.payload.ui_state ? e.payload.ui_state : `Refusé : ${e.message}`;
            showFeedback(e.status === 409 ? "warn" : "err", e.status === 409 ? "▲" : "✕", st);
            loadSettings();
          }
        },
      },
    ]);
  } catch (e) {
    const st = e.payload && e.payload.ui_state ? e.payload.ui_state : `Refusé : ${e.message}`;
    showFeedback("err", "✕", st);
    loadSettings();
  }
}

function updateTopbarAction() {
  const btn = document.getElementById("primaryActionBtn");
  if (btn) btn.classList.add("hidden");
}

function stopActivityReplay() {
  if (activityReplayTimer) { clearInterval(activityReplayTimer); activityReplayTimer = null; }
  state.activityReplay.playing = false;
}

function syncActivityAutoRefresh() {
  if (activityPollTimer) { clearInterval(activityPollTimer); activityPollTimer = null; }
  if (state.activeView !== "activity" || document.hidden) {
    stopActivityReplay();
    return;
  }
  activityPollTimer = setInterval(async () => {
    if (state.activeView !== "activity" || document.hidden || activityPollInFlight) return;
    activityPollInFlight = true;
    try {
      const wm = await apiRequest("/api/activity/watermark");
      activityPollFailures = 0;
      if (state.activityError) { state.activityError = null; render(); }
      const token = wm && wm.watermark ? wm.watermark.token : null;
      updateActivityBadge(wm && wm.watermark);
      if (token && token !== state.activityWatermark && !state.activityReplay.enabled) {
        state.activityWatermark = token;
        await loadActivity(true);
      }
    } catch (e) {
      activityPollFailures += 1;
      if (activityPollFailures >= 3) {
        state.activityError = `Connexion au daemon interrompue (${e.message || "erreur réseau"}).`;
        if (state.activeView === "activity" && !state.activityReplay.enabled) render();
      }
    } finally {
      activityPollInFlight = false;
    }
  }, 2000);
}

function updateActivityBadge(wmOrSummary) {
  const badge = document.getElementById("countActivity");
  if (!badge || !wmOrSummary) return;
  const total = typeof wmOrSummary.total_active === "number"
    ? wmOrSummary.total_active
    : ((wmOrSummary.active_graphs || 0) + (wmOrSummary.active_tasks || 0));
  if (total > 0) {
    badge.textContent = String(total);
    badge.className = "nav-count warn";
  } else {
    badge.textContent = "";
    badge.className = "nav-count hidden";
  }
}

function syncUsageAutoRefresh() {
  if (usageAutoTimer) { clearInterval(usageAutoTimer); usageAutoTimer = null; }
  if (state.activeView === "energy") {
    usageAutoTimer = setInterval(() => {
      if (state.activeView === "energy" && !document.hidden && !state.usageRefreshing) {
        loadUsage(false, true);
      }
    }, 60000);
  }
}

function normalizeViewInput(raw) {
  const v = String(raw || "").trim();
  if (v.startsWith("machine:") && v.length > 8) return { view: "fleet", sub: v.slice(8) };
  const low = v.toLowerCase();
  if (low === "fleet" || low === "machines" || low === "cli" || low === "flotte") return { view: "fleet", sub: null };
  if (low === "activity" || low === "graphs" || low === "activite") return { view: "activity", sub: null };
  if (low === "energy" || low === "usage" || low === "all" || low === "accounts" || low === "quotas" || low === "comptes") return { view: "energy", sub: null };
  if (low === "actions" || low === "verify") return { view: "actions", sub: null };
  if (low === "incidents" || low === "mes-incidents") return { view: "incidents", sub: null };
  if (low === "settings" || low === "updates" || low === "parametres") return { view: "settings", sub: null };
  return { view: "fleet", sub: null };
}

function updateHistoryButtons() {
  const back = document.getElementById("histBackBtn");
  const fwd = document.getElementById("histFwdBtn");
  if (back) back.disabled = navIdx <= 0 && window.history.length <= 1;
  if (fwd) fwd.disabled = navIdx >= navMax;
}

function updateBreadcrumbs() {
  const bc = document.getElementById("breadcrumbs");
  if (!bc) return;
  const en = state.lang === "en";
  const labels = {
    fleet: en ? "Fleet & Servers" : "Flotte & Serveurs",
    activity: en ? "Activity & Graphs" : "Activité & Graphes",
    energy: en ? "Energy & Routing" : "Énergie & Routage",
    actions: en ? "To verify" : "À vérifier",
    incidents: en ? "My incidents" : "Mes incidents",
    settings: en ? "Settings" : "Paramètres",
  };
  const viewLbl = labels[state.activeView] || state.activeView;
  let subLbl = "";
  if (state.activeView === "fleet" && state.fleetSelectedId) {
    subLbl = state.fleetSelectedId === "cand:__custom__"
      ? (en ? "Add SSH server" : "Ajouter un serveur SSH")
      : state.fleetSelectedId.replace(/^cand:/, "");
  } else if (state.activeView === "energy" && state.usageFilter && state.usageFilter !== "all") {
    subLbl = state.usageFilter;
  } else if (state.activeView === "activity" && state.activitySelected) {
    subLbl = (state.activityDetail && state.activityDetail.graph && state.activityDetail.graph.title)
      || (state.activityDetail && state.activityDetail.task && state.activityDetail.task.title)
      || state.activitySelected.id.slice(0, 14);
  }
  const parts = [`<button class="bc-link" type="button" data-bc-root="1">Bridget</button><span class="bc-sep">/</span>`];
  if (subLbl) {
    parts.push(`<button class="bc-link" type="button" data-bc-view="${esc(state.activeView)}">${esc(viewLbl)}</button><span class="bc-sep">/</span><span class="bc-cur">${esc(subLbl)}</span>`);
  } else {
    parts.push(`<span class="bc-cur">${esc(viewLbl)}</span>`);
  }
  bc.innerHTML = parts.join("");
  const rootBtn = bc.querySelector("[data-bc-root]");
  if (rootBtn) rootBtn.onclick = () => selectView("fleet");
  const viewBtn = bc.querySelector("[data-bc-view]");
  if (viewBtn) viewBtn.onclick = () => {
    if (state.activeView === "fleet") { state.fleetSelectedId = null; selectView("fleet"); }
    else if (state.activeView === "energy") { state.usageFilter = "all"; selectView("energy"); }
    else selectView(state.activeView);
  };
}

function updateTopbarMetricsAndBadges() {
  const en = state.lang === "en";
  if (state.machinesData && Array.isArray(state.machinesData.machines)) {
    const ms = state.machinesData.machines;
    const online = ms.filter((m) => m.reachable).length;
    const fc = document.getElementById("countFleet");
    if (fc) {
      if (ms.length > 0) {
        fc.textContent = `${online}/${ms.length}`;
        fc.className = `nav-count${online < ms.length ? " warn" : " ok"}`;
      } else {
        fc.textContent = "";
        fc.className = "nav-count hidden";
      }
    }
    let lowest = null;
    for (const m of ms) {
      if (m.reachable && m.disk && typeof m.disk.free_pct === "number") {
        if (!lowest || m.disk.free_pct < lowest.disk.free_pct) lowest = m;
      }
    }
    const dm = document.getElementById("topDiskMetric");
    const dd = document.getElementById("topDiskDiv");
    if (dm && dd && lowest) {
      dm.className = `top-metric${lowest.disk.low_disk ? " err" : (lowest.disk.free_pct < 25 ? " warn" : "")}`;
      dm.textContent = `${en ? "Min disk" : "Disque min."} : ${lowest.disk.free_pct} % (${lowest.machine_id})`;
      dm.classList.remove("hidden");
      dd.classList.remove("hidden");
    }
  }
  const usageBadge = document.getElementById("countUsage");
  if (usageBadge && state.usageData) {
    const hr = state.usageData.headroom;
    const topLag = hr && hr.opportunities && hr.opportunities[0] ? hr.opportunities[0].lag_points : 0;
    const liveQ = Number(state.usageData.summary && state.usageData.summary.with_live_quota) || 0;
    if (hr && hr.verdict === "go" && topLag > 0) {
      usageBadge.textContent = `+${topLag}%`;
      usageBadge.className = "nav-count lag";
    } else if (hr && hr.verdict === "go") {
      usageBadge.textContent = "GO";
      usageBadge.className = "nav-count ok";
    } else if (liveQ > 0) {
      usageBadge.textContent = String(liveQ);
      usageBadge.className = "nav-count";
    } else {
      usageBadge.textContent = "";
      usageBadge.className = "nav-count hidden";
    }
  }
  const actEl = document.getElementById("countActions");
  if (actEl && state.data) {
    const { active } = computeActionItems(state.data, state.machinesData, state.snoozes, state.lang);
    if (active.length > 0) {
      actEl.textContent = String(active.length);
      actEl.className = "nav-count err";
    } else {
      actEl.textContent = "";
      actEl.className = "nav-count hidden";
    }
  }
}

function selectView(rawView, opts = {}) {
  const norm = normalizeViewInput(rawView);
  const view = norm.view;
  if (view === "settings" && opts.sub) state.settingsTab = opts.sub;
  else if (opts.sub !== undefined) state.fleetSelectedId = opts.sub;
  else if (norm.sub) state.fleetSelectedId = norm.sub;
  if (opts.layer) state.fleetLayer = opts.layer;
  if (opts.filter) state.usageFilter = opts.filter;
  state.activeView = view;

  if (state.embedMode !== "drawer") {
    saveBrowserUiPrefs();
    try {
      const u = new URL(window.location.href);
      u.searchParams.set("view", view);
      if (view === "fleet" && state.fleetSelectedId) u.searchParams.set("sub", state.fleetSelectedId);
      else if (view === "settings" && state.settingsTab && state.settingsTab !== "appearance") u.searchParams.set("sub", state.settingsTab);
      else u.searchParams.delete("sub");
      if (view === "fleet" && state.fleetLayer && state.fleetLayer !== "health") u.searchParams.set("layer", state.fleetLayer);
      else u.searchParams.delete("layer");
      if (view !== "activity") { u.searchParams.delete("graph"); u.searchParams.delete("task"); u.searchParams.delete("q"); }
      const targetUrl = `${u.pathname}${u.search}${u.hash}`;
      const hState = { idx: opts.fromPop ? (opts.popIdx ?? navIdx) : (opts.replace ? navIdx : navIdx + 1), view, sub: state.fleetSelectedId, layer: state.fleetLayer, filter: state.usageFilter };
      if (!opts.fromPop) {
        if (opts.replace) {
          window.history.replaceState(hState, "", targetUrl);
        } else {
          navIdx += 1;
          navMax = navIdx;
          window.history.pushState(hState, "", targetUrl);
        }
      }
      updateHistoryButtons();
    } catch {}
  }
  for (const b of document.querySelectorAll(".sidebar [data-view]")) {
    b.classList.toggle("active", b.getAttribute("data-view") === view);
  }
  updateTopbarAction();
  updateBreadcrumbs();
  syncUsageAutoRefresh();
  syncActivityAutoRefresh();
  render();
  if (view === "activity") loadActivity(false);
  if (view === "fleet") {
    if (!state.machinesData) loadMachines();
    if (!state.tsPeersData) loadTailscalePeers();
  }
  if (view === "settings" && !state.settingsData) loadSettings();
  if (view === "energy") {
    if (!state.usageData) loadUsage(false);
    if (!state.arbitrageData) loadArbitrage(true);
    if ((state.usageTab === "cost" || state.usageTab === "tokens") && (!state.usageAnalyticsData || state.usageAnalyticsLoadedWindow !== state.usageAnalyticsWindow)) {
      loadUsageAnalytics(state.usageAnalyticsWindow, false);
    }
    if (state.usageTab === "efficiency") {
      loadUsageEfficiency(false);
    }
  }
  if (view === "incidents") loadSupportIncidents(false);
  if (view !== "incidents") demonterIncidentsBox();
  if (view === "actions") {
    loadSnoozes();
    loadIncidents();
    if (!state.machinesData) loadMachines();
  }
}

function parseDirectedAccountHash(rawHash) {
  const hash = String(rawHash || "").replace(/^#/, "").trim();
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const compte = (params.get("compte") || "").trim();
  const moteur = (params.get("moteur") || "").trim().toLowerCase();
  const machine = (params.get("machine") || "").trim();
  const action = (params.get("action") || "").trim().toLowerCase();
  if (!compte || !moteur || !machine) return null;
  if (action !== "connecter" && action !== "changer") return null;
  return { compte, moteur, machine, action };
}

function consumeDirectedAccountHash() {
  if (!window.location.hash) return;
  try {
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  } catch {}
}

let pendingDirectedAccount = parseDirectedAccountHash(window.location.hash);
if (pendingDirectedAccount) {
  setTimeout(() => showFeedback("info", "…", "Vérification de l'état des machines, la fenêtre de connexion s'ouvre ensuite."), 0);
}

async function maybeApplyDirectedAccountAction() {
  if (!pendingDirectedAccount || !state.usageData || !state.data) return;
  const req = pendingDirectedAccount;
  pendingDirectedAccount = null;
  consumeDirectedAccountHash();

  const subs = (state.usageData && state.usageData.subscriptions) || [];
  const targetEmail = req.compte.toLowerCase();
  // Même liste que l'écran : un doublon déconnecté et masqué ne rend pas le compte ambigu.
  const matches = vendorSubs(subs, req.moteur).filter((s) => {
    const email = String(s.account_email || "").trim().toLowerCase();
    const label = String(s.account_label || "").trim().toLowerCase();
    return (email && email === targetEmail) || (label && label === targetEmail);
  });
  if (matches.length !== 1) {
    const msg = matches.length === 0
      ? `Compte introuvable pour ${req.moteur} (${req.compte}). Aucune connexion lancée.`
      : `Plusieurs abonnements correspondent à ${req.moteur} (${req.compte}). Choisissez manuellement.`;
    showFeedback("warn", "▲", msg);
    return;
  }
  const knownMachines = new Set([
    ...((state.data && (state.data.known_machines || state.data.machines)) || []),
    ...(((state.data && state.data.connections) || []).map((c) => c.machine_id)),
    ...((state.arbitrageData && state.arbitrageData.machines) || []),
  ].filter(Boolean));
  if (!knownMachines.has(req.machine)) {
    showFeedback("warn", "▲", `Machine introuvable dans la flotte : ${req.machine}. Aucune connexion lancée.`);
    return;
  }
  if (state.activeView !== "energy" || state.usageTab !== "limits") {
    state.usageTab = "limits";
    selectView("energy", { replace: true });
  }
  await handleManageUsageAccount(matches[0], {
    mode: req.action === "changer" ? "switch" : "connect",
    targetMachine: req.machine,
    strictTarget: true,
  });
}

function resolveSubscriptionMachineTargets(sub, conns, allKnownHosts, options = {}) {
  const mode = options && options.mode === "switch" ? "switch" : "connect";
  const targetMachine = options && typeof options.targetMachine === "string" && options.targetMachine.trim()
    ? options.targetMachine.trim()
    : null;
  const strictTarget = Boolean((options && options.strictTarget) || targetMachine);
  const cids = new Set(sub.connection_ids || []);
  const rawHosts = (sub.machines && sub.machines.length)
    ? sub.machines
    : (sub.machine_id ? [sub.machine_id] : []);
  const realHosts = rawHosts.filter((m) => m && m !== "Hors session active" && m !== "Offline");
  const hosts = new Set(realHosts);
  const subEmailLow = String(sub.account_email || "").trim().toLowerCase();
  const isIso = (c) => Boolean(c && (c.managed || String(c.connection_id || "").startsWith("account-")));
  const isRememberedOffline = sub.logged_in === false && hosts.size === 0;
  const slotPrefix = `account-${sub.engine}-`;
  const extractIsoSlot = (c) => {
    const cid = String((c && c.connection_id) || "");
    const suffix = `-${(c && c.machine_id) || ""}`;
    if (!cid.startsWith(slotPrefix) || !cid.endsWith(suffix) || cid.length <= slotPrefix.length + suffix.length) return "";
    return cid.slice(slotPrefix.length, -suffix.length);
  };
  const emailConflicts = (c) => {
    const cEmail = String((c && c.account_email) || "").trim().toLowerCase();
    return Boolean(subEmailLow && cEmail && cEmail !== subEmailLow);
  };
  const isProvenForSub = (c) => {
    if (!c || c.engine !== sub.engine || emailConflicts(c)) return false;
    const cEmail = String(c.account_email || "").trim().toLowerCase();
    if (subEmailLow && cEmail === subEmailLow) return true;
    if (isRememberedOffline) return false;
    const cidHit = cids.has(c.connection_id) || (c.covered_connections || []).some((cc) => cids.has(cc));
    if (!cidHit) return false;
    return hosts.size === 0 || hosts.has(c.machine_id);
  };

  // Preuve exacte uniquement : jamais de décision par sous-chaîne de l'adresse locale.
  const provenMatches = conns.filter(isProvenForSub);
  const provenSlot = provenMatches.map(extractIsoSlot).find(Boolean) || "";
  const matchesDerivedProvenSlot = (c) => {
    if (!provenSlot || !c || c.engine !== sub.engine || emailConflicts(c)) return false;
    const cEmail = String(c.account_email || "").trim().toLowerCase();
    if (cEmail && cEmail !== subEmailLow) return false;
    return c.connection_id === `${slotPrefix}${provenSlot}-${c.machine_id}`;
  };

  let exactMatches = provenMatches.slice();
  if (strictTarget && targetMachine) {
    // Mode ciblé (pastille machine ou lien dirigé Bridget Desktop) :
    // preuve exacte sur cette machine (adresse, lien d'abonnement non contredit ou
    // identifiant complet dérivé d'un slot prouvé, sans courriel contradictoire).
    let targetMatches = exactMatches.filter((c) => c.machine_id === targetMachine);
    if (targetMatches.length === 0 && provenSlot) {
      targetMatches = conns.filter((c) => c.machine_id === targetMachine && matchesDerivedProvenSlot(c));
    }
    if (mode === "switch" && targetMatches.length === 0) {
      // En mode « Changer de compte » explicite uniquement, proposer les profils de cette machine.
      targetMatches = conns.filter((c) => c.machine_id === targetMachine && c.engine === sub.engine);
    }
    exactMatches = targetMatches;
  } else if (provenSlot) {
    const seenIds = new Set(exactMatches.map((c) => `${c.machine_id}:${c.connection_id}`));
    for (const c of conns) {
      const key = `${c.machine_id}:${c.connection_id}`;
      if (!seenIds.has(key) && matchesDerivedProvenSlot(c)) {
        exactMatches.push(c);
        seenIds.add(key);
      }
    }
  }
  const exactIds = new Set(exactMatches.map((c) => `${c.machine_id}:${c.connection_id}`));
  const otherMatches = (strictTarget && mode === "connect")
    ? []
    : conns.filter((c) =>
        (targetMachine ? c.machine_id === targetMachine : (hosts.size === 0 || hosts.has(c.machine_id)))
        && c.engine === sub.engine
        && !exactIds.has(`${c.machine_id}:${c.connection_id}`)
      );
  const byMachine = new Map();
  const candidates = (mode === "connect" || exactMatches.length > 0) ? exactMatches : otherMatches;
  for (const c of candidates) {
    const cur = byMachine.get(c.machine_id);
    if (!cur || (isIso(c) && !isIso(cur))) byMachine.set(c.machine_id, c);
  }
  const primaryList = [...byMachine.values()];
  const extraList = (strictTarget && mode === "connect")
    ? []
    : [...exactMatches, ...otherMatches].filter((c) => !primaryList.includes(c));
  const allList = [...primaryList, ...extraList];
  const missingHosts = targetMachine
    ? (primaryList.length === 0 ? [targetMachine] : [])
    : allKnownHosts.filter((m) => !hosts.has(m) && !byMachine.has(m));
  const isIsolableEngine = ["antigravity", "claude", "codex"].includes(sub.engine);
  const addable = isIsolableEngine
    ? missingHosts.filter((m) => {
        const engConns = conns.filter((c) => c.machine_id === m && c.engine === sub.engine);
        return engConns.some((c) =>
          !c.managed
          && !String(c.connection_id || "").startsWith("detected-")
          && c.auth_state !== "machine_unreachable"
          && c.auth_state !== "binary_missing"
        );
      })
    : [];
  const unreachable = missingHosts.filter((m) => !addable.includes(m));

  // Choisir un slot isolé non ambigu et sans collision avec un autre compte sur les machines à préparer.
  const sanitizeSlot = (raw) => String(raw || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 24);
  const slotOccupiedByOther = (candidateSlot, targetMachines) => {
    if (!candidateSlot) return true;
    return targetMachines.some((m) => {
      const fullId = `${slotPrefix}${candidateSlot}-${m}`;
      return conns.some((c) => {
        if (c.machine_id !== m || c.engine !== sub.engine || c.connection_id !== fullId) return false;
        const cEmail = String(c.account_email || "").trim().toLowerCase();
        // Occupé si un autre email est observé, ou si le slot ne provient pas d'une preuve exacte de ce compte.
        if (subEmailLow && cEmail && cEmail === subEmailLow) return false;
        return true;
      });
    });
  };
  const chooseIsolatedSlot = (targetMachines) => {
    const baseEmail = sanitizeSlot(subEmailLow || sub.account_label || "");
    const candidatesList = [];
    if (provenSlot) candidatesList.push(provenSlot);
    if (baseEmail && !candidatesList.includes(baseEmail)) candidatesList.push(baseEmail);
    for (let i = 2; i <= 9; i += 1) {
      const base = (baseEmail || "compte").slice(0, 22);
      candidatesList.push(`${base}${i}`);
    }
    return candidatesList.find((cand) => !slotOccupiedByOther(cand, targetMachines)) || "";
  };

  return {
    mode,
    targetMachine,
    strictTarget,
    hosts,
    isIso,
    primaryList,
    extraList,
    allList,
    addable,
    unreachable,
    isIsolableEngine,
    provenSlot,
    chooseIsolatedSlot,
  };
}

function verifyPreparedConnections(preparedEntries, freshConns, requestedMachines, sub, provenSlot) {
  const allowedMachines = new Set(requestedMachines || []);
  const subEmailLow = String((sub && sub.account_email) || "").trim().toLowerCase();
  const slotPrefix = `account-${(sub && sub.engine) || ""}-`;
  const verified = [];
  const rejected = [];
  for (const prep of (preparedEntries || [])) {
    if (!prep || !prep.connection_id || !prep.machine_id || !allowedMachines.has(prep.machine_id)) {
      rejected.push((prep && prep.machine_id) || "machine inconnue");
      continue;
    }
    const conn = (freshConns || []).find((c) =>
      c.machine_id === prep.machine_id
      && c.connection_id === prep.connection_id
      && c.engine === sub.engine
    );
    if (!conn) {
      rejected.push(prep.machine_id);
      continue;
    }
    const cEmail = String(conn.account_email || "").trim().toLowerCase();
    if (subEmailLow && cEmail && cEmail !== subEmailLow) {
      rejected.push(`${prep.machine_id} (compte différent : ${conn.account_email})`);
      continue;
    }
    const status = String(prep.status || "").toLowerCase();
    if (status === "already_exists") {
      const provenByEmail = Boolean(subEmailLow && cEmail && cEmail === subEmailLow);
      const provenBySlot = Boolean(
        provenSlot
        && !cEmail
        && conn.connection_id === `${slotPrefix}${provenSlot}-${conn.machine_id}`
      );
      if (!provenByEmail && !provenBySlot) {
        rejected.push(`${prep.machine_id} (profil déjà existant sans preuve)`);
        continue;
      }
    } else if (status !== "prepared") {
      // Seuls prepared et already_exists attestent la préparation : un reçu incomplet n'ouvre rien.
      rejected.push(`${prep.machine_id} (préparation non confirmée)`);
      continue;
    }
    verified.push(conn);
  }
  return { verified, rejected };
}

async function handleManageUsageAccount(sub, options = {}) {
  if (!state.data) {
    showFeedback("info", "…", "Vérification de l'état des machines, la fenêtre s'ouvre ensuite.");
    await loadStatus();
  }
  const conns = (state.data && state.data.connections) || [];
  const allKnownHosts = ((state.arbitrageData && state.arbitrageData.machines) || (state.data && state.data.known_machines) || []);
  const {
    mode,
    targetMachine,
    strictTarget,
    hosts,
    isIso,
    primaryList,
    extraList,
    allList,
    addable,
    unreachable,
    isIsolableEngine,
    provenSlot,
    chooseIsolatedSlot,
  } = resolveSubscriptionMachineTargets(sub, conns, allKnownHosts, options);
  const logoutFirst = mode === "switch";
  const isDone = (c) => c.auth_state === "authenticated" && (!sub.account_email || String(c.account_email || "").toLowerCase() === String(sub.account_email).toLowerCase());
  if (allList.length === 0 && addable.length === 0) {
    if (strictTarget && targetMachine) {
      const why = isIsolableEngine
        ? `machine injoignable ou CLI ${sub.engine} absent`
        : `profil isolé non pris en charge pour ${sub.engine}`;
      showFeedback("warn", "▲", `Impossible de connecter ${sub.account_label} sur ${targetMachine} : ${why}.`);
      return;
    }
    handleOpenPrepareFleetModal(sub.engine || "antigravity");
    return;
  }
  // Pour Antigravity en mode « Changer de compte » uniquement, proposer la bascule Trousseau macOS.
  // En mode « Connecter » (logout_first=false), aucune bascule de trousseau n'est déclenchée.
  let macVaultEntries = [];
  if (sub.engine === "antigravity" && mode === "switch") {
    try {
      const vData = await apiRequest("/api/accounts/macos-vault");
      const targetEmail = String(sub.account_email || sub.account_label || "").trim().toLowerCase();
      if (vData && Array.isArray(vData.machines)) {
        macVaultEntries = vData.machines
          .filter((m) => m && m.supported && (!targetMachine || m.machine_id === targetMachine))
          .map((m) => {
            const saved = Array.isArray(m.accounts) ? m.accounts.map((a) => String(a).toLowerCase()) : [];
            const active = String(m.active_email || "").toLowerCase();
            return {
              machine_id: m.machine_id,
              has_account: Boolean(targetEmail && saved.includes(targetEmail)),
              is_active: Boolean(targetEmail && active === targetEmail),
              busy: Boolean(m.busy),
              accounts: m.accounts || [],
              active_email: m.active_email || "",
            };
          });
      }
    } catch (_) {
      macVaultEntries = [];
    }
  }
  const instantVaultTargets = macVaultEntries.filter((m) => m.has_account && !m.is_active);
  const kindLabel = (c) => (isIso(c) ? "Profil réservé à Bridget" : "Profil principal de la machine");
  const renderPickRow = (c, idx, checked) => {
    const emailTag = c.account_email ? `<span class="pick-conn-email">${esc(c.account_email)}</span>` : "";
    return `<label class="pick-conn-row">
      <input type="checkbox" data-pick-conn="${idx}" ${checked ? "checked" : ""} />
      <span class="pick-conn-main" title="${esc(kindLabel(c))} · ${esc(c.connection_id)}">
        <span class="pick-conn-top"><strong>${esc(c.machine_id)}</strong> · ${isDone(c) ? '<span class="u-ok">✓ déjà connecté</span>' : '<span class="u-warn">✗ à connecter</span>'}${idx >= primaryList.length ? ` · <span class="pick-conn-kind">${kindLabel(c)}</span>${emailTag}` : ""}</span>
      </span>
    </label>`;
  };
  const primaryHtml = primaryList.map((c, idx) => renderPickRow(c, idx, strictTarget ? true : !isDone(c))).join("");
  const extraHtml = extraList.length
    ? `<details class="pick-conn-extra">
        <summary>Avancé : autres profils ${esc(sub.engine)} de ces machines (${extraList.length})</summary>
        <div class="pick-conn-list u-mt-8">${extraList.map((c, idx) => renderPickRow(c, primaryList.length + idx, false)).join("")}</div>
      </details>`
    : "";
  const vaultHtml = instantVaultTargets.length
    ? `<div class="u-mt-8 u-mb-10-0">
        <p class="row-sub u-mb-6"><strong>Bascule instantanée Trousseau macOS</strong> (sans repasser par Google) :</p>
        <div class="u-flex-row-wrap-5">${instantVaultTargets.map((m) => `<button class="btn sm" type="button" data-vault-switch-mac="${esc(m.machine_id)}" ${m.busy ? "disabled" : ""} title="${m.busy ? "Une tâche Antigravity est en cours sur ce Mac" : "Restaurer ce compte depuis le Trousseau macOS"}">${m.busy ? `${esc(m.machine_id)} (occupé)` : `Basculer ${esc(m.machine_id)}`}</button>`).join("")}</div>
      </div>`
    : "";
  const verb = logoutFirst ? "Changer" : "Connecter";
  const introNote = mode === "connect"
    ? (targetMachine
        ? `<p class="row-sub u-mb-10-0">Connecter <strong>${esc(sub.account_label)}</strong> sur <strong>${esc(targetMachine)}</strong> dans votre navigateur local, sans déconnecter ni modifier vos autres comptes.</p>`
        : `<p class="row-sub u-mb-10-0">Seules les machines manquantes ou déconnectées sont cochées. Cette action les connecte dans votre navigateur local sans toucher aux autres comptes.</p>`)
    : `<p class="row-sub u-mb-10-0">Remplacer le compte connecté sur les machines sélectionnées (une nouvelle authentification sera demandée).</p>`;
  const addHtml = addable.map((m) => `<label class="pick-conn-row"><input type="checkbox" data-add-machine="${esc(m)}" checked /><span class="pick-conn-main"><span class="pick-conn-top"><strong>${esc(m)}</strong> · <span class="pick-conn-kind">À connecter (nouveau profil isolé)</span></span><span class="pick-conn-id">Un seul profil isolé sera préparé pour ce compte.</span></span></label>`).join("");
  const showToggleAll = !strictTarget && (primaryList.length + addable.length) > 1;
  const body = `${introNote}${vaultHtml}
    ${showToggleAll ? '<div class="u-flex-end-mb8"><button class="btn sm" type="button" id="pickConnToggleAll">Tout décocher</button></div>' : ""}
    <div class="pick-conn-list">${primaryHtml}${addHtml}</div>
    ${unreachable.length ? `<p class="row-sub u-mt-8">Injoignable(s) pour l'instant : <strong>${unreachable.map(esc).join(", ")}</strong>.</p>` : ""}
    ${extraHtml}`;
  const modalTitle = logoutFirst
    ? (targetMachine ? `Changer de compte · ${sub.account_label} (${targetMachine})` : `Changer de compte · ${sub.account_label}`)
    : (targetMachine ? `Connecter · ${sub.account_label} (${targetMachine})` : `Connecter · ${sub.account_label}`);
  openModal(modalTitle, body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: targetMachine ? `${verb} sur ${targetMachine}` : `${verb} (${primaryList.length + addable.length})`,
      primary: true,
      onClick: async () => {
        const submitBtn = document.querySelector("#modalFoot .btn.primary");
        const picked = [];
        for (const cb of document.querySelectorAll("input[data-pick-conn]:checked")) {
          const item = allList[Number(cb.getAttribute("data-pick-conn"))];
          if (item) picked.push(item);
        }
        const adds = [...document.querySelectorAll("input[data-add-machine]:checked")].map((el) => el.getAttribute("data-add-machine"));
        if (adds.length) {
          if (submitBtn) {
            submitBtn.disabled = true;
            submitBtn.textContent = "Préparation…";
          }
          const slot = chooseIsolatedSlot(adds);
          if (!slot) {
            showFeedback("err", "✕", `Préparation refusée : aucun nom de profil isolé libre sans collision pour ${sub.account_label}.`);
            syncControls();
            return;
          }
          try {
            const res = await apiRequest("/api/accounts/prepare-fleet", { method: "POST", body: JSON.stringify({ slot, engine: sub.engine, machines: adds }) });
            await loadStatus();
            const { verified, rejected } = verifyPreparedConnections(
              res.prepared || [],
              (state.data && state.data.connections) || [],
              adds,
              sub,
              provenSlot,
            );
            picked.push(...verified);
            if (rejected.length) {
              showFeedback("err", "✕", `Connexion non lancée sur ${rejected.join(", ")} : le profil retourné n'est pas confirmé pour ${sub.account_label}.`);
            } else if (res.errors && res.errors.length) {
              showFeedback("warn", "▲", `Préparation partielle : ${res.errors.join(" ; ")}`);
            }
            if (strictTarget && verified.length === 0) {
              syncControls();
              return;
            }
          } catch (e) {
            showFeedback("err", "✕", `Préparation : ${e.message}`);
            syncControls();
            return;
          }
        }
        if (!picked.length) {
          syncControls();
          return;
        }
        closeModal();
        handleBatchLogin(picked, logoutFirst);
      },
    },
  ]);
  for (const vb of document.querySelectorAll("[data-vault-switch-mac]")) {
    vb.onclick = async () => {
      const mac = vb.getAttribute("data-vault-switch-mac");
      const targetEmail = String(sub.account_email || sub.account_label || "").trim();
      if (!mac || !targetEmail) return;
      vb.disabled = true;
      vb.textContent = `Bascule ${mac}...`;
      try {
        await apiRequest("/api/accounts/macos-vault/switch", {
          method: "POST",
          body: JSON.stringify({ machine_id: mac, email: targetEmail }),
        });
        closeModal();
        showFeedback("ok", "✓", `${mac} basculé sur ${targetEmail} via le Trousseau macOS (sans reconnexion).`);
        await Promise.all([loadStatus(), loadUsage(true, true)]);
      } catch (e) {
        vb.disabled = false;
        vb.textContent = `Basculer ${mac}`;
        showFeedback("err", "✕", `Bascule Trousseau (${mac}) : ${e.message}`);
      }
    };
  }
  const syncControls = () => {
    const pickBoxes = Array.from(document.querySelectorAll("input[data-pick-conn]"));
    const addBoxes = Array.from(document.querySelectorAll("input[data-add-machine]"));
    const checkedCount = pickBoxes.filter((b) => b.checked).length + addBoxes.filter((b) => b.checked).length;
    const submitBtn = document.querySelector("#modalFoot .btn.primary");
    if (submitBtn) {
      submitBtn.disabled = checkedCount === 0;
      submitBtn.textContent = checkedCount > 0
        ? (targetMachine && checkedCount === 1 ? `${verb} sur ${targetMachine}` : `${verb} (${checkedCount})`)
        : "Sélectionnez au moins 1 machine";
    }
    const toggleBtn = document.getElementById("pickConnToggleAll");
    if (toggleBtn) {
      const mainBoxes = [...pickBoxes.slice(0, primaryList.length), ...addBoxes];
      const allMainChecked = mainBoxes.length > 0 && mainBoxes.every((b) => b.checked);
      toggleBtn.textContent = allMainChecked ? "Tout décocher" : "Tout cocher";
    }
  };
  for (const cb of document.querySelectorAll("input[data-pick-conn], input[data-add-machine]")) {
    cb.onchange = syncControls;
  }
  const toggleBtn = document.getElementById("pickConnToggleAll");
  if (toggleBtn) {
    toggleBtn.onclick = () => {
      const pickBoxes = Array.from(document.querySelectorAll("input[data-pick-conn]"));
      const addBoxes = Array.from(document.querySelectorAll("input[data-add-machine]"));
      const mainBoxes = [...pickBoxes.slice(0, primaryList.length), ...addBoxes];
      const next = !mainBoxes.every((b) => b.checked);
      for (const b of mainBoxes) b.checked = next;
      if (!next) {
        for (const b of pickBoxes.slice(primaryList.length)) b.checked = false;
      }
      syncControls();
    };
  }
  syncControls();
}

async function handleManageMachineCell(machineId, engine, cell) {
  if (!state.data) await loadStatus();
  const conns = (state.data && state.data.connections) || [];
  const conn = conns.find((c) => c.machine_id === machineId && (c.connection_id === cell.connection_id || (c.covered_connections || []).includes(cell.connection_id)))
    || conns.find((c) => c.machine_id === machineId && c.engine === engine);
  if (!conn) { selectView("all"); return; }
  handleLogin(conn, cell.status === "connected", false);
}

function render() {
  updateTopbarAction();
  updateBreadcrumbs();
  updateTopbarMetricsAndBadges();
  const sh = document.getElementById("appShell");
  if (sh) sh.classList.toggle("is-activity", state.activeView === "activity");
  if (state.data) {
    const hb = document.getElementById("hostBadge");
    if (hb) hb.textContent = state.data.local_machine;
    const hr = document.getElementById("hostRow");
    if (hr) hr.title = `Hôte console : ${state.data.local_machine}`;
  }
  const instSettings = (state.instanceSettingsData && state.instanceSettingsData.settings) || null;
  if (state.activeView === "activity") {
    renderActivityView({
      data: state.activityData, detail: state.activityDetail, selected: state.activitySelected, selectedStepId: state.activityStepId,
      multi: state.activityMulti, kindFilter: state.activityKind, stateFilter: state.activityState,
      engineFilter: state.activityEngine, kairnFilter: state.activityKairn, sort: state.activitySort, query: state.activityQuery,
      railOpen: state.activityRailOpen, replay: state.activityReplay, loading: state.activityLoading, error: state.activityError,
      embedMode: state.embedMode, instanceSettings: instSettings,
      onRefresh: () => loadActivity(false),
      onToggleMulti: () => { state.activityMulti = !state.activityMulti; if (state.activityMulti && state.activityKind === "task") state.activityKind = "all"; saveBrowserUiPrefs(); loadActivity(false); },
      onKindFilter: (k) => { state.activityKind = (state.activityKind === k ? "all" : (k || "all")); if (state.activityKind === "task") state.activityMulti = false; saveBrowserUiPrefs(); loadActivity(false); },
      onStateFilter: (s) => { state.activityState = (state.activityState === s ? "all" : (s || "all")); saveBrowserUiPrefs(); loadActivity(false); },
      onEngineFilter: (e) => { state.activityEngine = e || "all"; saveBrowserUiPrefs(); loadActivity(false); },
      onKairnFilter: (k) => { state.activityKairn = k || "all"; saveBrowserUiPrefs(); render(); },
      onSort: (s) => { state.activitySort = s || "recent"; saveBrowserUiPrefs(); render(); },
      onClearFilters: () => { state.activityMulti = false; state.activityKind = "all"; state.activityState = "all"; state.activityEngine = "all"; state.activityKairn = "all"; state.activityQuery = ""; saveBrowserUiPrefs(); loadActivity(false); },
      onQuery: (q) => {
        state.activityQuery = q || "";
        saveBrowserUiPrefs();
        if (activitySearchTimer) clearTimeout(activitySearchTimer);
        activitySearchTimer = setTimeout(() => { loadActivity(true); }, 220);
      },
      onToggleRail: () => { state.activityRailOpen = !state.activityRailOpen; saveBrowserUiPrefs(); render(); },
      onSelectItem: (kind, id) => {
        stopActivityReplay();
        state.activitySelected = { kind, id };
        state.activityPinnedDeepLink = true;
        state.activityStepId = null;
        state.activityReplay = { enabled: false, index: 0, playing: false };
        if (state.embedMode === "drawer") state.activityRailOpen = false;
        loadActivityDetail(kind, id);
      },
      onSelectStep: (stepId) => { state.activityStepId = stepId; render(); },
      onToggleReplay: (enabled) => {
        stopActivityReplay();
        const events = (state.activityDetail && state.activityDetail.graph && state.activityDetail.graph.timeline) || [];
        state.activityReplay = { enabled: Boolean(enabled), index: enabled ? 0 : Math.max(0, events.length - 1), playing: false };
        render();
      },
      onReplaySeek: (idx) => {
        const events = (state.activityDetail && state.activityDetail.graph && state.activityDetail.graph.timeline) || [];
        const maxIdx = Math.max(0, events.length - 1);
        state.activityReplay.index = Math.max(0, Math.min(maxIdx, Number(idx) || 0));
        render();
      },
      onReplayTogglePlay: () => {
        const events = (state.activityDetail && state.activityDetail.graph && state.activityDetail.graph.timeline) || [];
        if (events.length <= 1) return;
        if (state.activityReplay.playing) {
          stopActivityReplay();
          render();
          return;
        }
        state.activityReplay.enabled = true;
        if (state.activityReplay.index >= events.length - 1) state.activityReplay.index = 0;
        state.activityReplay.playing = true;
        render();
        activityReplayTimer = setInterval(() => {
          const evs = (state.activityDetail && state.activityDetail.graph && state.activityDetail.graph.timeline) || [];
          if (!state.activityReplay.enabled || state.activityReplay.index >= evs.length - 1) {
            stopActivityReplay();
            render();
            return;
          }
          state.activityReplay.index += 1;
          render();
        }, 1200);
      },
      onCancel: handleCancelActivity,
      onSteerAgent: handleSteerAgent,
    });
    return;
  }
  if (state.activeView === "incidents") {
    renderIncidentsBoxView();
    return;
  }
  if (state.activeView === "energy") {
    renderUsageView({
      data: state.usageData,
      kairnCostsData: state.kairnCostsData,
      arbitrageData: state.arbitrageData,
      statusData: state.data,
      instanceSettings: instSettings,
      filter: state.usageFilter,
      usageTab: state.usageTab,
      analyticsData: state.usageAnalyticsData,
      analyticsLoading: state.usageAnalyticsLoading,
      analyticsLoadedWindow: state.usageAnalyticsLoadedWindow,
      analyticsWindow: state.usageAnalyticsWindow,
      analyticsMachine: state.usageAnalyticsMachine,
      analyticsProvider: state.usageAnalyticsProvider,
      analyticsBreakdown: state.usageAnalyticsBreakdown,
      efficiencyData: state.efficiencyData,
      efficiencyLoading: state.efficiencyLoading,
      efficiencyStep: state.efficiencyStep,
      efficiencyProject: state.efficiencyProject,
      efficiencySimParams: state.efficiencySimParams,
      efficiencySimResult: state.efficiencySimResult,
      efficiencySimLoading: state.efficiencySimLoading,
      refreshing: state.usageRefreshing,
      refreshingId: state.usageRefreshingId,
      lang: state.lang,
      onUsageTab: (tab) => {
        if (!["cost", "tokens", "efficiency", "limits"].includes(tab)) return;
        state.usageTab = tab;
        saveBrowserUiPrefs();
        if ((tab === "cost" || tab === "tokens") && (!state.usageAnalyticsData || state.usageAnalyticsLoadedWindow !== state.usageAnalyticsWindow)) {
          loadUsageAnalytics(state.usageAnalyticsWindow, false);
        }
        if (tab === "efficiency") {
          loadUsageEfficiency(false);
        }
        render();
      },
      onAnalyticsWindow: (days) => {
        const w = [1, 7, 30, 90].includes(Number(days)) ? Number(days) : 30;
        const changed = w !== state.usageAnalyticsWindow;
        state.usageAnalyticsWindow = w;
        saveBrowserUiPrefs();
        if (state.usageTab === "efficiency") {
          // Reinitialiser le pas auto uniquement si l'utilisateur n'a pas epingle de pas ou si 24h -> horaire
          if (w === 1 && state.efficiencyStep === "month") state.efficiencyStep = "hour";
          state.efficiencySimResult = null;
          loadUsageEfficiency(true);
        } else if (changed || !state.usageAnalyticsData || state.usageAnalyticsLoadedWindow !== w) {
          loadUsageAnalytics(w, true);
        }
        render();
      },
      onAnalyticsMachine: (m) => {
        state.usageAnalyticsMachine = m || "all";
        if (state.usageTab === "efficiency") { state.efficiencySimResult = null; loadUsageEfficiency(true); }
        render();
      },
      onAnalyticsProvider: (p) => {
        state.usageAnalyticsProvider = p || "all";
        if (state.usageTab === "efficiency") { state.efficiencySimResult = null; loadUsageEfficiency(true); }
        render();
      },
      onAnalyticsBreakdown: (b) => { state.usageAnalyticsBreakdown = b || "model"; render(); },
      onAnalyticsRetry: () => loadUsageAnalytics(state.usageAnalyticsWindow, true),
      onEfficiencyStep: (step) => {
        if (!["hour", "day", "month"].includes(step)) return;
        state.efficiencyStep = step;
        loadUsageEfficiency(true);
        render();
      },
      onEfficiencyProject: (proj) => {
        state.efficiencyProject = proj || "all";
        state.efficiencySimResult = null;
        loadUsageEfficiency(true);
        render();
      },
      onEfficiencyRetry: () => loadUsageEfficiency(true),
      onUpdateSimParams: (params) => { state.efficiencySimParams = { ...state.efficiencySimParams, ...params }; },
      onRunSimulation: (params) => runEfficiencySimulation(params),
      onOpenIntrospection: () => {
        state.settingsTab = "introspection";
        selectView("settings");
      },
      onFilter: (f) => { state.usageFilter = f || "all"; saveBrowserUiPrefs(); updateBreadcrumbs(); render(); },
      onRefresh: (force, subId) => loadUsage(Boolean(force), false, subId || null),
      onManageAccount: handleManageUsageAccount,
      onManageCell: handleManageMachineCell,
      onEditProfile: handleEditSubscriptionProfile,
      onModelTierChange: handleModelTierChange,
      onTriggerReset: handleTriggerBankedReset,
      onAccountsSwitch: handleAccountsSwitch,
      onPrepareFleet: handleOpenPrepareFleetModal,
      onSaveHeadroomPolicy: handleSaveHeadroomPolicy,
      onSimulateSteer: handleSimulateSteer,
    });
    return;
  }
  if (state.activeView === "fleet") {
    renderMachinesView({
      data: state.machinesData,
      tsPeersData: state.tsPeersData,
      instanceSettings: instSettings,
      selectedId: state.fleetSelectedId,
      layer: state.fleetLayer,
      lang: state.lang,
      fleetLayout: state.fleetLayout,
      fleetFullscreen: state.fleetFullscreen,
      onSelectNode: (id) => selectView("fleet", { sub: id }),
      onSetLayer: (layer) => selectView("fleet", { layer, replace: true }),
      onSaveLayout: handleSaveFleetLayout,
      onResetLayout: handleResetFleetLayout,
      onToggleFullscreen: () => { state.fleetFullscreen = !state.fleetFullscreen; render(); },
      onAddSsh: () => handleOpenSshModal(null),
      onAddServer: () => handleOpenAddServerModal(),
      onEditSsh: (m) => handleOpenSshModal(m),
      onRepair: handleRepairMachine,
      onCopyText: copyTextWithToast,
      onDeployClient: handleDeployClient,
      onBatchUpdate: handleBatchUpdateClients,
      onRemoveMachine: handleRemoveMachine,
      onReloadRegistry: handleReloadRegistry,
      onVaultAction: handleVaultAction,
      onInstallWorker: handleInstallWorker,
      onInlinePreflight: handleInlinePreflight,
      onInlineEnroll: handleInlineEnroll,
      onRefreshMachines: (force) => loadMachines(Boolean(force)),
    });
    return;
  }
  if (state.activeView === "settings") {
    renderSettingsView({
      data: state.settingsData,
      instanceSettingsData: state.instanceSettingsData,
      introspectionData: state.introspectionData,
      updatesData: state.updatesData,
      maintenanceData: state.maintenanceData,
      settingsTab: state.settingsTab,
      settingsFleetSub: state.settingsFleetSub,
      settingsScope: state.settingsScope,
      themePref: state.themePref,
      resolvedTheme: resolveTheme(state.themePref),
      lang: state.lang,
      grammaireId: lireIdGrammaireActif(),
      onSetGrammaire: (gid) => {
        appliquerDeclinaisonBridget(gid, document.documentElement);
        render();
      },
      onSetSettingsTab: (tab) => {
        state.settingsTab = tab || "appearance";
        selectView("settings", { sub: state.settingsTab, replace: true });
        if (state.settingsTab === "incidents") loadSupportIncidents(true);
      },
      onSetSettingsFleetSub: (sub) => { state.settingsFleetSub = sub || "updates"; render(); },
      onSetSettingsScope: (sc) => { state.settingsScope = sc || "global"; render(); },
      onSaveInstanceSettings: handleSaveInstanceSettings,
      onRunIntrospection: handleRunIntrospection,
      onActIntrospection: handleActIntrospection,
      onSetTheme: setThemePref,
      onSetLang: setLangPref,
      onSaveAutomanaged: handleSaveAutomanaged,
      onSyncFleet: handleSyncFleet,
      onSaveMaintenance: handleSaveMaintenance,
      onRunMaintenance: handleRunMaintenance,
      onRoutingPreview: handleRoutingPreview,
      onUpdatesGlobal: handleUpdatesGlobal,
      onUpdatesHostMode: handleUpdatesHostMode,
      onUpdatesCheck: handleUpdatesCheck,
      onUpdatesInstall: handleUpdatesInstall,
      kairnTestResult: state.kairnTestResult,
      onSaveKairn: handleSaveKairn,
      onTestKairn: handleTestKairn,
      onUnlinkKairn: handleUnlinkKairn,
      supportIncidentsCount: (state.supportTickets || []).filter((x) => x.statut === "nouveau" || x.statut === "en_cours").length,
      onMountIncidentsSection: mountIncidentsSection,
    });
    return;
  }
  renderAccountsView({
    data: state.data,
    machinesData: state.machinesData,
    incidentsData: state.incidentsData,
    snoozes: state.snoozes,
    lang: state.lang,
    onLogin: handleLogin,
    onRepairKeychain: (machineId) => {
      const m = (state.machinesData && state.machinesData.machines || []).find((x) => x.machine_id === machineId) || { machine_id: machineId };
      handleRepairMachine(m, { action: "macos_keychain_unlock_guide", label: "Déverrouiller le trousseau macOS" });
    },
    onOpenFleet: (machineId, layer) => selectView("fleet", { sub: machineId, layer: layer || "health" }),
    onRunMaintenance: handleRunMaintenance,
    onSnooze: handleSnoozeAction,
    onToggleIncidentsPause: handleToggleIncidentsPause,
    onIncidentAction: handleIncidentAction,
    onRefresh: () => { loadStatus(); loadMachines(true); loadIncidents(); },
  });
}

async function loadIncidents() {
  try {
    state.incidentsData = await apiRequest("/api/incidents");
    if (state.activeView === "actions") render();
  } catch {}
}

let incidentCollector = null;
let incidentPastilleCtrl = null;
let incidentBoxCtrl = null;
let incidentBoxHost = null;
let incidentSectionCleanup = null;

function defaultSupportReglages() {
  return {
    collecteContexteAuto: true,
    captureEcranActive: true,
    retentionPiecesJours: 90,
    tailleMaxPieceMo: 5,
    maxPiecesParTicket: 4,
    motsClesMasquesSup: [],
    webhookAlerte: "",
    pontKairnActif: false,
    pontKairnUrl: "",
    pontKairnProjetId: "",
    pontKairnJetonConfigure: false,
    pontKairnJetonEntrantConfigure: false,
  };
}

async function loadSupportIncidents(rerender = true) {
  try {
    const [listRes, regRes] = await Promise.all([
      apiRequest("/api/incidents?source=support"),
      apiRequest("/api/incidents/reglages"),
    ]);
    state.supportTickets = Array.isArray(listRes && listRes.tickets)
      ? listRes.tickets
      : (Array.isArray(listRes && listRes.incidents) ? listRes.incidents : []);
    if (regRes && regRes.reglages) state.supportReglages = regRes.reglages;
    rafraichirIncidentsUi();
    if (rerender && state.activeView === "settings" && state.settingsTab === "incidents") {
      render();
    }
  } catch {}
}

const INCIDENTS_LUS_KEY = "bridget.incidents.lus";
const INCIDENTS_EPINGLES_KEY = "bridget.incidents.epingles";

function readLocalJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocalJson(key, value) {
  try { window.localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function ticketEstOuvert(t) {
  return t.statut === "nouveau" || t.statut === "en_cours";
}

function ticketDerniereReponse(t) {
  const reps = Array.isArray(t.reponses) ? t.reponses : [];
  return reps.length ? reps[reps.length - 1] : null;
}

function ticketStatutMetier(t) {
  const draft = t.brouillonReponse && t.brouillonReponse.statut === "brouillon";
  if (ticketEstOuvert(t)) {
    const last = ticketDerniereReponse(t);
    if (draft || !last || !last.estEquipe) return "a_repondre";
  }
  if (t.statut === "resolu" && !ticketEstLu(t)) return "a_tester";
  return undefined;
}

function ticketEstLu(t) {
  const lus = readLocalJson(INCIDENTS_LUS_KEY, {});
  return Number(lus[t.id]) >= Number(t.version || 0);
}

function compterIncidentsActionsRequises() {
  return (state.supportTickets || []).filter((t) => ticketStatutMetier(t)).length;
}

function resumeIncidentUi(t) {
  const last = ticketDerniereReponse(t);
  const epingles = readLocalJson(INCIDENTS_EPINGLES_KEY, []);
  const brouillon = t.brouillonReponse && t.brouillonReponse.statut === "brouillon" ? t.brouillonReponse : undefined;
  const nbReponses = Array.isArray(t.reponses) ? t.reponses.length : Number(t.nbReponses || 0);
  return {
    id: t.id,
    numero: t.numero,
    titre: t.titre,
    categorie: t.categorie,
    priorite: t.priorite,
    statut: t.statut,
    auteurNom: t.auteurNom,
    creeLe: t.creeLe,
    nbReponses,
    nbMessages: nbReponses + 1,
    nbPieces: Array.isArray(t.pieces) ? t.pieces.length : 0,
    liaisonRoadmap: t.liaisonRoadmap || undefined,
    brouillonReponse: brouillon,
    lu: ticketEstLu(t),
    epingle: epingles.includes(t.id),
    dernierEchangeLe: last ? last.creeLe : (t.misAJourLe || t.creeLe),
    dernierAuteurNom: last ? last.auteurNom : t.auteurNom,
    dernierExtrait: String(last ? last.message : (t.description || "")).slice(0, 140),
    statutMetier: ticketStatutMetier(t),
  };
}

function detailIncidentUi(t) {
  const reps = Array.isArray(t.reponses) ? t.reponses : [];
  return Object.assign(resumeIncidentUi(t), {
    description: t.description || "",
    pieces: (t.pieces || []).filter((p) => !p.purgeeLe).map((p) => ({ id: p.id, nom: p.nom, typeMime: p.typeMime })),
    messages: reps.map((r) => ({
      id: r.id,
      auteurNom: r.auteurNom,
      estEquipe: Boolean(r.estEquipe),
      creeLe: r.creeLe,
      texte: r.message,
    })),
  });
}

function incidentsNavBadge() {
  const el = document.getElementById("countIncidents");
  if (!el) return;
  const n = compterIncidentsActionsRequises();
  el.textContent = n > 0 ? String(n) : "";
  el.className = n > 0 ? "nav-count err" : "nav-count hidden";
}

function rafraichirIncidentsUi() {
  incidentsNavBadge();
  if (incidentPastilleCtrl && typeof incidentPastilleCtrl.rafraichir === "function") incidentPastilleCtrl.rafraichir();
  if (incidentBoxCtrl && typeof incidentBoxCtrl.rafraichir === "function") incidentBoxCtrl.rafraichir();
}

function rapportVersPayload(rapport) {
  const blocs = [String(rapport.description || "").trim()];
  if (rapport.etapes && String(rapport.etapes).trim()) blocs.push(`Étapes pour reproduire :\n${String(rapport.etapes).trim()}`);
  if (rapport.attendu && String(rapport.attendu).trim()) blocs.push(`Ce que vous attendiez :\n${String(rapport.attendu).trim()}`);
  return {
    titre: rapport.titre,
    description: blocs.filter(Boolean).join("\n\n"),
    categorie: rapport.categorie,
    priorite: rapport.priorite,
    contexte: rapport.contexte,
    capturePngDataUrl: rapport.capturePngDataUrl,
    pieces: (rapport.piecesJointes || []).map((p) => ({ nom: p.nom, contenuBase64: p.dataUrl })),
  };
}

function ensureIncidentKitReady() {
  const ik = window.IncidentKit;
  if (!ik) return null;
  if (!incidentCollector && typeof ik.creerCollecteurContexte === "function") {
    incidentCollector = ik.creerCollecteurContexte({ ecran: () => state.activeView || "console" });
  }
  if (!incidentPastilleCtrl && typeof ik.creerPastilleIncident === "function") {
    incidentPastilleCtrl = ik.creerPastilleIncident({
      async envoyer(rapport) {
        await apiRequest("/api/incidents", {
          method: "POST",
          body: JSON.stringify(rapportVersPayload(rapport)),
        });
        await loadSupportIncidents(true);
      },
      lireContexte() {
        if (!incidentCollector) return undefined;
        const ctx = incidentCollector.capturer ? incidentCollector.capturer() : undefined;
        if (ctx) ctx.ecran = state.activeView || "console";
        return ctx;
      },
      reglages() {
        return state.supportReglages || defaultSupportReglages();
      },
      compterActionsRequises: compterIncidentsActionsRequises,
      ouvrirSuivi() {
        selectView("incidents");
      },
    }, {
      titre: "Signaler un incident",
      sousTitre: "Contexte technique masqué automatiquement (mots de passe et jetons exclus).",
      portee: "bridget-console",
      surSucces(msg) {
        showFeedback("ok", "●", msg || "Incident enregistré.");
      },
    });
  }
  return ik;
}

function openIncidentReportPanel() {
  ensureIncidentKitReady();
  if (incidentPastilleCtrl && typeof incidentPastilleCtrl.ouvrir === "function") {
    incidentPastilleCtrl.ouvrir();
  } else {
    showFeedback("err", "!", "Module incident-kit non chargé.");
  }
}

async function changerStatutIncident(id, statut) {
  await apiRequest(`/api/incidents/${encodeURIComponent(id)}/statut`, {
    method: "PATCH",
    body: JSON.stringify({ statut }),
  });
  await loadSupportIncidents(false);
}

async function validerBrouillonIncident(id, message) {
  await apiRequest(`/api/incidents/${encodeURIComponent(id)}/brouillon/valider`, {
    method: "POST",
    body: JSON.stringify({ message }),
  });
  await loadSupportIncidents(false);
}

async function rejeterBrouillonIncident(id) {
  await apiRequest(`/api/incidents/${encodeURIComponent(id)}/brouillon/rejeter`, {
    method: "POST",
    body: JSON.stringify({}),
  });
  await loadSupportIncidents(false);
}

// Vue dédiée « Mes incidents » : boîte de restitution montée une seule fois
// tant que l'hôte reste dans le DOM, puis simplement rafraîchie.
function renderIncidentsBoxView() {
  const root = document.getElementById("accountsRoot");
  if (!root) return;
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");
  if (incidentBoxCtrl && incidentBoxHost && incidentBoxHost.isConnected && root.contains(incidentBoxHost)) {
    incidentBoxCtrl.rafraichir();
    return;
  }
  if (incidentBoxCtrl) {
    try { incidentBoxCtrl.detruire(); } catch {}
    incidentBoxCtrl = null;
  }
  const ik = ensureIncidentKitReady();
  root.textContent = "";
  incidentBoxHost = document.createElement("div");
  incidentBoxHost.className = "ik-host";
  root.appendChild(incidentBoxHost);
  if (!ik || typeof ik.creerBoiteIncidents !== "function") {
    incidentBoxHost.textContent = "Module @guthubrx/incident-kit indisponible.";
    return;
  }
  incidentBoxCtrl = ik.creerBoiteIncidents({
    lister: () => (state.supportTickets || []).map(resumeIncidentUi),
    async lireDetail(id) {
      const t = (state.supportTickets || []).find((x) => x.id === id);
      return t ? detailIncidentUi(t) : null;
    },
    marquerLu(id, lu) {
      const t = (state.supportTickets || []).find((x) => x.id === id);
      const lus = readLocalJson(INCIDENTS_LUS_KEY, {});
      if (lu && t) lus[id] = Number(t.version || 0);
      else delete lus[id];
      writeLocalJson(INCIDENTS_LUS_KEY, lus);
      incidentsNavBadge();
      if (incidentPastilleCtrl) incidentPastilleCtrl.rafraichir();
    },
    epingler(id, epingle) {
      const set = new Set(readLocalJson(INCIDENTS_EPINGLES_KEY, []));
      if (epingle) set.add(id); else set.delete(id);
      writeLocalJson(INCIDENTS_EPINGLES_KEY, [...set]);
    },
    async repondre(id, texte, pieces) {
      await apiRequest(`/api/incidents/${encodeURIComponent(id)}/reponses`, {
        method: "POST",
        body: JSON.stringify({
          message: texte,
          estEquipe: true,
          pieces: (pieces || []).map((p) => ({ nom: p.nom, contenuBase64: p.dataUrl })),
        }),
      });
      await loadSupportIncidents(false);
    },
    changerStatut: changerStatutIncident,
    validerBrouillon: validerBrouillonIncident,
    rejeterBrouillon: rejeterBrouillonIncident,
    ouvrirDeclaration: openIncidentReportPanel,
  }, {
    titre: "Mes incidents",
    hote: incidentBoxHost,
    estAdmin: true,
    surNotification(msg, isErr) {
      showFeedback(isErr ? "err" : "ok", isErr ? "!" : "●", msg);
    },
  });
  if (!state.supportTickets) loadSupportIncidents(false);
}

function demonterIncidentsBox() {
  if (!incidentBoxCtrl) return;
  try { incidentBoxCtrl.detruire(); } catch {}
  incidentBoxCtrl = null;
  incidentBoxHost = null;
}

function mountIncidentsSection(host) {
  if (!host) return;
  if (typeof incidentSectionCleanup === "function") {
    try { incidentSectionCleanup(); } catch {}
    incidentSectionCleanup = null;
  }
  const ik = ensureIncidentKitReady();
  if (!ik || typeof ik.creerSectionReglagesIncidents !== "function") {
    host.textContent = "Module @guthubrx/incident-kit indisponible.";
    return;
  }
  const section = ik.creerSectionReglagesIncidents({
    lister: () => (state.supportTickets || []).map(resumeIncidentUi),
    lireReglages: () => state.supportReglages || defaultSupportReglages(),
    async enregistrerReglages(reglages) {
      const res = await apiRequest("/api/incidents/reglages", {
        method: "PUT",
        body: JSON.stringify(reglages),
      });
      if (res && res.reglages) state.supportReglages = res.reglages;
    },
    async appairerKairn(code) {
      const res = await apiRequest("/api/incidents/pont-kairn/appairer", {
        method: "POST",
        body: JSON.stringify({ code }),
      });
      if (res && res.reglages) state.supportReglages = res.reglages;
    },
    async deconnecterKairn() {
      const res = await apiRequest("/api/incidents/pont-kairn/deconnecter", {
        method: "POST",
        body: JSON.stringify({}),
      });
      if (res && res.reglages) state.supportReglages = res.reglages;
    },
  }, {
    id: "incidents",
    titre: "Incidents & Support",
    estAdmin: true,
    modeReglagesUniquement: true,
    surNotification(msg, isErr) {
      showFeedback(isErr ? "err" : "ok", isErr ? "!" : "●", msg);
    },
  });
  const handle = section.monter(host, {
    rafraichirNavigation() {
      if (state.activeView === "settings" && state.settingsTab === "incidents") {
        loadSupportIncidents(false);
      }
    },
  });
  incidentSectionCleanup = () => {
    if (handle && typeof handle.detruire === "function") handle.detruire();
    else if (typeof handle === "function") handle();
  };
  if (!state.supportReglages) {
    loadSupportIncidents(true);
  }
}

async function handleToggleIncidentsPause(paused) {
  try {
    await apiRequest("/api/incidents/pause", {
      method: "POST",
      body: JSON.stringify({ paused: Boolean(paused), reason: paused ? "Pause console Bridget" : "" }),
    });
    showToast(paused ? "Auto-maintenance mise en pause." : "Auto-maintenance reprise.", "ok");
    await loadIncidents();
  } catch (err) {
    showToast(err.message || "Erreur de mise en pause.", "err");
  }
}

async function handleIncidentAction(incidentId, action) {
  try {
    await apiRequest("/api/incidents/action", {
      method: "POST",
      body: JSON.stringify({ incident_id: incidentId, action }),
    });
    showToast(action === "dismiss" ? "Incident classé faux positif." : "Incident clôturé.", "ok");
    await loadIncidents();
  } catch (err) {
    showToast(err.message || "Action incident refusée.", "err");
  }
}

let usageAnalyticsReqSeq = 0;

async function loadUsageAnalytics(windowDays = state.usageAnalyticsWindow, force = false) {
  const w = [1, 7, 30, 90].includes(Number(windowDays)) ? Number(windowDays) : 30;
  if (!force && state.usageAnalyticsData && state.usageAnalyticsLoadedWindow === w) return;
  usageAnalyticsReqSeq += 1;
  const seq = usageAnalyticsReqSeq;
  state.usageAnalyticsLoading = true;
  if (state.activeView === "energy" && (state.usageTab === "cost" || state.usageTab === "tokens")) render();
  try {
    const res = await apiRequest(`/api/usage/analytics?window_days=${w}`);
    if (seq !== usageAnalyticsReqSeq) return;
    state.usageAnalyticsData = res;
    state.usageAnalyticsLoadedWindow = w;
  } catch (e) {
    if (seq !== usageAnalyticsReqSeq) return;
    state.usageAnalyticsData = {
      degraded: true,
      degraded_reason: e.message || "erreur réseau",
      kairn_configured: false,
      base_url: "",
      analytics: null,
      by_roadmap_item: [],
    };
  } finally {
    if (seq === usageAnalyticsReqSeq) {
      state.usageAnalyticsLoading = false;
      if (state.activeView === "energy" && (state.usageTab === "cost" || state.usageTab === "tokens")) render();
    }
  }
}

let usageEfficiencyReqSeq = 0;

async function loadUsageEfficiency(force = false) {
  const w = [1, 7, 30, 90].includes(Number(state.usageAnalyticsWindow)) ? Number(state.usageAnalyticsWindow) : 7;
  const step = state.efficiencyStep || (w <= 1 ? "hour" : (w <= 30 ? "day" : "month"));
  const mach = state.usageAnalyticsMachine || "all";
  const prov = state.usageAnalyticsProvider || "all";
  const proj = state.efficiencyProject || "all";
  const tzOffsetMin = -new Date().getTimezoneOffset();
  const key = `${w}|${step}|${mach}|${prov}|${proj}|${tzOffsetMin}`;
  if (!force && state.efficiencyData && state.efficiencyLoadedKey === key) return;
  usageEfficiencyReqSeq += 1;
  const seq = usageEfficiencyReqSeq;
  state.efficiencyLoading = true;
  if (state.activeView === "energy" && state.usageTab === "efficiency") render();
  try {
    const qs = new URLSearchParams({
      window_days: String(w),
      step,
      machine: mach,
      provider: prov,
      project: proj,
      tz_offset_min: String(tzOffsetMin),
    });
    const res = await apiRequest(`/api/usage/efficiency?${qs.toString()}`);
    if (seq !== usageEfficiencyReqSeq) return;
    state.efficiencyData = res;
    state.efficiencyLoadedKey = key;
  } catch (e) {
    if (seq !== usageEfficiencyReqSeq) return;
    state.efficiencyData = { error: e.message || "Erreur chargement cockpit efficacité" };
  } finally {
    if (seq === usageEfficiencyReqSeq) {
      state.efficiencyLoading = false;
      if (state.activeView === "energy" && state.usageTab === "efficiency") render();
    }
  }
}

let efficiencySimReqSeq = 0;

async function runEfficiencySimulation(params) {
  state.efficiencySimParams = { ...state.efficiencySimParams, ...params };
  efficiencySimReqSeq += 1;
  const seq = efficiencySimReqSeq;
  state.efficiencySimLoading = true;
  if (state.activeView === "energy" && state.usageTab === "efficiency") render();
  try {
    const w = [1, 7, 30, 90].includes(Number(state.usageAnalyticsWindow)) ? Number(state.usageAnalyticsWindow) : 7;
    const body = {
      window_days: w,
      machine: state.usageAnalyticsMachine || "all",
      provider: state.usageAnalyticsProvider || "all",
      project: state.efficiencyProject || "all",
      ...state.efficiencySimParams,
    };
    const res = await apiRequest("/api/usage/efficiency/simulate", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (seq !== efficiencySimReqSeq) return;
    state.efficiencySimResult = res;
  } catch (e) {
    if (seq !== efficiencySimReqSeq) return;
    showFeedback("err", "!", e.message || "Simulation impossible");
  } finally {
    if (seq === efficiencySimReqSeq) {
      state.efficiencySimLoading = false;
      if (state.activeView === "energy" && state.usageTab === "efficiency") render();
    }
  }
}

async function loadUsage(forceRefresh = false, silent = false, subscriptionId = null) {
  const btn = document.getElementById("refreshBtn");
  state.usageRefreshing = true;
  state.usageRefreshingId = subscriptionId || null;
  if (!silent && btn) btn.disabled = true;
  if (state.activeView === "usage") render();
  try {
    state.usageData = forceRefresh
      ? await apiRequest("/api/usage/refresh", {
          method: "POST",
          body: JSON.stringify(subscriptionId ? { subscription_id: subscriptionId } : {}),
        })
      : await apiRequest("/api/usage");
    if (!(state.data && state.data.kairn_configured === false)) {
      apiRequest("/api/kairn/costs?window_days=90").then((kc) => {
        state.kairnCostsData = kc;
        if (state.activeView === "energy") render();
      }).catch(() => {});
    }
    if (!silent && forceRefresh) {
      showFeedback("ok", "✓", subscriptionId ? "Abonnement actualisé (0 jeton LLM)." : "Quotas actualisés (0 jeton LLM consommé).");
    }
  } catch (e) {
    if (!silent) showFeedback("err", "✕", `Quotas : ${e.message}`);
  } finally {
    state.usageRefreshing = false;
    state.usageRefreshingId = null;
    if (!silent && btn) btn.disabled = false;
    updateTopbarMetricsAndBadges();
    if (state.activeView === "energy") render();
    maybeApplyDirectedAccountAction();
  }
}

async function handleUpdatesGlobal(automatic) {
  try {
    state.updatesData = await apiRequest("/api/updates/policy", {
      method: "POST",
      body: JSON.stringify({ automatic: Boolean(automatic) }),
    });
    showFeedback("ok", "✓", automatic ? "Mode global défini sur Automatique." : "Mode global défini sur Manuel.");
    if (state.activeView === "settings") render();
  } catch (e) {
    showFeedback("err", "✕", `Mises à jour : ${e.message}`);
    loadSettings();
  }
}

async function handleUpdatesHostMode(host, mode) {
  try {
    state.updatesData = await apiRequest("/api/updates/policy", {
      method: "POST",
      body: JSON.stringify({ host, mode }),
    });
    const lbl = mode === "auto" ? "Automatique" : (mode === "manual" ? "Manuel" : "Défaut global");
    showFeedback("ok", "✓", `Serveur ${host} réglé sur ${lbl}.`);
    if (state.activeView === "settings") render();
  } catch (e) {
    showFeedback("err", "✕", `Mises à jour (${host}) : ${e.message}`);
    loadSettings();
  }
}

async function handleUpdatesCheck() {
  try {
    state.updatesData = await apiRequest("/api/updates/check", { method: "POST", body: JSON.stringify({}) });
    showFeedback("ok", "✓", "Vérification des mises à jour lancée sur la flotte.");
    if (state.activeView === "settings") render();
  } catch (e) {
    showFeedback("err", "✕", `Vérification : ${e.message}`);
  }
}

async function handleUpdatesInstall(version) {
  if (!version) return;
  try {
    state.updatesData = await apiRequest("/api/updates/install", {
      method: "POST",
      body: JSON.stringify({ version }),
    });
    showFeedback("ok", "✓", `Installation de Bridget v${version} demandée pour la flotte.`);
    if (state.activeView === "settings") render();
  } catch (e) {
    showFeedback("err", "✕", `Installation v${version} : ${e.message}`);
  }
}

async function loadMachines(forceRefresh = false) {
  const btn = document.getElementById("refreshBtn");
  if (btn) btn.disabled = true;
  try {
    const qs = forceRefresh ? "?refresh=1" : "";
    state.machinesData = await apiRequest(`/api/machines${qs}`);
    updateTopbarMetricsAndBadges();
    if (state.activeView === "fleet" || state.activeView === "actions") render();
  } catch (e) {
    showFeedback("err", "✕", `Machines : ${e.message}`);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function loadTailscalePeers() {
  try {
    state.tsPeersData = await apiRequest("/api/machines/tailscale-peers", { method: "GET" });
    if (state.activeView === "fleet") render();
  } catch {}
}

let fleetLayoutSaveTimer = null;

function normalizeFleetLayout(raw) {
  const obj = raw && typeof raw === "object" ? raw : {};
  return {
    preset: ["concentric", "horizontal", "vertical"].includes(obj.preset) ? obj.preset : "concentric",
    positions: (obj.positions && typeof obj.positions === "object" && !Array.isArray(obj.positions)) ? obj.positions : {},
    viewport: (obj.viewport && typeof obj.viewport === "object" && Number.isFinite(obj.viewport.x) && Number.isFinite(obj.viewport.y) && Number.isFinite(obj.viewport.zoom))
      ? { x: obj.viewport.x, y: obj.viewport.y, zoom: obj.viewport.zoom }
      : null,
    canvas_height: typeof obj.canvas_height === "number" && Number.isFinite(obj.canvas_height)
      ? Math.max(300, Math.min(1000, Math.round(obj.canvas_height)))
      : 460,
  };
}

async function loadFleetLayout() {
  try {
    const res = await apiRequest("/api/machines/layout", { method: "GET" });
    if (res && typeof res === "object") {
      state.fleetLayout = normalizeFleetLayout(res);
      try { localStorage.setItem("bridget_fleet_layout_v2", JSON.stringify(state.fleetLayout)); } catch {}
      if (state.activeView === "fleet") render();
    }
  } catch {}
}

function persistFleetLayoutRemote(layout, debounceMs = 0) {
  const send = async () => {
    try {
      await apiRequest("/api/machines/layout", {
        method: "POST",
        body: JSON.stringify(layout),
      });
    } catch (e) {
      showFeedback("err", "✕", `Disposition de carte : ${e.message}`);
    }
  };
  if (fleetLayoutSaveTimer) { clearTimeout(fleetLayoutSaveTimer); fleetLayoutSaveTimer = null; }
  if (debounceMs > 0) {
    fleetLayoutSaveTimer = setTimeout(send, debounceMs);
  } else {
    send();
  }
}

function handleSaveFleetLayout(patch, opts = {}) {
  const next = normalizeFleetLayout({ ...state.fleetLayout, ...(patch || {}) });
  state.fleetLayout = next;
  try { localStorage.setItem("bridget_fleet_layout_v2", JSON.stringify(next)); } catch {}
  if (opts.rerender !== false && state.activeView === "fleet") render();
  persistFleetLayoutRemote(next, opts.debounceMs || 0);
}

async function handleResetFleetLayout(presetOverride) {
  const preset = ["concentric", "horizontal", "vertical"].includes(presetOverride)
    ? presetOverride
    : (state.fleetLayout.preset || "concentric");
  const next = normalizeFleetLayout({
    preset,
    positions: {},
    viewport: null,
    canvas_height: state.fleetLayout.canvas_height || 460,
  });
  state.fleetLayout = next;
  try { localStorage.setItem("bridget_fleet_layout_v2", JSON.stringify(next)); } catch {}
  if (state.activeView === "fleet") render();
  persistFleetLayoutRemote(next, 0);
  if (!presetOverride) {
    showFeedback("ok", "✓", state.lang === "en" ? "Map layout restored." : "Disposition de la carte réinitialisée.");
  }
}

async function loadSnoozes() {
  try {
    const res = await apiRequest("/api/actions/snooze", { method: "GET" });
    state.snoozes = (res && res.snoozes) || {};
    updateTopbarMetricsAndBadges();
    if (state.activeView === "actions") render();
  } catch {}
}

async function handleSnoozeAction(key, hours, clear) {
  try {
    const res = await apiRequest("/api/actions/snooze", {
      method: "POST",
      body: JSON.stringify({ key, hours: clear ? 0 : (hours || 24) }),
    });
    state.snoozes = (res && res.snoozes) || state.snoozes;
    showFeedback("ok", "✓", clear ? "Alerte réactivée." : `Alerte ignorée pendant ${hours || 24} h.`);
    render();
  } catch (e) {
    showFeedback("err", "✕", `Sourdine : ${e.message}`);
  }
}

async function handleSaveHeadroomPolicy(policy) {
  try {
    const res = await apiRequest("/api/usage/headroom-policy", {
      method: "POST",
      body: JSON.stringify(policy),
    });
    if (state.usageData && state.usageData.headroom && res) {
      state.usageData.headroom.batch_allowed = Boolean(res.batch_allowed);
      state.usageData.headroom.steer_on_deplete = Boolean(res.steer_on_deplete);
    }
    showFeedback("ok", "✓", "Règle de marge enregistrée (lue automatiquement par bridget_usage).");
    loadUsage(false, true);
  } catch (e) {
    showFeedback("err", "✕", `Marge : ${e.message}`);
  }
}

async function handleSimulateSteer() {
  try {
    const res = await apiRequest("/api/usage/steer-notify", {
      method: "POST",
      body: JSON.stringify({ dry_run: true }),
    });
    showFeedback("ok", "●", `${res.ui_state || "Simulation steer"} : ${res.body || ""}`);
  } catch (e) {
    showFeedback("err", "✕", `Simulation steer : ${e.message}`);
  }
}

async function handleSteerAgent(to, body) {
  try {
    const res = await apiRequest("/api/usage/steer-notify", {
      method: "POST",
      body: JSON.stringify({ to, body }),
    });
    showFeedback("ok", "✓", res.ui_state || `Consigne steer envoyée à ${to}.`);
  } catch (e) {
    showFeedback("err", "✕", `Steer refusé : ${e.message}`);
  }
}

let lastInlinePreflight = null;

function validateInlineEnrollForm(form) {
  const msg = document.getElementById("inlEnrollMsg");
  const idEl = document.getElementById("inlSrvId");
  const hostEl = document.getElementById("inlSrvHost");
  const userEl = document.getElementById("inlSrvUser");
  if (idEl) idEl.classList.remove("is-invalid");
  if (hostEl) hostEl.classList.remove("is-invalid");
  if (userEl) userEl.classList.remove("is-invalid");

  if (!form.id) {
    if (idEl) { idEl.classList.add("is-invalid"); idEl.focus(); }
    const txt = "Indiquez d'abord le nom du serveur.";
    if (msg) msg.textContent = txt;
    showFeedback("warn", "▲", txt);
    return false;
  }
  if (!form.host) {
    if (hostEl) { hostEl.classList.add("is-invalid"); hostEl.focus(); }
    const txt = "Indiquez l'adresse IP ou le domaine du serveur.";
    if (msg) msg.textContent = txt;
    showFeedback("warn", "▲", txt);
    return false;
  }
  if (!form.user) {
    if (userEl) { userEl.classList.add("is-invalid"); userEl.focus(); }
    const txt = "Renseignez l'utilisateur SSH de ce serveur (aucun utilisateur par défaut).";
    if (msg) msg.textContent = txt;
    showFeedback("warn", "▲", txt);
    return false;
  }
  return true;
}

function renderInlineSshRecovery(box, form, err, allowForceOffline) {
  if (!box) return;
  const payload = (err && err.payload) || {};
  const kind = payload.ssh_error_kind || (String(err?.message || "").toLowerCase().includes("permission denied") ? "auth_denied" : "ssh_error");
  const raw = payload.ssh_error || (err && err.message) || "Connexion SSH impossible";
  const port = form.port || 22;
  const host = form.host || form.id;
  const copyIdCmd = `ssh-copy-id -p ${port} ${form.user}@${host}`;
  const pubkey = (state.machinesData && state.machinesData.local_ssh_pubkey) || "";

  let title = `Connexion SSH impossible vers ${form.user}@${host}`;
  let desc = "Corrigez les paramètres SSH ci-dessous puis relancez le test.";
  if (kind === "auth_denied") {
    title = `Accès SSH refusé pour ${form.user}@${host}`;
    desc = `Le serveur répond sur le port ${port}, mais refuse l'utilisateur « ${form.user} » ou votre clé SSH locale. Vérifiez le nom d'utilisateur ou autorisez votre clé publique sur le serveur.`;
  } else if (kind === "port_refused") {
    title = `Port SSH ${port} refusé sur ${host}`;
    desc = "Le service SSH écoute sur un autre port (ex. 2222) ou n'est pas démarré sur ce serveur.";
  } else if (kind === "timeout") {
    title = `Serveur ${host} injoignable (délai dépassé)`;
    desc = "Vérifiez que la machine est allumée et connectée à Tailscale.";
  }

  box.className = "ssh-diag-box";
  box.innerHTML = `<div class="ssh-diag-head"><span class="ssh-diag-title">✕ ${esc(title)}</span></div>
    <div class="ssh-diag-desc">${esc(desc)}</div>
    <div class="ssh-diag-raw">${esc(raw)}</div>
    <div class="ssh-diag-actions">
      <button class="btn primary sm" type="button" id="inlFixUserBtn">Changer l'utilisateur SSH</button>
      ${kind === "port_refused" ? `<button class="btn sm" type="button" id="inlFixPortBtn">Changer le port SSH</button>` : ""}
      ${pubkey ? `<button class="btn sm" type="button" id="inlCopyPubBtn">Copier ma clé publique SSH</button>` : ""}
      <button class="btn sm" type="button" id="inlCopyIdBtn">Copier ssh-copy-id</button>
      <button class="btn sm" type="button" id="inlRetryConnBtn">↻ Retester</button>
      ${allowForceOffline ? `<button class="btn subtle sm" type="button" id="inlForceEnrollBtn">Raccorder quand même (hors ligne)</button>` : ""}
    </div>`;
  box.classList.remove("hidden");

  const fixUser = document.getElementById("inlFixUserBtn");
  if (fixUser) fixUser.onclick = () => {
    const el = document.getElementById("inlSrvUser");
    if (el) { el.classList.add("is-invalid"); el.focus(); el.select(); }
  };
  const fixPort = document.getElementById("inlFixPortBtn");
  if (fixPort) fixPort.onclick = () => {
    const el = document.getElementById("inlSrvPort");
    if (el) { el.focus(); el.select(); }
  };
  const copyPub = document.getElementById("inlCopyPubBtn");
  if (copyPub) copyPub.onclick = () => copyTextWithToast(pubkey, "Clé publique SSH locale copiée.");
  const copyId = document.getElementById("inlCopyIdBtn");
  if (copyId) copyId.onclick = () => copyTextWithToast(copyIdCmd, "Commande ssh-copy-id copiée.");
  const retryBtn = document.getElementById("inlRetryConnBtn");
  if (retryBtn) retryBtn.onclick = () => document.getElementById("inlTestConnBtn")?.click();
  const forceBtn = document.getElementById("inlForceEnrollBtn");
  if (forceBtn) forceBtn.onclick = () => handleInlineEnroll(form, { forceOffline: true });
}

async function handleInlinePreflight(form) {
  const msg = document.getElementById("inlEnrollMsg");
  const box = document.getElementById("inlPreflightBox");
  if (!validateInlineEnrollForm(form)) return null;
  if (msg) msg.textContent = "Test de connexion SSH et détection des outils...";
  try {
    const pf = await apiRequest("/api/machines/preflight", {
      method: "POST",
      body: JSON.stringify({
        ssh_target: form.id,
        hostname: form.host,
        user: form.user,
        port: form.port || undefined,
        ipv4_only: true,
      }),
    });
    lastInlinePreflight = { id: form.id, host: form.host, user: form.user, port: form.port || 22, pf };
    if (box) {
      box.className = "preflight-box";
      box.innerHTML = `<strong>✓ ${esc(pf.os)} ${esc(pf.arch)}</strong> · port <code>${esc(pf.detected_port || 22)}</code> · utilisateur <code>${esc(pf.remote_user)}</code> · CLIs : <code>${esc((pf.detected_engines || []).join(", ") || "aucun")}</code> · coffre : ${pf.vault_tool_ready ? "prêt" : "absent"}`;
      box.classList.remove("hidden");
    }
    if (msg) msg.textContent = `Connexion OK (port ${pf.detected_port || 22}).`;
    showFeedback("ok", "✓", `Connexion SSH vérifiée sur ${form.id} (port ${pf.detected_port || 22}).`);
    return pf;
  } catch (e) {
    lastInlinePreflight = null;
    if (msg) msg.textContent = "Connexion SSH échouée : corrigez ci-dessus avant de raccorder.";
    renderInlineSshRecovery(box, form, e, false);
    showFeedback("err", "✕", `Test connexion : ${e.message}`);
    return null;
  }
}

async function handleInlineEnroll(form, opts = {}) {
  const msg = document.getElementById("inlEnrollMsg");
  const box = document.getElementById("inlPreflightBox");
  if (!validateInlineEnrollForm(form)) return;
  const forceOffline = Boolean(opts && opts.forceOffline);
  if (msg) msg.textContent = forceOffline ? "Raccordement hors ligne en cours..." : "Vérification SSH et calcul de l'aperçu...";
  try {
    let pf = (lastInlinePreflight
      && lastInlinePreflight.id === form.id
      && lastInlinePreflight.host === form.host
      && lastInlinePreflight.user === form.user)
      ? lastInlinePreflight.pf
      : null;
    if (!pf && !forceOffline) {
      try {
        pf = await apiRequest("/api/machines/preflight", {
          method: "POST",
          body: JSON.stringify({
            ssh_target: form.id,
            hostname: form.host,
            user: form.user,
            port: form.port || undefined,
            ipv4_only: true,
          }),
        });
        lastInlinePreflight = { id: form.id, host: form.host, user: form.user, port: form.port || 22, pf };
      } catch (sshErr) {
        if (msg) msg.textContent = "Raccordement mis en pause : la connexion SSH a échoué.";
        renderInlineSshRecovery(box, form, sshErr, true);
        showFeedback("err", "✕", `Connexion SSH refusée sur ${form.id} : vérifiez les actions proposées.`);
        return;
      }
    }
    const isEncrypted = form.security !== "standard";
    const engines = (pf && Array.isArray(pf.detected_engines) && pf.detected_engines.length)
      ? pf.detected_engines
      : ["codex", "claude"];
    const base = {
      machine_id: form.id,
      ssh_host: form.id,
      ssh_hostname: form.host,
      ssh_port: form.port || (pf && pf.detected_port) || undefined,
      encrypted_vault: isEncrypted,
      remote_os: (pf && pf.os) || "Linux",
      remote_user: (pf && pf.remote_user) || form.user,
      remote_home: (pf && pf.remote_home) || undefined,
      engines,
    };
    const prev = await apiRequest("/api/machines/add/preview", { method: "POST", body: JSON.stringify(base) });
    const res = await apiRequest("/api/machines/add/apply", {
      method: "POST",
      body: JSON.stringify({ ...base, expected_sha256: prev.registry_sha256 }),
    });
    const mid = (res.registry && res.registry.machine_id) || form.id;
    lastInlinePreflight = null;
    showFeedback("ok", "✓", `Serveur ${mid} raccordé et registre rechargé à chaud.`);
    state.fleetSelectedId = mid;
    await Promise.all([loadMachines(true), loadTailscalePeers(), loadStatus()]);
  } catch (e) {
    if (msg) msg.textContent = e.message;
    showFeedback("err", "✕", `Raccordement : ${e.message}`);
  }
}

function applyInstanceAccent(instPayload) {
  const col = instPayload && instPayload.settings && instPayload.settings.console_accent_color;
  if (col) document.documentElement.setAttribute("data-accent", col);
}

async function loadInstanceSettingsQuiet() {
  try {
    state.instanceSettingsData = await fetchInstanceSettings();
    applyInstanceAccent(state.instanceSettingsData);
    render();
  } catch {}
}

async function loadSettings() {
  const btn = document.getElementById("refreshBtn");
  btn.disabled = true;
  try {
    const [settingsRes, instRes, introRes, updatesRes, maintRes] = await Promise.allSettled([
      apiRequest("/api/settings"),
      fetchInstanceSettings(),
      fetchIntrospection24h(),
      apiRequest("/api/updates/status"),
      apiRequest("/api/maintenance/status"),
    ]);
    if (settingsRes.status === "fulfilled") state.settingsData = settingsRes.value;
    else showFeedback("err", "✕", `Paramètres : ${settingsRes.reason.message}`);
    if (instRes.status === "fulfilled") {
      state.instanceSettingsData = instRes.value;
      applyInstanceAccent(state.instanceSettingsData);
    }
    if (introRes.status === "fulfilled") state.introspectionData = introRes.value;
    if (updatesRes.status === "fulfilled") state.updatesData = updatesRes.value;
    if (maintRes.status === "fulfilled") state.maintenanceData = maintRes.value;
    if (state.activeView === "settings") render();
  } finally {
    btn.disabled = false;
  }
}

async function handleSaveInstanceSettings(payload) {
  try {
    state.instanceSettingsData = await saveInstanceSettings(payload);
    applyInstanceAccent(state.instanceSettingsData);
    showFeedback("ok", "✓", "Réglages enregistrés hors Git (0600) et pris en compte à chaud.");
    render();
  } catch (e) {
    showFeedback("err", "✕", `Paramètres : ${e.message}`);
  }
}

async function handleRunIntrospection() {
  try {
    state.introspectionData = await runIntrospection24h();
    const n = (state.introspectionData && state.introspectionData.suggestions && state.introspectionData.suggestions.length) || 0;
    showFeedback("ok", "✓", `Analyse 24 h terminée (0 jeton) : ${n} ${n > 1 ? "suggestions" : "suggestion"}.`);
    render();
  } catch (e) {
    showFeedback("err", "✕", `Observateur 24 h : ${e.message}`);
  }
}

async function handleActIntrospection(suggestionId, action) {
  try {
    state.introspectionData = await actIntrospection24h(suggestionId, action);
    state.instanceSettingsData = await fetchInstanceSettings();
    applyInstanceAccent(state.instanceSettingsData);
    const msg = action === "apply" ? "Suggestion appliquée et suivie sur 7 jours." : (action === "revert" ? "Réglage annulé (retour à l'état antérieur)." : "Préférence enregistrée.");
    showFeedback("ok", "✓", msg);
    render();
  } catch (e) {
    showFeedback(e.status === 409 ? "warn" : "err", e.status === 409 ? "▲" : "✕", e.message);
  }
}

async function loadArbitrage(silent = true) {
  try {
    state.arbitrageData = await apiRequest("/api/accounts/arbitrage");
    if (state.activeView === "energy") render();
  } catch (e) {
    if (!silent) showFeedback("warn", "▲", `Arbitrage : ${e.message}`);
  }
}

async function handleAccountsSwitch(payload) {
  try {
    const res = await apiRequest("/api/accounts/switch", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const ch = (res && res.registry_switch && res.registry_switch.changed) || 0;
    const modeLabel = payload.mode === "auto" ? "Auto · Zéro gâchis" : (payload.mode === "relay" ? "Relais" : "Manuel");
    showFeedback("ok", "✓", `${payload.engine} : mode ${modeLabel} appliqué (${ch} ${ch > 1 ? "connexions basculées" : "connexion basculée"}, effet immédiat).`);
    await Promise.all([loadStatus(), loadArbitrage(true)]);
    if (state.usageData) loadUsage(false, true);
  } catch (e) {
    showFeedback("err", "✕", `Bascule : ${e.message}`);
  }
}

async function handleModelTierChange(model, tier) {
  try {
    await apiRequest("/api/accounts/tier", {
      method: "POST",
      body: JSON.stringify({ model, tier }),
    });
    showFeedback("ok", "✓", `${model} déplacé sur Palier ${tier}.`);
    await loadArbitrage(true);
  } catch (e) {
    showFeedback("err", "✕", `Palier : ${e.message}`);
  }
}

const DEFAULT_PLAN_PRESETS = {
  codex: [
    { label: "Free", monthly_price: 0, currency: "$", note: "Accès de base" },
    { label: "Go", monthly_price: 8, currency: "$", note: "Entrée de gamme" },
    { label: "Plus", monthly_price: 20, currency: "$", note: "Fenêtres 5h + 7j" },
    { label: "Team", monthly_price: 30, currency: "$", note: "Équipe / siège" },
    { label: "Pro 100", monthly_price: 100, currency: "$", note: "Pro intermédiaire" },
    { label: "Pro 200", monthly_price: 200, currency: "$", note: "Pro intensif" },
    { label: "Pro 500", monthly_price: 500, currency: "$", note: "Capacité maximale" },
  ],
  claude: [
    { label: "Pro", monthly_price: 20, currency: "$", note: "Référence 1x" },
    { label: "Team", monthly_price: 30, currency: "$", note: "Équipe / siège" },
    { label: "Max 5x", monthly_price: 100, currency: "$", note: "5x Pro (5h + 7j)" },
    { label: "Ultra", monthly_price: 200, currency: "$", note: "ex-Max 20x · 10x hebdo" },
  ],
  antigravity: [
    { label: "Gratuit", monthly_price: 0, currency: "$", note: "Quotas de base" },
    { label: "AI Plus", monthly_price: 8, currency: "$", note: "Google AI Plus" },
    { label: "AI Pro", monthly_price: 20, currency: "$", note: "Google AI Pro" },
    { label: "AI Ultra 100", monthly_price: 100, currency: "$", note: "5x AI Pro" },
    { label: "AI Ultra 200", monthly_price: 200, currency: "$", note: "20x AI Pro" },
  ],
  cursor: [
    { label: "Free", monthly_price: 0, currency: "$", note: "Accès limité" },
    { label: "Plus", monthly_price: 8, currency: "$", note: "Modèles natifs" },
    { label: "Pro (legacy)", monthly_price: 20, currency: "$", note: "Ancien forfait Pro" },
    { label: "Premium", monthly_price: 30, currency: "$", note: "Claude + GPT inclus" },
    { label: "Pro+", monthly_price: 60, currency: "$", note: "Pool étendu" },
    { label: "Super", monthly_price: 100, currency: "$", note: "4x usage intensif" },
    { label: "Ultra", monthly_price: 200, currency: "$", note: "20x agents lourds" },
  ],
};

// Page officielle où l'utilisateur gère (ou résilie) son abonnement. Aucune API publique
// ne permet de résilier à sa place : Bridget ouvre la page et note la décision.
const SUBSCRIPTION_BILLING_URLS = {
  codex: "https://chatgpt.com/#settings/Subscription",
  claude: "https://claude.ai/settings/billing",
  antigravity: "https://one.google.com/",
  cursor: "https://www.cursor.com/settings",
};

function epochToDateInput(epochSecs) {
  if (typeof epochSecs !== "number" || epochSecs <= 0) return "";
  const d = new Date(epochSecs * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dateInputToEpoch(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
  if (!m) return null;
  return Math.floor(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0).getTime() / 1000);
}

function handleEditSubscriptionProfile(engine, accountKey, current, options) {
  const cur = current || {};
  const cancelFlow = Boolean(options && options.cancel);
  const billingUrl = SUBSCRIPTION_BILLING_URLS[String(engine || "").toLowerCase()] || "";
  if (cancelFlow && billingUrl) openResetPopupWindow(billingUrl);
  const engKey = String(engine || "").toLowerCase();
  const presets = (state.arbitrageData && state.arbitrageData.plan_presets && state.arbitrageData.plan_presets[engKey])
    || DEFAULT_PLAN_PRESETS[engKey]
    || [];
  const curLbl = String(cur.plan_label || "").trim().toLowerCase();
  const curPrice = typeof cur.monthly_price === "number" ? cur.monthly_price : null;
  const presetsHtml = presets.length
    ? `<div class="field">
        <span>Paliers ${esc({ claude: "Claude", codex: "Codex", antigravity: "Antigravity", cursor: "Cursor", glm: "GLM" }[engKey] || engine)} (sélection en 1 clic)</span>
        <div class="plan-presets" id="profPresetList">
          ${presets.map((p, idx) => {
            const isAct = curLbl && curLbl === String(p.label).toLowerCase() && (curPrice === null || curPrice === p.monthly_price);
            return `<button type="button" class="plan-preset-chip${isAct ? " active" : ""}" data-plan-preset="${idx}" title="${esc(p.note || "")}">
              <strong>${esc(p.label)}</strong><span class="plan-preset-price">${esc(String(p.monthly_price))} ${esc(p.currency || "$")}/mois</span>
            </button>`;
          }).join("")}
        </div>
      </div>`
    : "";
  const vendorName = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", cursor: "Cursor", glm: "GLM" }[engKey] || engine;
  const planFields = `<label class="field"><span>Nom du forfait</span><input id="profPlan" type="text" value="${esc(cur.plan_label || "")}" placeholder="Ultra, Pro 200, AI Pro, Plus…" /></label>
      <div class="field-inline">
        <label class="field"><span>Tarif mensuel</span><input id="profPrice" type="number" min="0" step="1" value="${esc(cur.monthly_price ?? "")}" placeholder="200" /></label>
        <label class="field"><span>Devise</span><select id="profCur"><option value="€" ${cur.currency === "€" ? "selected" : ""}>€</option><option value="$" ${cur.currency !== "€" ? "selected" : ""}>$</option></select></label>
      </div>
      <label class="field"><span>Page officielle d'usage / reset (optionnel)</span><input id="profUrl" type="url" value="${esc(cur.reset_url || "")}" placeholder="https://claude.ai/settings/usage" /></label>`;
  const renewalFields = `<label class="field"><span>Fin de la période payée (renouvellement)</span><input id="profRenewal" type="date" value="${esc(epochToDateInput(cur.renewal_at))}" /></label>
      <label class="u-label-check-start"><input id="profCancelled" type="checkbox" ${cur.subscription_cancelled || cancelFlow ? "checked" : ""} /> <span>Résilié chez le fournisseur : l'abonnement s'arrête à cette date, sans renouvellement</span></label>
      ${billingUrl ? `<div><button type="button" class="btn sm" id="profBillingBtn">Ouvrir la page de l'abonnement ${esc(vendorName)} ↗</button></div>` : ""}`;
  const account = `<div class="row-sub">Compte : <strong>${esc(cur.account_label || accountKey)}</strong> (${esc(vendorName)})</div>`;
  // La résiliation garde le forfait déjà saisi : ses champs restent présents mais masqués.
  const body = cancelFlow
    ? `<p>${billingUrl ? "La page d'abonnement du fournisseur vient de s'ouvrir dans une fenêtre dédiée. Vérifiez que vous êtes sur le bon compte et résiliez-y. " : ""}Indiquez ensuite ici la date de fin de la période payée. Bridget ne résilie rien lui-même : il note la décision et affiche la date de fin.</p>
    <div class="u-flex-col-9-mt8">
      ${account}
      ${renewalFields}
      <div hidden>${planFields}</div>
    </div>`
    : `<p>Choisissez un palier fournisseur ou ajustez le tarif mensuel. L'arbitre « Zéro gâchis » pondère la priorité selon la capacité réelle de chaque forfait.</p>
    <div class="u-flex-col-9-mt8">
      ${account}
      ${presetsHtml}
      ${planFields}
      ${renewalFields}
    </div>`;
  openModal(cancelFlow ? "Résilier l'abonnement" : "Palier, tarif et échéance de l'abonnement", body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: "Enregistrer",
      primary: true,
      onClick: async () => {
        const plan_label = (document.getElementById("profPlan").value || "").trim() || null;
        const rawPrice = (document.getElementById("profPrice").value || "").trim();
        const monthly_price = rawPrice !== "" ? Number(rawPrice) : null;
        const currency = document.getElementById("profCur").value || "$";
        const reset_url = (document.getElementById("profUrl").value || "").trim() || null;
        const renewal_at = dateInputToEpoch(document.getElementById("profRenewal").value);
        const cancelled = Boolean(document.getElementById("profCancelled").checked);
        if (cancelled && !renewal_at) {
          showFeedback("err", "✕", "Indiquez la date de fin de la période payée pour un abonnement résilié.");
          return;
        }
        try {
          await apiRequest("/api/accounts/profile", {
            method: "POST",
            body: JSON.stringify({ engine, account_key: accountKey, plan_label, monthly_price, currency, reset_url, renewal_at, cancelled }),
          });
          closeModal();
          showFeedback("ok", "✓", `Palier enregistré pour ${cur.account_label || accountKey}.`);
          await loadArbitrage(true);
          if (state.usageData) loadUsage(false, true);
        } catch (e) {
          showFeedback("err", "✕", `Palier : ${e.message}`);
        }
      },
    },
  ]);
  const billingBtn = document.getElementById("profBillingBtn");
  if (billingBtn) billingBtn.onclick = () => openResetPopupWindow(billingUrl);
  const presetRoot = document.getElementById("profPresetList");
  if (presetRoot) {
    for (const btn of presetRoot.querySelectorAll("[data-plan-preset]")) {
      btn.onclick = () => {
        const p = presets[Number(btn.getAttribute("data-plan-preset"))];
        if (!p) return;
        const planEl = document.getElementById("profPlan");
        const priceEl = document.getElementById("profPrice");
        const curEl = document.getElementById("profCur");
        if (planEl) planEl.value = p.label;
        if (priceEl) priceEl.value = String(p.monthly_price);
        if (curEl && p.currency) curEl.value = p.currency;
        for (const other of presetRoot.querySelectorAll("[data-plan-preset]")) {
          other.classList.toggle("active", other === btn);
        }
      };
    }
  }
}

let resetPopupRef = null;
function openResetPopupWindow(url) {
  const w = 840, h = 780;
  const left = Math.max(0, Math.round((window.screenX || 0) + (window.outerWidth - w) / 2));
  const top = Math.max(0, Math.round((window.screenY || 0) + (window.outerHeight - h) / 2));
  resetPopupRef = window.open(url, "bridget_reset_popup", `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`);
  if (resetPopupRef && resetPopupRef.focus) resetPopupRef.focus();
}

function handleTriggerBankedReset({ engine, subscriptionId, account }) {
  const url = account.reset_url || (engine === "claude" ? "https://claude.ai/settings/usage" : "https://chatgpt.com/codex/settings/usage");
  const now = Math.floor(Date.now() / 1000);
  const exps = (account.manual_reset_expirations || []).filter((t) => t > now).sort((a, b) => a - b);
  const expText = exps.length
    ? exps.map((t) => new Date(t * 1000).toLocaleDateString("fr-FR", { day: "numeric", month: "short", year: "numeric" })).join(", ")
    : "non précisée";
  const plan = [account.plan_label, account.monthly_price ? `${account.monthly_price} ${account.currency || "$"}/mois` : ""].filter(Boolean).join(" · ");
  openResetPopupWindow(url);
  const body = `<p>La page officielle du fournisseur vient de s'ouvrir dans une fenêtre dédiée. Vérifiez que vous êtes connecté sur le bon compte avant d'activer le reset.</p>
    <dl class="kv">
      <dt>Compte cible</dt><dd><strong>${esc(account.account_label || account.account_key)}</strong></dd>
      <dt>Forfait</dt><dd>${esc(plan || engine)}</dd>
      <dt>Resets en banque</dt><dd>${esc(String(account.manual_resets_available || 0))} (exp. ${esc(expText)})</dd>
      <dt>Quota 7j actuel</dt><dd>${typeof account.remaining_7d_percent === "number" ? `${account.remaining_7d_percent} %` : "-"}</dd>
    </dl>
    <div id="resetConfirmMsg" class="row-sub">Une fois le reset déclenché dans la fenêtre du fournisseur, cliquez sur « Actualiser et vérifier » ci-dessous.</div>`;
  openModal("Activer un reset en banque", body, [
    { label: "Rouvrir la fenêtre", onClick: () => openResetPopupWindow(url) },
    { label: "Fermer", onClick: closeModal },
    {
      label: "J'ai activé le reset · Actualiser",
      primary: true,
      onClick: async () => {
        const msgEl = document.getElementById("resetConfirmMsg");
        if (msgEl) msgEl.textContent = "Actualisation de la sonde à 0 jeton…";
        try { if (resetPopupRef && !resetPopupRef.closed) resetPopupRef.close(); } catch {}
        await loadUsage(true, true, subscriptionId || null);
        await loadArbitrage(true);
        closeModal();
        showFeedback("ok", "✓", `Sonde actualisée pour ${account.account_label || account.account_key}.`);
      },
    },
  ]);
}

function handleOpenPrepareFleetModal(defaultEngine, presetSlot = "", hosted = []) {
  const machines = (state.arbitrageData && state.arbitrageData.machines)
    || (state.data && (state.data.known_machines || state.data.machines))
    || [];
  const eng = defaultEngine || "antigravity";
  const checks = machines.map((m) =>
    `<label class="u-label-inline-chk"><input type="checkbox" name="pfMach" value="${esc(m)}" ${hosted.includes(m) ? "" : "checked"} />${esc(m)}${hosted.includes(m) ? " (déjà connecté)" : ""}</label>`
  ).join("");
  const body = `<p>Prépare un profil isolé dédié sur les serveurs cochés (aucune copie de secrets, le compte principal reste intact), puis lance la connexion groupée OAuth.</p>
    <div class="u-flex-col-10-mt8">
      <label>Fournisseur<br/><select id="pfEngine" class="arb-tier-select u-w100-mt4">
        <option value="antigravity" ${eng === "antigravity" ? "selected" : ""}>Antigravity</option>
        <option value="claude" ${eng === "claude" ? "selected" : ""}>Claude</option>
        <option value="codex" ${eng === "codex" ? "selected" : ""}>Codex</option>
      </select></label>
      <label>Nom court du compte (ex. perso, compte-b)<br/><input id="pfSlot" type="text" placeholder="compte-b" value="${esc(presetSlot)}" class="u-input-full-mt4" /></label>
      <div><div class="u-mb-4">Serveurs cibles</div><div>${checks}</div></div>
      <div id="pfStatus" class="row-sub"></div>
    </div>`;
  openModal("Ajouter un compte isolé sur la flotte", body, [
    { label: "Annuler", onClick: closeModal },
    {
      label: "Préparer et connecter",
      primary: true,
      onClick: async () => {
        const engine = document.getElementById("pfEngine").value;
        const slot = (document.getElementById("pfSlot").value || "").trim();
        const selected = [...document.querySelectorAll('input[name="pfMach"]:checked')].map((el) => el.value);
        const stEl = document.getElementById("pfStatus");
        if (!slot) { if (stEl) stEl.textContent = "Indiquez un nom court (ex. compte-b)."; return; }
        if (!selected.length) { if (stEl) stEl.textContent = "Cochez au moins un serveur."; return; }
        if (stEl) stEl.textContent = "Préparation des profils isolés sur les serveurs…";
        try {
          const res = await apiRequest("/api/accounts/prepare-fleet", {
            method: "POST",
            body: JSON.stringify({ slot, engine, machines: selected }),
          });
          await loadStatus();
          await loadArbitrage(true);
          const createdIds = new Set((res.prepared || []).map((p) => p.connection_id));
          const toLogin = ((state.data && state.data.connections) || []).filter((c) => createdIds.has(c.connection_id));
          closeModal();
          if (res.errors && res.errors.length) {
            showFeedback("warn", "▲", `Préparation partielle : ${res.errors.join(" ; ")}`);
          } else {
            const nCreated = createdIds.size;
            showFeedback("ok", "✓", `${nCreated} ${nCreated > 1 ? "profils isolés prêts" : "profil isolé prêt"}.`);
          }
          if (toLogin.length) handleBatchLogin(toLogin);
        } catch (e) {
          if (stEl) stEl.textContent = `Refusé : ${e.message}`;
        }
      },
    },
  ]);
}

async function loadStatus() {
  const btn = document.getElementById("refreshBtn");
  btn.disabled = true;
  try {
    state.data = await apiRequest("/api/status");
    render();
    loadArbitrage(true);
    maybeApplyDirectedAccountAction();
  } catch (e) {
    showFeedback("err", "✕", `Refusé : ${e.message}`);
  } finally {
    btn.disabled = false;
  }
}

async function loadActivity(silent = false) {
  const btn = document.getElementById("refreshBtn");
  if (!silent) { state.activityLoading = true; if (btn) btn.disabled = true; }
  state.activityError = null;
  try {
    const params = new URLSearchParams({ limit: "100" });
    if (state.activityMulti) params.set("multi", "1");
    if (state.activityState && state.activityState !== "all") params.set("state", state.activityState);
    if (state.activityKind && state.activityKind !== "all") params.set("kind", state.activityKind);
    if (state.activityEngine && state.activityEngine !== "all") params.set("engine", state.activityEngine);
    if (state.activityQuery && state.activityQuery.trim()) params.set("q", state.activityQuery.trim());
    const res = await apiRequest(`/api/activity?${params.toString()}`);
    state.activityData = res;
    if (res && res.watermark) state.activityWatermark = res.watermark.token;
    updateActivityBadge(res && res.summary);
    const items = [...((res && res.items) || [])];
    const tsOf = (x) => Number(x.updated_at || x.created_at || 0);
    items.sort((a, b) => tsOf(b) - tsOf(a));
    const selStillPresent = state.activitySelected && items.some((x) => x.kind === state.activitySelected.kind && x.id === state.activitySelected.id);
    if ((!state.activitySelected || (!selStillPresent && !state.activityPinnedDeepLink)) && items.length > 0) {
      state.activitySelected = { kind: items[0].kind, id: items[0].id };
      state.activityStepId = null;
    }
    if (state.activitySelected && !state.activityReplay.enabled) {
      await loadActivityDetail(state.activitySelected.kind, state.activitySelected.id, true);
    }
  } catch (e) {
    state.activityError = e.message;
    if (!silent) showFeedback("err", "✕", `Activité : ${e.message}`);
  } finally {
    state.activityLoading = false;
    if (!silent && btn) btn.disabled = false;
    if (state.activeView === "activity" && !(silent && state.activityReplay.enabled)) {
      const sig = JSON.stringify([state.activityData && state.activityData.watermark, state.activityData && state.activityData.items && state.activityData.items.length, state.activityDetail, state.activityError]);
      if (!silent || sig !== lastActivityRenderSig) {
        lastActivityRenderSig = sig;
        render();
      }
    }
  }
}

function syncActivityDeepLinkUrl(kind, id) {
  if (!kind || !id || state.embedMode === "drawer") return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set("view", "activity");
    if (kind === "graph") {
      url.searchParams.set("graph", id);
      url.searchParams.delete("task");
    } else if (kind === "task") {
      url.searchParams.set("task", id);
      url.searchParams.delete("graph");
    }
    history.replaceState(null, "", url.pathname + url.search);
  } catch {}
}

async function loadActivityDetail(kind, id, silent = false) {
  if (!kind || !id) return;
  try {
    const res = await apiRequest(`/api/activity/detail?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`);
    const resolvedKind = (res && res.kind) || (kind === "auto" ? "graph" : kind);
    const resolvedId = (res && (res.resolved_id || (res.graph && res.graph.graph_id) || (res.task && res.task.task_id))) || id;
    if (!state.activitySelected) return;
    const sameReq = (state.activitySelected.id === id || state.activitySelected.id === resolvedId)
      && (state.activitySelected.kind === kind || state.activitySelected.kind === resolvedKind || state.activitySelected.kind === "auto");
    if (!sameReq) {
      return;
    }
    state.activitySelected = { kind: resolvedKind, id: resolvedId };
    state.activityDetail = res;
    state.activityError = null;
    syncActivityDeepLinkUrl(resolvedKind, resolvedId);
    if (resolvedKind === "graph" && res && res.graph && !state.activityStepId) {
      const steps = res.graph.steps || [];
      const active = steps.find((s) => s.state === "running" || s.state === "launching")
        || steps.find((s) => s.state === "failed")
        || steps[0];
      if (active) state.activityStepId = active.step_id;
    }
    if (state.activeView === "activity" && !(silent && state.activityReplay.enabled)) render();
  } catch (e) {
    state.activityError = e.message;
    if (!silent) showFeedback("err", "✕", `Détail : ${e.message}`);
    if (state.activeView === "activity") render();
  }
}

function handleCancelActivity(kind, id, title, activeStepsCount) {
  const kindLabel = kind === "graph" ? "le graphe" : "la tâche unitaire";
  const nActiveSteps = Number(activeStepsCount);
  const extra = kind === "graph" && nActiveSteps > 0
    ? `<p class="row-sub">${nActiveSteps} ${nActiveSteps > 1 ? "étapes actives ou en attente seront arrêtées" : "étape active ou en attente sera arrêtée"} proprement. Aucun workspace n'est supprimé.</p>`
    : `<p class="row-sub">La mission passera en annulation contrôlée via le daemon Bridget. Aucun workspace n'est supprimé.</p>`;
  const body = `<p>Confirmer l'annulation de <strong>${esc(kindLabel)}</strong> :</p>
    <div class="activity-confirm-box"><strong>${esc(title || id)}</strong><div class="mono row-sub">${esc(id)}</div></div>${extra}`;
  openModal(`Annuler ${kind === "graph" ? "le graphe" : "la tâche"}`, body, [
    { label: "Conserver", onClick: closeModal },
    {
      label: "Confirmer l'annulation",
      primary: true,
      onClick: async () => {
        closeModal();
        try {
          await apiRequest("/api/activity/cancel", {
            method: "POST",
            body: JSON.stringify({ kind, id }),
          });
          showFeedback("ok", "✓", `Annulation envoyée pour ${kind === "graph" ? "le graphe" : "la tâche"}.`);
          await loadActivity(false);
        } catch (e) {
          showFeedback("err", "✕", `Annulation refusée : ${e.message}`);
        }
      },
    },
  ]);
}

function refreshCurrentView() {
  if (state.activeView === "activity") return loadActivity(false);
  if (state.activeView === "energy") {
    loadArbitrage(true);
    if (state.usageTab === "cost" || state.usageTab === "tokens") loadUsageAnalytics(state.usageAnalyticsWindow, true);
    if (state.usageTab === "efficiency") loadUsageEfficiency(true);
    return loadUsage(true);
  }
  if (state.activeView === "fleet") { loadTailscalePeers(); return loadMachines(true); }
  if (state.activeView === "settings") return loadSettings();
  loadSnoozes();
  loadMachines(true);
  return loadStatus();
}

function buildCmdkItems() {
  const en = state.lang === "en";
  const items = [
    { label: en ? "Fleet & Servers" : "Flotte & Serveurs", sub: en ? "Workspace" : "Espace", run: () => selectView("fleet") },
    { label: en ? "Activity & Graphs" : "Activité & Graphes", sub: en ? "Workspace" : "Espace", run: () => selectView("activity") },
    { label: en ? "Energy & Routing" : "Énergie & Routage", sub: en ? "Workspace" : "Espace", run: () => selectView("energy") },
    { label: en ? "To verify" : "À vérifier", sub: en ? "Workspace" : "Espace", run: () => selectView("actions") },
    { label: en ? "Settings" : "Paramètres", sub: en ? "Workspace" : "Espace", run: () => selectView("settings") },
    { label: en ? "Connect a new SSH server" : "Raccorder un nouveau serveur SSH", sub: "Action", run: () => selectView("fleet", { sub: "cand:__custom__" }) },
    { label: en ? "Inspect disk storage across fleet" : "Voir le stockage disque de la flotte", sub: "Action", run: () => selectView("fleet", { layer: "disk" }) },
    { label: en ? "Refresh quotas (0 LLM token)" : "Actualiser les quotas (0 jeton LLM)", sub: "Action", run: () => { selectView("energy"); loadUsage(true); } },
    { label: en ? "Toggle Light / Dark theme" : "Basculer Clair / Sombre", sub: en ? "Theme" : "Apparence", run: () => setThemePref(resolveTheme(state.themePref) === "dark" ? "light" : "dark") },
    { label: en ? "Switch language (FR / EN)" : "Changer la langue (FR / EN)", sub: en ? "Language" : "Langue", run: () => setLangPref(state.lang === "en" ? "fr" : "en") },
  ];
  for (const m of ((state.machinesData && state.machinesData.machines) || [])) {
    items.push({ label: m.machine_id, sub: `Machine · ${m.os || "SSH"}`, run: () => selectView("fleet", { sub: m.machine_id }) });
  }
  for (const p of ((state.tsPeersData && state.tsPeersData.peers) || []).filter((x) => !x.already_in_federation)) {
    items.push({ label: `${p.hostname} (Tailscale)`, sub: p.ipv4 || "", run: () => selectView("fleet", { sub: `cand:${p.hostname}` }) });
  }
  for (const g of ((state.activityData && state.activityData.items) || []).slice(0, 8)) {
    items.push({ label: g.title || g.id, sub: g.kind === "graph" ? "Graphe" : "Tâche", run: () => { state.activitySelected = { kind: g.kind, id: g.id }; selectView("activity"); loadActivityDetail(g.kind, g.id); } });
  }
  return items;
}

function renderCmdkList(q) {
  const listEl = document.getElementById("cmdkList");
  if (!listEl) return;
  const term = String(q || "").trim().toLowerCase();
  const items = buildCmdkItems().filter((it) => !term || `${it.label} ${it.sub}`.toLowerCase().includes(term)).slice(0, 14);
  listEl.innerHTML = items.map((it, idx) =>
    `<button type="button" class="cmdk-item${idx === 0 ? " active" : ""}" data-cmdk-idx="${idx}"><span>${esc(it.label)}</span><span class="cmdk-item-sub">${esc(it.sub)}</span></button>`
  ).join("") || `<div class="empty-box">Aucun résultat.</div>`;
  listEl.querySelectorAll("[data-cmdk-idx]").forEach((btn) => {
    btn.onclick = () => { const it = items[Number(btn.dataset.cmdkIdx)]; closeCmdk(); if (it) it.run(); };
  });
}

function openCmdk() {
  const bd = document.getElementById("cmdkBackdrop");
  const inp = document.getElementById("cmdkInput");
  if (!bd || !inp) return;
  bd.classList.remove("hidden");
  inp.value = "";
  renderCmdkList("");
  setTimeout(() => inp.focus(), 10);
}

function closeCmdk() {
  const bd = document.getElementById("cmdkBackdrop");
  if (bd) bd.classList.add("hidden");
}

function resetBrowserUiPrefs() {
  try {
    localStorage.removeItem(UI_PREFS_KEY);
    localStorage.removeItem("bridget_active_view");
    localStorage.removeItem("bridget_usage_filter");
    localStorage.removeItem("bridget_rail_expanded");
    localStorage.removeItem("bridget_dag_zoom_mode");
  } catch {}
  state.usageFilter = "all";
  state.fleetSelectedId = null;
  state.fleetLayer = "health";
  state.activityMulti = false;
  state.activityKind = "all";
  state.activityState = "all";
  state.activityEngine = "all";
  state.activitySort = "recent";
  state.activityQuery = "";
  state.activityRailOpen = state.embedMode !== "drawer";
  railExpanded = true;
  resetActivityDagZoom();
  applySidebarState();
  selectView("fleet", { replace: true });
  showFeedback("ok", "✓", "Filtres, tris et vues enregistrés dans ce navigateur réinitialisés.");
}

for (const btn of document.querySelectorAll(".sidebar [data-view]")) {
  btn.onclick = () => selectView(btn.getAttribute("data-view"));
}
initSocleAtelierBridget();
const appShellEl = document.getElementById("appShell");
const railBtn = document.getElementById("railCollapseBtn");
if (appShellEl && window.AppShellKit?.creerControleurNavrail) {
  bridgetNavrailCtrl = window.AppShellKit.creerControleurNavrail({
    racineCoque: appShellEl,
    boutonRepli: railBtn,
    poigneeRedimension: document.getElementById("sidebarResizer"),
    boutonMobile: document.getElementById("mobileMenuBtn"),
    voileMobile: document.getElementById("mobileNavBackdrop"),
    largeurDefautPx: 240,
    stockage: {
      lire: () => ({ railCompact: !railExpanded, largeurPx: Number(localStorage.getItem("bridget_sidebar_w") || 240) || 240 }),
      ecrire: (e) => { try { localStorage.setItem("bridget_rail_expanded", e.railCompact ? "0" : "1"); localStorage.setItem("bridget_sidebar_w", String(e.largeurPx)); } catch {} },
    },
    surChangement: (etat) => { railExpanded = !etat.railCompact; saveBrowserUiPrefs(); applySidebarState(); applyLangChrome(); },
  });
} else if (railBtn) {
  railBtn.onclick = () => { railExpanded = !railExpanded; saveBrowserUiPrefs(); applySidebarState(); applyLangChrome(); };
}
const langBtn = document.getElementById("langToggleBtn");
if (langBtn) langBtn.onclick = () => setLangPref(state.lang === "en" ? "fr" : "en");
const themeBtn = document.getElementById("themeToggleBtn");
if (themeBtn) themeBtn.onclick = () => setThemePref(resolveTheme(state.themePref) === "dark" ? "light" : "dark");
const cmdkOpenBtn = document.getElementById("cmdkOpenBtn");
if (cmdkOpenBtn) cmdkOpenBtn.onclick = openCmdk;
const cmdkBackdrop = document.getElementById("cmdkBackdrop");
if (cmdkBackdrop) cmdkBackdrop.onclick = (e) => { if (e.target === cmdkBackdrop) closeCmdk(); };
const cmdkInput = document.getElementById("cmdkInput");
if (cmdkInput) {
  cmdkInput.oninput = (e) => renderCmdkList(e.target.value);
  cmdkInput.onkeydown = (e) => {
    if (e.key === "Enter") { const first = document.querySelector("#cmdkList .cmdk-item"); if (first) first.click(); }
  };
}
const histBack = document.getElementById("histBackBtn");
if (histBack) histBack.onclick = () => window.history.back();
const histFwd = document.getElementById("histFwdBtn");
if (histFwd) histFwd.onclick = () => window.history.forward();
const topDiskBtn = document.getElementById("topDiskMetric");
if (topDiskBtn) topDiskBtn.onclick = () => selectView("fleet", { layer: "disk" });
const copyLinkBtn = document.getElementById("copyLinkBtn");
if (copyLinkBtn) {
  copyLinkBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showFeedback("ok", "✓", state.lang === "en" ? "Link copied to clipboard." : "Lien exact de cette vue copié.");
    } catch {
      showFeedback("warn", "▲", window.location.href);
    }
  };
}
window.addEventListener("popstate", (ev) => {
  const st = ev.state;
  const params = new URLSearchParams(window.location.search);
  const v = (st && st.view) || params.get("view") || "fleet";
  const sub = (st && st.sub !== undefined) ? st.sub : (params.get("sub") || null);
  const layer = (st && st.layer) || params.get("layer") || "health";
  const filter = (st && st.filter) || state.usageFilter;
  if (st && typeof st.idx === "number") navIdx = st.idx;
  else navIdx = Math.max(0, navIdx - 1);
  selectView(v, { fromPop: true, popIdx: navIdx, sub, layer, filter });
});

const resetPrefsBtn = document.getElementById("resetUiPrefsBtn");
if (resetPrefsBtn) resetPrefsBtn.onclick = resetBrowserUiPrefs;
applySidebarState();
applyLangChrome();
if (mediaDark) mediaDark.addEventListener("change", () => { if (state.themePref === "system") applyTheme("system"); });
document.getElementById("refreshBtn").onclick = refreshCurrentView;
document.getElementById("modalCloseBtn").onclick = closeModal;
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeModal(); closeCmdk(); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openCmdk();
  }
});
document.addEventListener("visibilitychange", () => {
  syncActivityAutoRefresh();
  if (!document.hidden && state.activeView === "activity") loadActivity(true);
});
window.addEventListener("hashchange", () => {
  const parsed = parseDirectedAccountHash(window.location.hash);
  if (parsed) {
    pendingDirectedAccount = parsed;
    maybeApplyDirectedAccountAction();
  }
});

window.addEventListener("message", (event) => {
  if (event.origin !== window.location.origin) return;
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "bridget:theme" && (msg.theme === "light" || msg.theme === "dark" || msg.theme === "system")) {
    applyTheme(msg.theme);
    return;
  }
  if (msg.type === "bridget:select" && typeof msg.id === "string" && msg.id.trim()) {
    const kind = (msg.kind === "graph" || msg.kind === "task" || msg.kind === "auto") ? msg.kind : "auto";
    const id = msg.id.trim();
    stopActivityReplay();
    state.activitySelected = { kind, id };
    state.activityPinnedDeepLink = true;
    state.activityDetail = null;
    state.activityStepId = null;
    state.activityError = null;
    state.activityReplay = { enabled: false, index: 0, playing: false };
    if (state.embedMode === "drawer") state.activityRailOpen = false;
    if (state.activeView !== "activity") selectView("activity", { replace: true });
    else render();
    loadActivityDetail(kind, id, false);
    return;
  }
  if (msg.type === "bridget:list") {
    if (typeof msg.query === "string") state.activityQuery = msg.query;
    state.activityPinnedDeepLink = false;
    state.activityRailOpen = true;
    if (state.activeView !== "activity") selectView("activity", { replace: true });
    else { render(); loadActivity(false); }
  }
});

const initialParamTheme = initialUrlParams.get("theme");
if (initialParamTheme === "light" || initialParamTheme === "dark" || initialParamTheme === "system") applyTheme(initialParamTheme);
else applyTheme(state.themePref);
try {
  initialiserDeclinaisonBridget(document.documentElement);
} catch (err) {
  console.warn("[grammaire-kit]", err);
}
const initialParamLang = initialUrlParams.get("lang");
if (initialParamLang === "fr" || initialParamLang === "en") { state.lang = initialParamLang; applyLangChrome(); }
if (state.embedMode === "drawer") document.documentElement.setAttribute("data-embed", "drawer");

const initialParamGraph = (initialUrlParams.get("graph") || "").trim();
const initialParamTask = (initialUrlParams.get("task") || "").trim();
const initialParamQuery = (initialUrlParams.get("q") || "").trim();
const initialParamSub = (initialUrlParams.get("sub") || initialUrlParams.get("tab") || initialUrlParams.get("section") || "").trim() || null;
const initialParamLayer = (initialUrlParams.get("layer") || "").trim() || "health";
if (initialParamQuery) state.activityQuery = initialParamQuery;

const initialParamView = initialUrlParams.get("view");
let savedView = typeof savedPrefs.activeView === "string" ? savedPrefs.activeView : null;
if (!savedView) { try { savedView = localStorage.getItem("bridget_active_view"); } catch {} }
if (initialParamGraph || initialParamTask) {
  const kind = initialParamGraph ? "graph" : "task";
  const id = initialParamGraph || initialParamTask;
  state.activitySelected = { kind, id };
  state.activityPinnedDeepLink = true;
  if (state.embedMode === "drawer") state.activityRailOpen = false;
  selectView("activity", { replace: true });
  loadActivityDetail(kind, id, false);
} else if (state.embedMode === "drawer") {
  state.activityRailOpen = true;
  selectView("activity", { replace: true });
} else if (initialParamView) {
  selectView(initialParamView, { replace: true, sub: initialParamSub, layer: initialParamLayer });
} else if (savedView) {
  selectView(savedView, { replace: true });
} else {
  selectView("fleet", { replace: true });
}
if (state.embedMode !== "drawer") {
  loadInstanceSettingsQuiet();
  loadStatus();
  loadMachines(false);
  loadTailscalePeers();
  loadFleetLayout();
  loadUsage(false, true);
  loadArbitrage(true);
  loadSnoozes();
  loadSupportIncidents(false);
  apiRequest("/api/activity/watermark").then((wm) => { if (wm && wm.watermark) { state.activityWatermark = wm.watermark.token; updateActivityBadge(wm.watermark); } }).catch(() => {});
}
ensureIncidentKitReady();
