import { apiRequest } from "../api.js";
import {
  DECLINAISONS_BRIDGET,
  lireIdGrammaireActif,
  pastilleEtatHtml,
  verifierConformiteEcran,
} from "../grammaire.js";
import {
  renderClassBadge,
  renderEntityBadge,
  renderIconGrid,
  renderSwatchGrid,
  resolveEntityIdentity,
} from "./project_identity.js";

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function formatTs(ts) {
  if (!ts) return "Jamais";
  try {
    return new Date(ts * 1000).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
  } catch {
    return String(ts);
  }
}

const RAIL_TABS = [
  ["appearance", "Apparence & Projets"],
  ["classes", "Classes & Modèles"],
  ["quotas_cache", "Quotas & Cache"],
  ["guards_git", "Gardes & Git"],
  ["fleet_kairn", "Flotte & Kairn"],
  ["wakes", "Réveils"],
  ["incidents", "Incidents & Support"],
  ["introspection", "Introspection 24 h"],
];

const FLEET_SUBTABS = [
  ["updates", "Mises à jour Bridget"],
  ["automanaged", "Automatismes CLI"],
  ["disk", "Disque & Base"],
  ["kairn", "Pont Kairn"],
  ["routing", "Routage"],
];

const QUOTA_POLICY_OPTS = [
  ["forbid", "Interdire toute bascule (refus franc)"],
  ["propose", "Refuser et proposer les alternatives de même classe"],
  ["switch_and_report", "Basculer dans la même classe + rapport explicite"],
  ["switch_silent", "Basculer silencieusement dans la même classe"],
];

const CLASS_EFFORT_OPTS = [
  ["xhigh", "Très élevé (xhigh)"],
  ["high", "Élevé (high)"],
  ["medium", "Moyen (medium)"],
  ["low", "Léger (low)"],
  ["max", "Maximal (max)"],
];

const AUTO_DEMOTE_AGE_OPTS = [
  [3, "Au-delà de 3 mois"],
  [6, "Au-delà de 6 mois (recommandé)"],
  [9, "Au-delà de 9 mois"],
  [12, "Au-delà de 12 mois"],
  [0, "Désactivé"],
];

function canonicalBaseModelJs(raw) {
  const lower = String(raw || "").trim().toLowerCase();
  for (const suf of ["-xhigh", "-medium", "-ultra", "-high", "-low", "-max"]) {
    if (lower.endsWith(suf) && lower.length > suf.length) {
      return lower.slice(0, -suf.length);
    }
  }
  return lower;
}

function parseListInput(raw) {
  return String(raw || "")
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function renderInheritTag(scope, sources, key) {
  const src = (sources && sources[key]) || "default";
  if (scope && scope.startsWith("project:")) {
    if (src === "project") {
      return `<span class="inherit-badge is-custom">Personnalisé</span><button type="button" class="reset-key-btn" data-reset-key="${esc(key)}" aria-label="Revenir au réglage global pour ${esc(key)}" title="Revenir au réglage global">↺</button>`;
    }
    return `<span class="inherit-badge">Hérité (${src === "instance" ? "Global" : "Usine"})</span>`;
  }
  return `<span class="inherit-badge${src === "instance" ? " is-custom" : ""}">${src === "instance" ? "Instance" : "Défaut neutre"}</span>`;
}

function renderScopeBar(scope, knownProjects, instSettings, existsOnDisk, settingsPath) {
  const projKey = scope.startsWith("project:") ? scope.slice(8) : "";
  const opts = [`<option value="global"${scope === "global" ? " selected" : ""}>Global (toute l'instance)</option>`]
    .concat(knownProjects.map((p) => `<option value="project:${esc(p)}"${scope === `project:${p}` ? " selected" : ""}>Projet : ${esc(p)}</option>`))
    .join("");
  const badgeHtml = projKey ? renderEntityBadge("project", projKey, instSettings) : "";
  const fileNote = existsOnDisk ? `Fichier 0600 : ${settingsPath || "~/.config/bridget/settings.json"}` : "Défauts neutres (fichier 0600 créé au premier enregistrement)";
  return `<div class="scope-bar">
    <div class="scope-bar-left">
      <label class="scope-label" for="settingsScopeSelect">Portée active</label>
      <select id="settingsScopeSelect" class="compact-select">${opts}</select>
      ${badgeHtml}
    </div>
    <div class="scope-bar-right">
      <input id="settingsNewProjInput" class="scope-proj-input" type="text" placeholder="Nouveau projet..." aria-label="Ajouter une portée projet" />
      <button class="btn sm" type="button" id="settingsAddProjScopeBtn">+ Cibler</button>
      <span class="row-sub" title="${esc(fileNote)}">${existsOnDisk ? "● Config 0600 active" : "○ Défauts d'usine"}</span>
    </div>
  </div>`;
}

export function renderSettingsView(ctx) {
  const {
    data,
    instanceSettingsData,
    introspectionData,
    updatesData,
    maintenanceData,
    settingsTab = "appearance",
    settingsFleetSub = "updates",
    settingsScope = "global",
    themePref,
    resolvedTheme,
    lang,
    grammaireId,
    onSetGrammaire,
    onSetSettingsTab,
    onSetSettingsFleetSub,
    onSetSettingsScope,
    onSaveInstanceSettings,
    onRunIntrospection,
    onActIntrospection,
    onSetTheme,
    onSetLang,
    onSaveAutomanaged,
    onSyncFleet,
    onSaveMaintenance,
    onRunMaintenance,
    onRoutingPreview,
    onUpdatesGlobal,
    onUpdatesHostMode,
    onUpdatesCheck,
    onUpdatesInstall,
    kairnTestResult,
    onSaveKairn,
    onTestKairn,
    onUnlinkKairn,
    supportIncidentsCount = 0,
    onMountIncidentsSection,
  } = ctx;

  const root = document.getElementById("accountsRoot");
  const banner = document.getElementById("alertBanner");
  if (banner) banner.classList.add("hidden");
  document.getElementById("viewTitle").textContent = "Paramètres Bridget";

  const activeTab = RAIL_TABS.some(([id]) => id === settingsTab) ? settingsTab : "appearance";
  const activeFleetSub = FLEET_SUBTABS.some(([id]) => id === settingsFleetSub) ? settingsFleetSub : "updates";
  const pref = themePref || "system";
  const curLang = lang === "en" ? "en" : "fr";
  const resLbl = pref === "system" ? (resolvedTheme === "dark" ? "Système · Sombre actif" : "Système · Clair actif") : "";

  const instPayload = instanceSettingsData || {};
  const inst = instPayload.settings || {
    console_accent_color: "indigo",
    family_order: [],
    classes: { S: [], A: [], B: [], C: [] },
    project_identities: {},
    machine_identities: {},
    introspection: { enabled: true, min_occurrences: 3, llm_summarizer_model: null },
  };
  const knownProjectsSet = new Set([
    ...(Array.isArray(instPayload.known_projects) ? instPayload.known_projects : []),
    ...Object.keys((inst && inst.project_identities) || {}),
  ]);
  if (settingsScope.startsWith("project:")) {
    const p = settingsScope.slice(8);
    if (p) knownProjectsSet.add(p);
  }
  const knownProjects = [...knownProjectsSet].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const knownMachines = [...new Set([
    ...(Array.isArray(instPayload.known_machines) ? instPayload.known_machines : []),
    ...Object.keys((inst && inst.machine_identities) || {}),
  ])].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const discoveredModels = Array.isArray(instPayload.discovered_models) ? instPayload.discovered_models : [];
  const unclassifiedCount = discoveredModels.filter((m) => m.unclassified && !m.archived).length;
  const suggestionCount = (introspectionData && Array.isArray(introspectionData.suggestions)) ? introspectionData.suggestions.length : 0;

  const globalResolved = (instPayload.resolved_global && instPayload.resolved_global.effective) || {
    default_producer_class: "A",
    default_verifier_class: "A",
    default_pre_verify_class: null,
    default_resume_on_limit: false,
    producer_quota_policy: "propose",
    verifier_quota_policy: "switch_and_report",
    cache_affinity_ttl_secs: 300,
    cache_affinity_min_quota_pct: 10,
    auto_land_approved_commits: false,
    guards: {
      enabled: true,
      require_clean_worktree: true,
      commit_message_regex: null,
      forbidden_added_line_regex: null,
      exclude_paths: ["*test*", "*tests*"],
      forbidden_paths_glob: [],
      max_file_bytes: 10485760,
      no_external_symlinks: true,
    },
  };
  const projKey = settingsScope.startsWith("project:") ? settingsScope.slice(8) : null;
  const activeResolvedWrap = (projKey && instPayload.resolved_projects && instPayload.resolved_projects[projKey])
    || instPayload.resolved_global
    || { effective: globalResolved, sources: {} };
  const eff = activeResolvedWrap.effective || globalResolved;
  const sources = activeResolvedWrap.sources || {};

  document.getElementById("viewSummary").textContent = data
    ? `Bridget v${data.bridget_version || "?"} (${data.bridget_build_id || "local"}) · hôte ${data.local_machine || "local"}`
    : "Chargement des réglages Bridget...";

  const railHtml = `<nav class="settings-rail" aria-label="Rubriques des paramètres">
    <div class="settings-rail-title">Paramètres</div>
    ${RAIL_TABS.map(([id, lbl]) => {
      const pill = (id === "classes" && unclassifiedCount > 0)
        ? `<span class="settings-rail-pill" title="Modèles découverts à classer">${unclassifiedCount}</span>`
        : ((id === "introspection" && suggestionCount > 0)
          ? `<span class="settings-rail-pill">${suggestionCount}</span>`
          : ((id === "incidents" && supportIncidentsCount > 0)
            ? `<span class="settings-rail-pill" title="Tickets ouverts">${supportIncidentsCount}</span>`
            : ""));
      return `<button type="button" class="settings-rail-btn${activeTab === id ? " active" : ""}" data-settings-tab="${id}"><span>${esc(lbl)}</span>${pill}</button>`;
    }).join("")}
  </nav>`;

  let paneHtml = "";

  if (activeTab === "appearance") {
    const draftProjects = {};
    for (const p of knownProjects) draftProjects[p] = resolveEntityIdentity("project", p, inst);
    const draftMachines = {};
    for (const m of knownMachines) draftMachines[m] = resolveEntityIdentity("machine", m, inst);

    const projRows = knownProjects.length
      ? knownProjects.map((p) => {
          const id = draftProjects[p];
          return `<div class="entity-id-card" data-proj-card="${esc(p)}">
            <div class="entity-id-top">
              <div>${renderEntityBadge("project", p, inst)} <code class="row-sub">${esc(p)}</code></div>
              <input type="text" class="compact-select" data-proj-label="${esc(p)}" value="${esc(id.label)}" placeholder="Libellé humain" aria-label="Libellé pour ${esc(p)}" />
            </div>
            <div class="entity-id-pickers">
              ${renderSwatchGrid(id.color, "data-proj-color", p)}
              ${renderIconGrid(id.icon, "data-proj-icon", p)}
            </div>
          </div>`;
        }).join("")
      : `<div class="row-sub">Aucun projet détecté pour l'instant. Ajoutez un identifiant ci-dessous.</div>`;

    const machRows = knownMachines.map((m) => {
      const id = draftMachines[m];
      return `<div class="entity-id-card" data-mach-card="${esc(m)}">
        <div class="entity-id-top">
          <div>${renderEntityBadge("machine", m, inst)} <code class="row-sub">${esc(m)}</code></div>
          <input type="text" class="compact-select" data-mach-label="${esc(m)}" value="${esc(id.label)}" placeholder="Libellé serveur" aria-label="Libellé pour ${esc(m)}" />
        </div>
        <div class="entity-id-pickers">
          ${renderSwatchGrid(id.color, "data-mach-color", m)}
          ${renderIconGrid(id.icon, "data-mach-icon", m)}
        </div>
      </div>`;
    }).join("");

    const activeGrammaireId = grammaireId || lireIdGrammaireActif();
    const activeDecl = DECLINAISONS_BRIDGET.find((d) => d.id === activeGrammaireId) || DECLINAISONS_BRIDGET[0];
    const grammaireRadios = DECLINAISONS_BRIDGET.map((d) =>
      `<button class="theme-opt" type="button" role="radio" data-grammaire-value="${esc(d.id)}" aria-checked="${activeGrammaireId === d.id}">${esc(d.nom)}</button>`
    ).join("");

    paneHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Apparence &amp; langue de la console</h2><span class="machine-meta" id="themeResolved">${esc(resLbl)}</span></div>
        <div class="badges">
          <div class="theme-group theme-group-lang" role="radiogroup" aria-label="Langue">
            <button class="theme-opt" type="button" role="radio" data-lang-value="fr" aria-checked="${curLang === "fr"}">Français</button>
            <button class="theme-opt" type="button" role="radio" data-lang-value="en" aria-checked="${curLang === "en"}">English</button>
          </div>
          <div class="theme-group theme-group-mode" role="radiogroup" aria-label="Apparence">
            <button class="theme-opt" type="button" role="radio" data-theme-value="system" aria-checked="${pref === "system"}"><span>◐</span><span>Système</span></button>
            <button class="theme-opt" type="button" role="radio" data-theme-value="light" aria-checked="${pref === "light"}"><span>☀</span><span>Clair</span></button>
            <button class="theme-opt" type="button" role="radio" data-theme-value="dark" aria-checked="${pref === "dark"}"><span>☾</span><span>Sombre</span></button>
          </div>
        </div>
      </div>
      <div class="field-stack">
        <div class="field-stack-head">
          <div><div class="row-label">Grammaire &amp; sémiologie d'interface</div><div class="row-sub">${esc(activeDecl.description)}</div></div>
          <div class="badges">
            <span id="gkLiveConformityBadge">${pastilleEtatHtml({ statut: "a_jour", libelleOverride: "Conforme · mode strict" })}</span>
            <div class="theme-group theme-group-gram" role="radiogroup" aria-label="Déclinaison de grammaire">${grammaireRadios}</div>
          </div>
        </div>
        <div class="field-stack-head">
          <div><div class="row-label">Teinte d'accentuation de la console</div><div class="row-sub">18 teintes lisibles en thème clair et sombre, enregistrées hors Git (0600).</div></div>
          ${renderSwatchGrid(inst.console_accent_color || "indigo", "data-console-accent")}
        </div>
      </div>
    </section>
    <section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Identité visuelle des projets &amp; machines</h2><span class="machine-meta">Répercutée sur Activité, Flotte et Énergie</span></div>
        <div class="num-trio">
          <input id="addIdentityProjKey" class="compact-select" type="text" placeholder="ex. parix, revue..." aria-label="Identifiant projet à ajouter" />
          <button class="btn sm" type="button" id="addIdentityProjBtn">+ Projet</button>
        </div>
      </div>
      <div class="table-card">${projRows}</div>
      <details class="tech-log settings-det-mt">
        <summary>Identité des serveurs${knownMachines.length ? ` (${knownMachines.length})` : ""}</summary>
        <div class="table-card settings-nested-table">${machRows || `<div class="row-sub">Aucun serveur déclaré pour l'instant.</div>`}</div>
      </details>
      <div class="settings-foot"><button class="btn primary" type="button" id="saveAppearanceBtn">Enregistrer l'identité visuelle</button></div>
    </section>`;
  } else if (activeTab === "classes") {
    const scopeBar = renderScopeBar(settingsScope, knownProjects, inst, instPayload.exists_on_disk, instPayload.path);
    const classEfforts = Object.assign(
      { S: "xhigh", A: "high", B: "medium", C: "low" },
      inst.class_default_efforts || {},
    );
    const autoDemoteLineage = inst.auto_demote_by_lineage !== false;
    const autoDemoteAge = Number(inst.auto_demote_by_age_months ?? 6);
    const configuredBases = new Set();
    for (const t of ["S", "A", "B", "C"]) {
      for (const raw of (inst.classes && inst.classes[t]) || []) {
        const b = canonicalBaseModelJs(raw);
        if (b) configuredBases.add(b);
      }
    }

    const dmByBase = new Map();
    for (const dm of discoveredModels) {
      const b = canonicalBaseModelJs(dm.model);
      if (b) dmByBase.set(b, dm);
    }

    const activeByTier = { S: [], A: [], B: [], C: [] };
    const placedActive = new Set();
    for (const t of ["S", "A", "B", "C"]) {
      for (const raw of (inst.classes && inst.classes[t]) || []) {
        const b = canonicalBaseModelJs(raw);
        if (!b || placedActive.has(b)) continue;
        const dm = dmByBase.get(b);
        if (dm && dm.archived) continue;
        const effTier = (dm && dm.effective_class) || t;
        if (activeByTier[effTier]) {
          activeByTier[effTier].push(b);
          placedActive.add(b);
        }
      }
    }

    const archivedList = [];
    for (const dm of discoveredModels) {
      const b = canonicalBaseModelJs(dm.model);
      if (!b) continue;
      if (dm.archived) {
        archivedList.push(dm);
      } else if (!placedActive.has(b)) {
        const effTier = dm.effective_class || "A";
        if (activeByTier[effTier]) {
          activeByTier[effTier].push(b);
          placedActive.add(b);
        }
      }
    }
    archivedList.sort((a, b) => {
      const da = a.release_date || "";
      const db = b.release_date || "";
      return db.localeCompare(da) || String(a.model).localeCompare(String(b.model));
    });

    const tierRoleLabel = {
      S: "Critique & architecture",
      A: "Production standard",
      B: "Passe rapide & pré-revue",
      C: "Léger & tâches simples",
    };
    const tierShortWord = {
      S: "Critique",
      A: "Standard",
      B: "Rapide",
      C: "Léger",
    };
    const effortHumanLabel = Object.fromEntries(CLASS_EFFORT_OPTS);
    const dateSrcLabelMap = {
      user: "fixé manuellement",
      known: "référentiel connu",
      observed: "première observation",
      none: "non renseigné",
    };

    const totalActive = activeByTier.S.length + activeByTier.A.length + activeByTier.B.length + activeByTier.C.length;
    const modelGroupsHtml = ["S", "A", "B", "C"].map((tier) => {
      const rows = activeByTier[tier].map((model, idx) => {
        const dm = dmByBase.get(model) || {};
        const isUnc = Boolean(dm.unclassified);
        const engs = (dm.engines && dm.engines.length ? dm.engines : ["configuré"]).join(", ");
        const efforts = Array.isArray(dm.supported_efforts) ? dm.supported_efforts : [];
        const metaParts = [`${engs} · rang #${idx + 1}`];
        if (efforts.length) metaParts.push(`niveaux : ${efforts.join("/")}`);
        const relDate = dm.release_date || "";
        const autoDate = dm.release_date_source === "user" ? "" : relDate;
        const srcText = dateSrcLabelMap[dm.release_date_source || "none"] || "auto";
        const wasDemoted = Boolean(dm.demotion_reason);
        const shortDemote = wasDemoted
          ? (dm.nominal_class && dm.nominal_class !== tier
              ? `Déclassé N-1 (${dm.nominal_class} → ${tier})`
              : "Déclassé N-1")
          : "";
        const demotePill = wasDemoted
          ? `<span class="demote-pill" title="${esc(dm.demotion_reason)}">${esc(shortDemote)}</span>`
          : "";
        return `<div class="class-model-row" data-model-row="${esc(model)}" data-effective-tier="${tier}" data-was-demoted="${wasDemoted ? "1" : "0"}">
          <div><div class="row-label mono">${esc(model)}</div><div class="row-sub">${esc(metaParts.join(" · "))}</div></div>
          <div class="model-badges-cell">${renderClassBadge(tier, isUnc)}${demotePill}</div>
          <div class="model-lifecycle-cell">
            <input type="text" class="compact-select model-date-input mono" data-model-date="${esc(model)}" data-auto-date="${esc(autoDate)}" value="${esc(relDate)}" placeholder="AAAA-MM" title="Mois de sortie AAAA-MM (${esc(srcText)})" aria-label="Mois de sortie pour ${esc(model)}" />
            <label class="pin-toggle" title="Épingler la classe de ce modèle (ignore le déclassement automatique par lignée et ancienneté)"><input type="checkbox" data-model-pin="${esc(model)}"${dm.pinned ? " checked" : ""} /><span>Épinglé</span></label>
          </div>
          <div class="model-actions-cell">
            <select class="compact-select" data-model-tier="${esc(model)}" aria-label="Classe pour ${esc(model)}">
              ${["S", "A", "B", "C"].map((t) => `<option value="${t}"${t === tier ? " selected" : ""}>Classe ${t}</option>`).join("")}
              <option value="archived">Archiver (hors routage)</option>
            </select>
            <div class="order-btns">
              <button type="button" class="btn sm" data-move-model="${esc(model)}" data-move-dir="-1" aria-label="Monter la priorité de ${esc(model)}" title="Monter la priorité dans la classe">↑</button>
              <button type="button" class="btn sm" data-move-model="${esc(model)}" data-move-dir="1" aria-label="Descendre la priorité de ${esc(model)}" title="Descendre dans la classe">↓</button>
            </div>
          </div>
        </div>`;
      }).join("");
      const targetEffLbl = effortHumanLabel[classEfforts[tier]] || classEfforts[tier];
      const head = activeByTier[tier].length
        ? `<div class="class-tier-group-head"><span>Classe ${tier} · ${esc(tierRoleLabel[tier])} (${activeByTier[tier].length})</span><span>Réflexion cible : ${esc(targetEffLbl)}</span></div>`
        : "";
      return `${head}<div data-tier-group="${tier}">${rows}</div>`;
    }).join("");

    const effortCellsHtml = ["S", "A", "B", "C"].map((t) => {
      const cur = classEfforts[t] || "high";
      return `<div class="class-effort-cell">
        <div class="class-effort-head">${renderClassBadge(t, false)}<span class="row-sub">${esc(tierShortWord[t])}</span></div>
        <select id="optEffortClass${t}" class="compact-select" aria-label="Niveau de réflexion par défaut pour la Classe ${t}">
          ${CLASS_EFFORT_OPTS.map(([v, l]) => `<option value="${v}"${cur === v ? " selected" : ""}>${esc(l)}</option>`).join("")}
        </select>
      </div>`;
    }).join("");

    const archivedHtml = archivedList.length
      ? `<details class="tech-log settings-det-mt">
          <summary>Modèles archivés / hors routage automatique (${archivedList.length})</summary>
          <div class="row-sub settings-det-mt">Ces modèles dépassés (génération N-2 ou antérieure, ancienneté supérieure au plafond ou archivage manuel) ne sont plus sélectionnés automatiquement. Choisissez une classe S/A/B/C pour réactiver et épingler un modèle.</div>
          <div class="table-card settings-nested-table" id="archivedCatalogTable">
            ${archivedList.map((dm) => {
              const b = canonicalBaseModelJs(dm.model);
              const engs = (dm.engines && dm.engines.length ? dm.engines : ["configuré"]).join(", ");
              const relDate = dm.release_date || "";
              const autoDate = dm.release_date_source === "user" ? "" : relDate;
              const wasCfg = configuredBases.has(b) ? "1" : "0";
              return `<div class="class-model-row is-archived-row" data-archived-row="${esc(b)}" data-manual-archived="${dm.manually_archived ? "1" : "0"}" data-was-configured="${wasCfg}" data-nominal-tier="${esc(dm.nominal_class || "A")}">
                <div><div class="row-label mono">${esc(b)}</div><div class="row-sub">${esc(engs)}</div></div>
                <div class="model-badges-cell"><span class="demote-pill is-archived">${esc(dm.demotion_reason || "Hors routage")}</span></div>
                <div class="model-lifecycle-cell">
                  <input type="text" class="compact-select model-date-input mono" data-model-date="${esc(b)}" data-auto-date="${esc(autoDate)}" value="${esc(relDate)}" placeholder="AAAA-MM" aria-label="Mois de sortie pour ${esc(b)}" />
                </div>
                <div class="model-actions-cell">
                  <select class="compact-select" data-archived-restore="${esc(b)}" aria-label="Réactiver ${esc(b)}">
                    <option value="archived" selected>Archivé (hors routage)</option>
                    <option value="S">Réactiver en Classe S (épinglé)</option>
                    <option value="A">Réactiver en Classe A (épinglé)</option>
                    <option value="B">Réactiver en Classe B (épinglé)</option>
                    <option value="C">Réactiver en Classe C (épinglé)</option>
                  </select>
                </div>
              </div>`;
            }).join("")}
          </div>
        </details>`
      : "";

    paneHtml = `${scopeBar}
    <section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Classes par défaut (${projKey ? `Projet ${esc(projKey)}` : "Instance globale"})</h2><span class="machine-meta">S = critique · A = standard · B = rapide · C = léger</span></div>
      </div>
      <div class="settings-list">
        <div class="setting-row">
          <div><div class="row-label">Classe producteur par défaut ${renderInheritTag(settingsScope, sources, "default_producer_class")}</div><div class="row-sub">Utilisée quand l'agent appelle <code>bridget_auto_delegate</code> sans préciser <code>tier</code> ni <code>model</code>.</div></div>
          <select id="optDefProdClass" class="compact-select">${["S", "A", "B", "C"].map((t) => `<option value="${t}"${eff.default_producer_class === t ? " selected" : ""}>Classe ${t}</option>`).join("")}</select>
        </div>
        <div class="setting-row">
          <div><div class="row-label">Classe vérificateur par défaut ${renderInheritTag(settingsScope, sources, "default_verifier_class")}</div><div class="row-sub">Utilisée pour la contre-revue orthogonale (un autre fournisseur de même classe ou supérieure).</div></div>
          <select id="optDefVerClass" class="compact-select">${["S", "A", "B", "C"].map((t) => `<option value="${t}"${eff.default_verifier_class === t ? " selected" : ""}>Classe ${t}</option>`).join("")}</select>
        </div>
        <div class="setting-row">
          <div><div class="row-label">Ordre de familles préféré (global, optionnel)</div><div class="row-sub">Vide = neutralité stricte (départage uniquement par marge de forfait réelle). Ex. <code>claude, codex, antigravity</code>.</div></div>
          <input id="optFamilyOrder" type="text" class="settings-input-wide mono" value="${esc((inst.family_order || []).join(", "))}" placeholder="Neutre (aucune préférence en dur)" />
        </div>
      </div>
      <div class="machine-head settings-det-mt">
        <div class="machine-title"><h2>Niveau de réflexion &amp; cycle de vie des modèles (global)</h2><span class="machine-meta">Un modèle de base par ligne · effort piloté par la classe</span></div>
      </div>
      <div class="class-effort-grid">${effortCellsHtml}</div>
      <div class="settings-list">
        <label class="setting-row">
          <div><div class="row-label">Déclassement automatique par génération (lignée)</div><div class="row-sub">La génération N conserve sa classe, N-1 descend au maximum d'un cran (S vers A, A vers B, B vers C) et N-2 ou antérieure est archivée hors routage.</div></div>
          <input type="checkbox" id="optAutoDemoteLineage" ${autoDemoteLineage ? "checked" : ""} />
        </label>
        <div class="setting-row">
          <div><div class="row-label">Archivage automatique par ancienneté (mois de sortie AAAA-MM)</div><div class="row-sub">Écarte du routage automatique tout modèle non épinglé dont le mois de sortie dépasse ce seuil.</div></div>
          <select id="optAutoDemoteAge" class="compact-select">${AUTO_DEMOTE_AGE_OPTS.map(([v, l]) => `<option value="${v}"${autoDemoteAge === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
        </div>
      </div>
      <div class="machine-head settings-det-mt">
        <div class="machine-title"><h2>Catalogue actif S / A / B / C${totalActive ? ` (${totalActive} modèles de base)` : ""}</h2><span class="machine-meta">Variantes de réflexion regroupées · alias internes exclus</span></div>
      </div>
      <div class="table-card" id="classesCatalogTable">${totalActive ? modelGroupsHtml : `<div class="row-sub">Aucun modèle actif découvert dans le registre local.</div>`}</div>
      ${archivedHtml}
      <div class="settings-foot"><button class="btn primary" type="button" id="saveClassesBtn">Enregistrer les classes S / A / B / C</button></div>
    </section>`;
  } else if (activeTab === "quotas_cache") {
    const scopeBar = renderScopeBar(settingsScope, knownProjects, inst, instPayload.exists_on_disk, instPayload.path);
    const preVerVal = eff.default_pre_verify_class || "";
    paneHtml = `${scopeBar}
    <section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Politique d'épuisement des quotas &amp; Cache chaud 5 min</h2><span class="machine-meta">Même classe garantie · zéro changement sauvage en plein vol</span></div>
      </div>
      <div class="settings-list">
        <label class="setting-row">
          <div><div class="row-label">Mise en pause automatique sur limite de forfait ${renderInheritTag(settingsScope, sources, "default_resume_on_limit")}</div><div class="row-sub">Désactivé par défaut : Bridget répond immédiatement à l'agent au lieu de garder la tâche en sommeil silencieux.</div></div>
          <input type="checkbox" id="optResumeOnLimit" ${eff.default_resume_on_limit ? "checked" : ""} />
        </label>
        <div class="setting-row">
          <div><div class="row-label">Politique pré-vol Producteur ${renderInheritTag(settingsScope, sources, "producer_quota_policy")}</div><div class="row-sub">Action avant démarrage si le quota visé est épuisé (strictement à l'intérieur de la même classe S/A/B/C).</div></div>
          <select id="optProdQuotaPol" class="compact-select">${QUOTA_POLICY_OPTS.map(([v, l]) => `<option value="${v}"${eff.producer_quota_policy === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
        </div>
        <div class="setting-row">
          <div><div class="row-label">Politique pré-vol Vérificateur ${renderInheritTag(settingsScope, sources, "verifier_quota_policy")}</div><div class="row-sub">Permet à une revue orthogonale de basculer vers un autre vérificateur sain de même classe sans bloquer le graphe.</div></div>
          <select id="optVerQuotaPol" class="compact-select">${QUOTA_POLICY_OPTS.map(([v, l]) => `<option value="${v}"${eff.verifier_quota_policy === v ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
        </div>
        <div class="setting-row">
          <div><div class="row-label">Pré-vérificateur rapide avant revue lourde ${renderInheritTag(settingsScope, sources, "default_pre_verify_class")}</div><div class="row-sub">Passe rapide (Classe B) qui renvoie immédiatement les défauts évidents au producteur tant que son cache KV est chaud.</div></div>
          <select id="optPreVerifyClass" class="compact-select">
            <option value=""${preVerVal === "" ? " selected" : ""}>Désactivé par défaut</option>
            <option value="B"${preVerVal === "B" ? " selected" : ""}>Classe B (rapide, recommandé)</option>
            <option value="C"${preVerVal === "C" ? " selected" : ""}>Classe C (ultra-léger)</option>
          </select>
        </div>
        <div class="setting-row">
          <div><div class="row-label">Fenêtre d'affinité du cache KV chaud (secondes) ${renderInheritTag(settingsScope, sources, "cache_affinity_ttl_secs")}</div><div class="row-sub">Réutilise le même couple (compte, modèle) par (projet, classe, rôle) pendant cette fenêtre glissante (300 s = 5 min).</div></div>
          <input id="optCacheTtl" class="num-input-sm" type="number" min="0" max="3600" value="${esc(eff.cache_affinity_ttl_secs ?? 300)}" />
        </div>
        <div class="setting-row">
          <div><div class="row-label">Marge minimale de quota pour maintenir l'affinité (%) ${renderInheritTag(settingsScope, sources, "cache_affinity_min_quota_pct")}</div><div class="row-sub">En dessous de ce seuil attesté, l'arbitre Zéro gâchis reprend la main pour éviter l'épuisement brutal.</div></div>
          <input id="optCacheMinPct" class="num-input-sm" type="number" min="1" max="95" value="${esc(eff.cache_affinity_min_quota_pct ?? 10)}" />
        </div>
        ${settingsScope === "global" ? `<div class="setting-row">
          <div><div class="row-label">Missions simultanées par agent</div><div class="row-sub">Au-delà, une nouvelle mission de cet agent est refusée ; dans un graphe, l'étape attend une place libre et l'agent est prévenu. 16 par défaut.</div></div>
          <input id="optMaxMissionsAgent" class="num-input-sm" type="number" min="1" max="64" value="${esc(inst.max_active_missions_per_agent ?? 16)}" />
        </div>
        <div class="setting-row">
          <div><div class="row-label">Missions simultanées sur toute la flotte</div><div class="row-sub">Plafond commun à tous les agents et toutes les machines. 128 par défaut.</div></div>
          <input id="optMaxMissionsFleet" class="num-input-sm" type="number" min="8" max="512" value="${esc(inst.max_active_missions_fleet ?? 128)}" />
        </div>` : ""}
      </div>
      <div class="settings-foot"><button class="btn primary" type="button" id="saveQuotasCacheBtn">Enregistrer quotas &amp; cache</button></div>
    </section>`;
  } else if (activeTab === "guards_git") {
    const scopeBar = renderScopeBar(settingsScope, knownProjects, inst, instPayload.exists_on_disk, instPayload.path);
    const g = eff.guards || {};
    const maxMb = g.max_file_bytes ? Math.max(1, Math.round(Number(g.max_file_bytes) / 1048576)) : 10;
    paneHtml = `${scopeBar}
    <section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Gardes pré-revue à 0 jeton (&lt; 50 ms) &amp; Train Git</h2><span class="machine-meta">Exécutées en Rust natif sur base..HEAD avant tout appel au vérificateur IA</span></div>
      </div>
      <div class="settings-list">
        <label class="setting-row">
          <div><div class="row-label">Activer les gardes mécaniques pré-revue ${renderInheritTag(settingsScope, sources, "guards.enabled")}</div><div class="row-sub">Rebond immédiat vers le producteur chaud à 0 jeton vérificateur en cas d'oubli mécanique.</div></div>
          <input type="checkbox" id="optGuardsEnabled" ${g.enabled !== false ? "checked" : ""} />
        </label>
        <label class="setting-row">
          <div><div class="row-label">Exiger un worktree parfaitement propre (<code>git status</code> vide) ${renderInheritTag(settingsScope, sources, "guards.require_clean_worktree")}</div><div class="row-sub">Intercepte immédiatement les fichiers oubliés non committés par un sous-agent.</div></div>
          <input type="checkbox" id="optGuardCleanWt" ${g.require_clean_worktree !== false ? "checked" : ""} />
        </label>
        <label class="setting-row">
          <div><div class="row-label">Interdire les liens symboliques sortants (mode Git <code>120000</code>) ${renderInheritTag(settingsScope, sources, "guards.no_external_symlinks")}</div><div class="row-sub">Bloque tout symlink pointant hors du dépôt (<code>..</code> ou chemin absolu).</div></div>
          <input type="checkbox" id="optGuardNoSymlink" ${g.no_external_symlinks !== false ? "checked" : ""} />
        </label>
        <div class="setting-row">
          <div><div class="row-label">Taille maximale par fichier touché (Mio) ${renderInheritTag(settingsScope, sources, "guards.max_file_bytes")}</div><div class="row-sub">Empêche l'ajout accidentel de binaires lourds, captures ou bases SQLite dans Git.</div></div>
          <input id="optGuardMaxMb" class="num-input-sm" type="number" min="1" max="500" value="${esc(maxMb)}" />
        </div>
      </div>
      <div class="field-stack">
        <div class="field-stack-head"><span class="row-label">Format requis des messages de commit (regex linéaire) ${renderInheritTag(settingsScope, sources, "guards.commit_message_regex")}</span></div>
        <input id="optGuardCommitRx" type="text" class="settings-textarea" value="${esc(g.commit_message_regex || "")}" placeholder="Vide = aucun format imposé (ex. ^(feat|fix|refactor|docs|test|chore)(\\([^)]+\\))?: .+)" />
      </div>
      <div class="field-stack">
        <div class="field-stack-head"><span class="row-label">Motifs interdits dans les lignes ajoutées (regex linéaire) ${renderInheritTag(settingsScope, sources, "guards.forbidden_added_line_regex")}</span></div>
        <textarea id="optGuardForbiddenRx" class="settings-textarea" placeholder="Vide = aucune restriction lexicale">${esc(g.forbidden_added_line_regex || "")}</textarea>
      </div>
      <div class="field-stack">
        <div class="field-stack-head"><span class="row-label">Chemins exclus du scan de lignes interdites (globs) ${renderInheritTag(settingsScope, sources, "guards.exclude_paths")}</span></div>
        <input id="optGuardExcludePaths" type="text" class="settings-textarea" value="${esc((g.exclude_paths || []).join(", "))}" placeholder="*test*, *tests*" />
      </div>
      <div class="field-stack">
        <div class="field-stack-head"><span class="row-label">Chemins interdits dans les commits (globs) ${renderInheritTag(settingsScope, sources, "guards.forbidden_paths_glob")}</span></div>
        <input id="optGuardForbiddenPaths" type="text" class="settings-textarea" value="${esc((g.forbidden_paths_glob || []).join(", "))}" placeholder="ex. *preuves.html, *.bak, .env*" />
      </div>
      <label class="setting-row">
        <div><div class="row-label">Train d'intégration Git automatique après approbation ${renderInheritTag(settingsScope, sources, "auto_land_approved_commits")}</div><div class="row-sub">Intègre en worktree détaché sous verrou local : avance <code>main</code> en fast-forward uniquement si votre checkout est propre, sinon parque le résultat sur une référence Git dédiée sans toucher vos fichiers.</div></div>
        <input type="checkbox" id="optAutoLand" ${eff.auto_land_approved_commits ? "checked" : ""} />
      </label>
      <div class="settings-foot"><button class="btn primary" type="button" id="saveGuardsGitBtn">Enregistrer gardes &amp; Git</button></div>
    </section>`;
  } else if (activeTab === "introspection") {
    const INTROSPECT_CATEGORY_LABELS = {
      unmotivated_hard_pin: "Épinglages en dur sans motif",
      cache_cooling_verify: "Refroidissement du cache en revue",
      quota_refusal_policy_upgrade: "Refus de forfait évitables",
      recurring_revise_cluster: "Rejets de revue répétitifs",
    };
    const catLabel = (c) => INTROSPECT_CATEGORY_LABELS[c] || "cette catégorie";
    const rep = introspectionData || { metrics_24h: {}, suggestions: [], banned_categories: [], applied_history: [] };
    const m = rep.metrics_24h || {};
    const icfg = inst.introspection || { enabled: true, min_occurrences: 3, llm_summarizer_model: null };
    const sugs = rep.suggestions || [];
    const sugsHtml = sugs.length
      ? sugs.map((s) => `<div class="introspect-card">
          <div class="field-stack-head">
            <strong>${esc(s.title)}</strong>
            <span class="status-pill warn"><span>${esc(s.occurrences)} occurrences / 24 h</span></span>
          </div>
          <div class="row-sub">${esc(s.evidence_summary)}</div>
          ${s.llm_rationale ? `<div class="row-sub">${esc(s.llm_rationale)}</div>` : ""}
          <div class="introspect-diff">${esc(s.config_diff_preview)}</div>
          <div class="introspect-actions">
            <button type="button" class="btn sm subtle" data-intro-act="ban_category" data-intro-id="${esc(s.id)}">Ne plus proposer (${esc(catLabel(s.category))})</button>
            <button type="button" class="btn sm" data-intro-act="ignore" data-intro-id="${esc(s.id)}">Ignorer</button>
            <button type="button" class="btn sm" data-intro-act="apply" data-intro-id="${esc(s.id)}">✓ Appliquer ce réglage</button>
          </div>
        </div>`).join("")
      : `<div class="empty-card">Aucune friction récurrente (&gt;= ${esc(icfg.min_occurrences || 3)} occurrences hors réseau) détectée sur les 24 dernières heures. Zéro bruit.</div>`;

    const banned = rep.banned_categories || [];
    const bannedHtml = banned.length
      ? `<div class="field-stack"><div class="row-sub">Catégories masquées : ${banned.map((c) => `<button type="button" class="btn sm subtle" data-intro-act="unban_category" data-intro-id="${esc(c)}">Réactiver « ${esc(catLabel(c))} »</button>`).join(" ")}</div></div>`
      : "";

    const hist = rep.applied_history || [];
    const histHtml = hist.length
      ? `<details class="tech-log settings-det-mt" open><summary>Suivi J+7 &amp; Historique des réglages appliqués (${hist.length})</summary>
          <div class="table-card settings-nested-table">${hist.map((h) => `<div class="row">
            <div><div class="row-label">${esc(h.title)}</div><div class="row-sub">${esc(h.scope === "global" ? "Instance globale" : h.scope.replace(/^project:/, "Projet "))} · appliqué ${esc(formatTs(h.applied_at))} (J+${esc(h.days_elapsed)})</div></div>
            <div class="row-detail mono">Avant : ${esc(h.baseline_24h?.quota_refusals ?? 0)} refus / ${esc(h.baseline_24h?.slow_verify_turns ?? 0)} refroidis</div>
            <div class="row-detail mono">24 h : ${esc(h.current_24h?.quota_refusals ?? 0)} refus / ${esc(h.current_24h?.slow_verify_turns ?? 0)} refroidis</div>
            <div><span class="status-pill ${h.reverted_at ? "muted" : (h.j7_ready ? "ok" : "warn")}"><span>${h.reverted_at ? "Rétabli" : (h.j7_ready ? "● Bilan J+7 prêt" : `Suivi J+${h.days_elapsed}`)}</span></span></div>
            <div class="row-actions">${h.can_revert ? `<button type="button" class="btn sm" data-intro-act="revert" data-intro-id="${esc(h.suggestion_id)}">Rétablir l'état antérieur</button>` : `<span class="row-sub">${h.reverted_at ? "Rétabli" : "Modifié manuellement"}</span>`}</div>
          </div>`).join("")}</div>
        </details>`
      : "";

    paneHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Observateur quotidien 24 h (0 jeton par défaut)</h2><span class="machine-meta">Lecture locale sans verrouillage · dernière analyse : ${esc(formatTs(rep.generated_at))}</span></div>
        <div class="badges"><button class="btn" type="button" id="runIntrospectBtn">Analyser maintenant (0 jeton)</button></div>
      </div>
      <div class="introspect-kpis">
        <div class="ua-kpi"><div class="ua-kpi-lbl">Tâches 24 h</div><div class="ua-kpi-val">${esc(m.total_tasks ?? 0)}</div><div class="ua-kpi-sub">${esc(m.total_graphs ?? 0)} ${(m.total_graphs ?? 0) > 1 ? "graphes" : "graphe"}</div></div>
        <div class="ua-kpi"><div class="ua-kpi-lbl">Refus quotas</div><div class="ua-kpi-val">${esc(m.quota_refusals ?? 0)}</div><div class="ua-kpi-sub">${esc(m.infra_failures_excluded ?? 0)} ${(m.infra_failures_excluded ?? 0) > 1 ? "pannes infra exclues" : "panne infra exclue"}</div></div>
        <div class="ua-kpi"><div class="ua-kpi-lbl">Cache refroidi (&gt;5m)</div><div class="ua-kpi-val">${esc(m.slow_verify_turns ?? 0)}</div><div class="ua-kpi-sub">cycles producteur/revue</div></div>
        <div class="ua-kpi"><div class="ua-kpi-lbl">Gardes 0 jeton</div><div class="ua-kpi-val">${esc(m.guard_or_gate_catches ?? 0)}</div><div class="ua-kpi-sub">${esc(m.hard_pinned_count ?? 0)} ${(m.hard_pinned_count ?? 0) > 1 ? "épinglages sans motif" : "épinglage sans motif"}</div></div>
      </div>
      ${sugsHtml}
      ${bannedHtml}
      ${histHtml}
      <div class="settings-list settings-det-mt">
        <label class="setting-row"><div><div class="row-label">Activer l'Observateur quotidien</div><div class="row-sub">Analyse déterministe locale à 0 jeton sur les 24 dernières heures.</div></div><input type="checkbox" id="optIntroEnabled" ${icfg.enabled !== false ? "checked" : ""} /></label>
        <div class="setting-row"><div><div class="row-label">Seuil minimal d'occurrences avant suggestion</div><div class="row-sub">Minimum obligatoire : 3 occurrences vérifiées (aucune suggestion sur événement isolé).</div></div><input id="optIntroMinOcc" class="num-input-sm" type="number" min="3" max="50" value="${esc(Math.max(3, Number(icfg.min_occurrences || 3)))}" /></div>
        <div class="setting-row"><div><div class="row-label">Modèle léger optionnel de synthèse (Passe 2 expurgée)</div><div class="row-sub">Vide = 100 % 0 jeton. Si renseigné, ne reçoit que les agrégats chiffrés expurgés de tout chemin/secret.</div></div><input id="optIntroModel" class="compact-select mono" type="text" value="${esc(icfg.llm_summarizer_model || "")}" placeholder="Désactivé (0 jeton)" /></div>
      </div>
      <div class="settings-foot"><button class="btn primary" type="button" id="saveIntrospectCfgBtn">Enregistrer l'Observateur</button></div>
    </section>`;
  } else if (activeTab === "wakes") {
    paneHtml = '<section class="settings-card wake-settings"></section>';
  } else if (activeTab === "incidents") {
    paneHtml = `<section class="settings-card">
      <div class="machine-head">
        <div class="machine-title"><h2>Incidents &amp; Support</h2><span class="machine-meta">Module incident-kit 1.4.0 · Collecte masquée et pont d'appairage Kairn</span></div>
      </div>
      <div id="incidentsKitHost" class="ik-host"></div>
    </section>`;
  } else {
    const subBar = `<div class="subpill-bar" role="tablist" aria-label="Sous-rubriques Flotte &amp; Kairn">
      ${FLEET_SUBTABS.map(([id, lbl]) => `<button type="button" role="tab" aria-selected="${activeFleetSub === id}" class="subpill-btn${activeFleetSub === id ? " active" : ""}" data-fleet-sub="${id}">${esc(lbl)}</button>`).join("")}
    </div>`;

    if (!data) {
      paneHtml = `${subBar}<div class="empty-box">Lecture de la configuration système et du registre...</div>`;
    } else if (activeFleetSub === "updates") {
      if (updatesData && updatesData.hosts && typeof updatesData.hosts === "object") {
        const globalAuto = updatesData.automatic !== false;
        const hostEntries = Object.entries(updatesData.hosts).sort(([a], [b]) => a.localeCompare(b));
        let availVersion = null;
        for (const [, h] of hostEntries) { if (h && h.available) { availVersion = h.available; break; } }
        const stageLabels = {
          up_to_date: "● À jour", active: "● Activée", available: "▲ Disponible", downloading: "◌ Téléchargement",
          ready: "◌ Prête", installing: "◌ Activation", waiting_idle: "◌ En attente de repos", disabled: "○ Manuel",
          rolled_back: "✕ Repli effectué", error: "✕ Erreur", stale: "◌ Rapport ancien", not_reported: "○ Non observée",
        };
        const uRows = hostEntries.map(([mid, h]) => {
          const stage = (h && h.stage) || "not_reported";
          const installed = (h && h.installed) || "-";
          const avail = (h && h.available) || null;
          const modeVal = h && h.update_mode_explicit ? (h.update_mode || "auto") : "default";
          const effectiveLabel = (h && h.update_mode === "manual") ? "Manuel" : "Automatique";
          const pillCls = stage === "up_to_date" || stage === "active" ? "ok" : (["available", "waiting_idle", "downloading", "ready"].includes(stage) ? "warn" : (["error", "rolled_back"].includes(stage) ? "err" : "muted"));
          const verDetail = avail ? `v${installed} -> v${avail}` : `v${installed}`;
          return `<div class="row">
            <div><div class="row-label">${renderEntityBadge("machine", mid, inst)}</div><div class="row-sub">Effectif : ${esc(effectiveLabel)} · ${esc(formatTs(h && h.observed_at))}</div></div>
            <div class="row-detail mono">${esc(verDetail)}</div>
            <div class="row-detail">${esc(h && h.report_freshness === "fresh" ? "Rapport récent" : (h && h.report_freshness === "stale" ? "Rapport ancien" : "Non observé"))}</div>
            <div><span class="status-pill ${pillCls}"><span>${esc(stageLabels[stage] || stage)}</span></span></div>
            <div class="row-actions">
              <select class="compact-select" data-upd-host="${esc(mid)}" aria-label="Mode de mise à jour pour ${esc(mid)}">
                <option value="auto"${modeVal === "auto" ? " selected" : ""}>Automatique</option>
                <option value="manual"${modeVal === "manual" ? " selected" : ""}>Manuel</option>
                <option value="default"${modeVal === "default" ? " selected" : ""}>Défaut (${globalAuto ? "auto" : "manuel"})</option>
              </select>
            </div>
          </div>`;
        }).join("");
        paneHtml = `${subBar}<section class="settings-card">
          <div class="machine-head">
            <div class="machine-title"><h2>Mises à jour Bridget de la flotte</h2><span class="machine-meta">Source : GitHub Releases${updatesData.check_generation ? ` · vérification gén. ${esc(updatesData.check_generation)}` : ""}</span></div>
            <div class="badges">
              ${availVersion ? `<button class="btn primary" type="button" id="updatesInstallBtn" data-ver="${esc(availVersion)}">Installer v${esc(availVersion)}</button>` : ""}
              <button class="btn" type="button" id="updatesCheckBtn">Vérifier maintenant</button>
            </div>
          </div>
          <div class="settings-list">
            <label class="setting-row"><div><div class="row-label">Mode par défaut de la flotte : automatique</div><div class="row-sub">Télécharge, vérifie (SHA-256 + compatibilité) et redémarre les services Bridget avec repli automatique en cas d'échec.</div></div><input type="checkbox" id="optFleetAutoDefault" ${globalAuto ? "checked" : ""} /></label>
          </div>
          <div class="table-card">${uRows}</div>
        </section>`;
      } else {
        paneHtml = `${subBar}<section class="settings-card"><div class="machine-head"><div class="machine-title"><h2>Mises à jour Bridget de la flotte</h2></div><div class="badges"><button class="btn" type="button" id="updatesCheckBtn">Actualiser</button></div></div><div class="row-sub">Statut fédéré indisponible pour l'instant.</div></section>`;
      }
    } else if (activeFleetSub === "automanaged") {
      const auto = data.automanaged || {};
      const cfg = auto.config || { cli_updates: false, model_sync: true, interval_secs: 21600 };
      const st = auto.state || {};
      const freqOpts = [[1800, "Toutes les 30 minutes"], [3600, "Toutes les heures"], [21600, "Toutes les 6 heures (recommandé)"], [43200, "Toutes les 12 heures"], [86400, "Une fois par jour"]];
      if (!freqOpts.some(([v]) => v === cfg.interval_secs)) freqOpts.push([cfg.interval_secs, `${Math.round(cfg.interval_secs / 60)} minutes (actuel)`]);
      paneHtml = `${subBar}<section class="settings-card">
        <div class="machine-head">
          <div class="machine-title"><h2>Automatismes de la flotte</h2><span class="machine-meta">Dernière synchro : ${esc(formatTs(st.last_run_at))}</span></div>
          <div class="badges"><button class="btn" type="button" id="syncFleetBtn">Synchroniser maintenant</button></div>
        </div>
        <div class="settings-list">
          <label class="setting-row"><div><div class="row-label">Mises à jour automatiques des clients CLI</div><div class="row-sub">Met à jour Claude, Codex, Antigravity et Cursor via leurs commandes officielles sans couper les tâches.</div></div><input type="checkbox" id="optCliUpdates" ${cfg.cli_updates ? "checked" : ""} /></label>
          <label class="setting-row"><div><div class="row-label">Synchronisation automatique des modèles</div><div class="row-sub">Découvre les nouveaux modèles publiés (immédiatement utilisables en Classe A).</div></div><input type="checkbox" id="optModelSync" ${cfg.model_sync ? "checked" : ""} /></label>
          <div class="setting-row"><div><div class="row-label">Fréquence de vérification</div><div class="row-sub">Appliquée dans <code>automanaged.json</code> (0600) et propagée aux machines joignables.</div></div><select id="optInterval" class="compact-select">${freqOpts.map(([v, lbl]) => `<option value="${v}"${v === cfg.interval_secs ? " selected" : ""}>${esc(lbl)}</option>`).join("")}</select></div>
        </div>
        <div class="settings-foot"><button class="btn primary" type="button" id="saveAutoBtn">Enregistrer et propager</button></div>
      </section>
      <section class="settings-card"><div class="machine-head"><div class="machine-title"><h2>Machines macOS utilisées à distance</h2></div></div><p class="settings-note">macOS verrouille son trousseau à chaque connexion à distance, ce qui bloque Claude Code et Cursor CLI. L'espace Flotte &amp; Serveurs permet de le déverrouiller et de conserver le mot de passe sur le Mac concerné.</p></section>`;
    } else if (activeFleetSub === "disk") {
      const fmtBytes = (b) => { const n = Number(b || 0); return n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} Go` : (n >= 1048576 ? `${(n / 1048576).toFixed(0)} Mo` : `${Math.round(n / 1024)} Ko`); };
      if (maintenanceData && maintenanceData.config) {
        const mc = maintenanceData.config, ms = maintenanceData.state || {}, fp = maintenanceData.footprint || {};
        const pct = Number(fp.disk_used_pct || 0);
        const pillCls = pct >= 90 ? "err" : (pct >= 80 ? "warn" : "ok");
        paneHtml = `${subBar}<section class="settings-card">
          <div class="machine-head">
            <div class="machine-title"><h2>Auto-maintenance disque &amp; base de données</h2><span class="machine-meta">Dernière purge : ${esc(formatTs(ms.last_run_at))}${ms.last_rows_deleted ? ` (${esc(ms.last_rows_deleted)} lignes)` : ""}</span></div>
            <div class="badges"><span class="status-pill ${pillCls}"><span>${esc(fmtBytes(fp.disk_free_bytes))} libres (${pct} %)</span></span><button class="btn" type="button" id="runDiskMaintBtn">Purger &amp; compacter</button></div>
          </div>
          <div class="row-sub settings-sub-mb">Projets : <strong>${esc(fmtBytes(fp.projects_bytes))}</strong> · Base <code>bridget.db</code> : <strong>${esc(fmtBytes(fp.bridget_db_bytes))}</strong> · Sauvegardes (${esc(fp.db_backups_count || 0)}) : <strong>${esc(fmtBytes(fp.db_backups_bytes))}</strong> · Store worker : <strong>${esc(fmtBytes(fp.worker_store_bytes))}</strong></div>
          <div class="settings-list">
            <label class="setting-row"><div><div class="row-label">Auto-maintenance disque activée (0 jeton IA)</div><div class="row-sub">Purge auto des vues de lecture, worktrees propres, sauvetage <code>refs/bridget-salvage</code>, purge <code>bridget.db</code> + <code>VACUUM</code>.</div></div><input type="checkbox" id="optDiskEnabled" ${mc.enabled ? "checked" : ""} /></label>
            <div class="setting-row"><div><div class="row-label">Vues lecture / worktrees propres / sauvetage sales (heures)</div><div class="row-sub">Délais avant retrait disque et sauvetage Git sans perte.</div></div><div class="num-trio"><input id="optCvHrs" class="num-input-sm" type="number" min="1" max="720" value="${esc(mc.commit_view_retention_hours)}" title="Vues commit_view (h)" /><input id="optWtHrs" class="num-input-sm" type="number" min="1" max="720" value="${esc(mc.clean_worktree_retention_hours)}" title="Worktrees propres (h)" /><input id="optDirtyHrs" class="num-input-sm" type="number" min="1" max="720" value="${esc(mc.dirty_worktree_salvage_hours)}" title="Sauvetage sales (h)" /></div></div>
            <div class="setting-row"><div><div class="row-label">Rétention sauvetages Git (j) / base <code>bridget.db</code> (j) / sauvegardes max</div><div class="row-sub">Expiration des références salvage et rétention SQLite.</div></div><div class="num-trio"><input id="optSalvDays" class="num-input-sm" type="number" min="1" max="365" value="${esc(mc.salvage_ref_retention_days)}" title="Salvage (j)" /><input id="optDbDays" class="num-input-sm" type="number" min="3" max="365" value="${esc(mc.db_retention_days)}" title="bridget.db (j)" /><input id="optKeepBak" class="num-input-sm" type="number" min="1" max="10" value="${esc(mc.keep_db_backups)}" title="Sauvegardes max" /></div></div>
          </div>
          <div class="settings-foot"><button class="btn primary" type="button" id="saveDiskMaintBtn">Enregistrer l'auto-maintenance</button></div>
        </section>`;
      } else {
        paneHtml = `${subBar}<div class="empty-box">Statut d'auto-maintenance disque indisponible.</div>`;
      }
    } else if (activeFleetSub === "kairn") {
      const kb = data.kairn_bridge || { configured: false, presence_state: "disabled", taxonomy_status: "disabled" };
      const isCfg = Boolean(kb.configured);
      const pState = kb.presence_state || "disabled";
      const pillCls = !isCfg ? "muted" : (pState === "circuit_open" ? "warn" : "ok");
      const pillTxt = !isCfg ? "○ Non relié" : (pState === "circuit_open" ? "▲ Pause coupe-circuit" : "● Relié");
      const srcLabels = { saved_config: "Enregistré sur le serveur Bridget (0600)", env: "Variable d'environnement", client_json: "Configuré via client.json", unlinked: "Délié depuis la console", none: "Facultatif · activable sans SSH" };
      const safeUrl = (kb.base_url && /^https?:\/\//i.test(kb.base_url)) ? kb.base_url : "";
      const statusRowsHtml = isCfg
        ? `<div class="settings-list">
            <div class="setting-row"><div><div class="row-label">Serveur Kairn</div><div class="row-sub">Jeton API enregistré sur le serveur (jamais réaffiché).</div></div><div class="row-detail mono">${safeUrl ? `<a class="kairn-link-url" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">${esc(safeUrl)}</a>` : esc(kb.base_url || "")}</div></div>
            <div class="setting-row"><div><div class="row-label">Présence et mini-graphe sortants</div><div class="row-sub">Dernier envoi : ${esc(kb.presence_last_sent_at ? formatTs(kb.presence_last_sent_at) : "Aucun envoi")}</div></div><div class="row-detail mono">${Number(kb.presence_sent_count || 0) > 0 ? `${Number(kb.presence_sent_count)} ${Number(kb.presence_sent_count) > 1 ? "envoyés" : "envoyé"}` : "Prêt"}</div></div>
          </div>`
        : "";
      const testBannerHtml = kairnTestResult && kairnTestResult.message
        ? `<div class="kairn-test-banner ${kairnTestResult.ok ? "ok" : "err"}" role="status">${kairnTestResult.ok ? "✓ " : "✕ "}${esc(kairnTestResult.message)}</div>`
        : "";
      paneHtml = `${subBar}<section class="settings-card" id="kairnLinkCard">
        <div class="machine-head"><div class="machine-title"><h2>Relier à Kairn</h2><span class="machine-meta">${esc(srcLabels[kb.config_source] || "Facultatif")}</span></div><div class="badges"><span class="status-pill ${pillCls}"><span>${esc(pillTxt)}</span></span></div></div>
        <p class="kairn-help">Affiche l'activité et le mini-graphe Bridget en direct sur vos fiches Kairn. Le pont se recharge à chaud sans SSH.</p>
        ${statusRowsHtml}
        <div class="kairn-link-form">
          <div class="kairn-field"><label for="kairnUrlInput">Adresse Kairn</label><input id="kairnUrlInput" class="kairn-input mono" type="url" value="${esc(kb.base_url || "https://roadmap.cartae.app")}" placeholder="https://roadmap.cartae.app" autocomplete="off" /></div>
          <div class="kairn-field"><label for="kairnTokenInput">Jeton API Kairn</label><input id="kairnTokenInput" class="kairn-input mono" type="password" value="" placeholder="${esc(isCfg ? "Laisser vide pour conserver le jeton enregistré" : "rdm_...")}" autocomplete="new-password" /></div>
        </div>
        ${testBannerHtml}
        <div class="settings-foot kairn-foot">
          ${isCfg ? `<button class="btn danger" type="button" id="kairnUnlinkBtn">Délier</button>` : `<span></span>`}
          <div class="kairn-foot-right">
            <button class="btn" type="button" id="kairnTestBtn">Tester la connexion</button>
            <button class="btn primary" type="button" id="kairnSaveBtn">${isCfg ? "Mettre à jour la liaison" : "Relier à Kairn"}</button>
          </div>
        </div>
      </section>`;
    } else {
      const routing = data.routing || {}, rp = routing.routing_policy, writable = Boolean(routing.writable);
      if (rp && typeof rp === "object") {
        const mRows = Object.entries(rp.machine_policies || {}).map(([mid, pol]) => {
          const enabled = pol.enabled !== false, cap = Number(pol.compilation_capacity || 1);
          return `<div class="row">
            <div><div class="row-label">${renderEntityBadge("machine", mid, inst)}</div><div class="row-sub">${enabled ? "Active au routage" : "En pause"}</div></div>
            <div class="row-detail">Capacité compilation : <strong>${cap}</strong></div>
            <div class="row-detail">${writable ? `<select class="compact-select" data-cap-m="${esc(mid)}">${[1, 2, 3, 4, 6, 8].map((n) => `<option value="${n}"${n === cap ? " selected" : ""}>${n} ${n > 1 ? "tâches" : "tâche"}</option>`).join("")}</select>` : ""}</div>
            <div><span class="status-pill ${enabled ? "ok" : "muted"}"><span>${enabled ? "● Active" : "○ Pause"}</span></span></div>
            <div class="row-actions">${writable ? `<button class="btn" type="button" data-toggle-m="${esc(mid)}" data-next="${enabled ? "false" : "true"}">${enabled ? "Mettre en pause" : "Activer"}</button>` : `<span class="row-sub">Lecture seule</span>`}</div>
          </div>`;
        }).join("");
        const cRows = (rp.connections || []).map((c) => {
          const enabled = c.enabled !== false;
          return `<div class="row">
            <div><div class="row-label">${esc(c.display_name || c.connection_id)}</div><div class="row-sub mono">${esc(c.connection_id)}</div></div>
            <div class="row-detail">${esc(c.machine_id)} · ${esc(c.engine)}</div>
            <div class="row-detail mono">${esc(c.agent_type)}</div>
            <div><span class="status-pill ${enabled ? "ok" : "muted"}"><span>${enabled ? "● Activée" : "○ Désactivée"}</span></span></div>
            <div class="row-actions">${writable ? `<button class="btn subtle" type="button" data-toggle-c="${esc(c.connection_id)}" data-next="${enabled ? "false" : "true"}">${enabled ? "Désactiver" : "Activer"}</button>` : `<span class="row-sub">Lecture seule</span>`}</div>
          </div>`;
        }).join("");
        const globalEnabled = rp.enabled !== false;
        paneHtml = `${subBar}<section class="settings-card">
          <div class="machine-head">
            <div class="machine-title"><h2>Politique de routage (${esc(routing.owner_badge || "Registre")})</h2><span class="machine-meta">Révision ${esc(rp.revision || 1)} · <code>${esc(routing.registry_path || "")}</code></span></div>
            <div class="badges"><span class="badge${writable ? " guarded" : ""}">${writable ? "Modifiable avec aperçu" : "Lecture seule"}</span>${writable ? `<button class="btn" type="button" id="toggleGlobalRouting">${globalEnabled ? "Mettre le routage en pause" : "Réactiver le routage"}</button>` : ""}</div>
          </div>
          <div class="table-card">${mRows}</div>
          <details class="tech-log settings-det-mt"><summary>Connexions déclarées${(rp.connections || []).length ? ` (${(rp.connections || []).length})` : ""}</summary><div class="table-card settings-nested-table">${cRows}</div></details>
        </section>`;
      } else {
        paneHtml = `${subBar}<div class="empty-box">Politique de routage absente sur ce registre local.</div>`;
      }
    }
  }

  root.innerHTML = `<div class="settings-layout">${railHtml}<div class="settings-pane">${paneHtml}</div></div>`;

  for (const b of root.querySelectorAll("[data-settings-tab]")) {
    b.onclick = () => onSetSettingsTab && onSetSettingsTab(b.getAttribute("data-settings-tab"));
  }
  for (const b of root.querySelectorAll("[data-fleet-sub]")) {
    b.onclick = () => onSetSettingsFleetSub && onSetSettingsFleetSub(b.getAttribute("data-fleet-sub"));
  }
  for (const b of root.querySelectorAll("[data-theme-value]")) {
    b.onclick = () => onSetTheme && onSetTheme(b.getAttribute("data-theme-value"));
  }
  for (const b of root.querySelectorAll("[data-lang-value]")) {
    b.onclick = () => onSetLang && onSetLang(b.getAttribute("data-lang-value"));
  }
  for (const b of root.querySelectorAll("[data-grammaire-value]")) {
    b.onclick = () => onSetGrammaire && onSetGrammaire(b.getAttribute("data-grammaire-value"));
  }
  const gkBadge = document.getElementById("gkLiveConformityBadge");
  if (gkBadge) {
    const verdict = verifierConformiteEcran(document.getElementById("appShell"), "strict");
    const nbAnom = verdict.anomalies.length;
    gkBadge.innerHTML = verdict.conforme
      ? pastilleEtatHtml({ statut: "a_jour", libelleOverride: "Conforme · mode strict" })
      : pastilleEtatHtml({
          statut: "attention",
          libelleOverride: `${nbAnom} ${nbAnom > 1 ? "points" : "point"} à contrôler`,
        });
    gkBadge.title = verdict.resumeTexte || "";
  }
  const scopeSel = document.getElementById("settingsScopeSelect");
  if (scopeSel && onSetSettingsScope) scopeSel.onchange = () => onSetSettingsScope(scopeSel.value);
  const addScopeBtn = document.getElementById("settingsAddProjScopeBtn");
  if (addScopeBtn && onSetSettingsScope) {
    addScopeBtn.onclick = () => {
      const v = (document.getElementById("settingsNewProjInput")?.value || "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
      if (v) onSetSettingsScope(`project:${v}`);
    };
  }
  for (const b of root.querySelectorAll("[data-reset-key]")) {
    b.onclick = () => {
      const k = b.getAttribute("data-reset-key");
      if (k && onSaveInstanceSettings) {
        onSaveInstanceSettings({ section: activeTab === "classes" ? "quotas_cache" : activeTab, scope: settingsScope, patch: {}, reset_keys: [k] });
      }
    };
  }

  // Onglet Apparence & Projets : sélection interactive des pastilles + sauvegarde
  const bindPickerGroup = (attr) => {
    for (const btn of root.querySelectorAll(`[${attr}]`)) {
      btn.onclick = () => {
        const parent = btn.parentElement;
        if (!parent) return;
        for (const sib of parent.querySelectorAll(`[${attr}]`)) {
          sib.classList.toggle("is-selected", sib === btn);
          sib.setAttribute("aria-checked", String(sib === btn));
        }
        if (attr === "data-console-accent") {
          document.documentElement.setAttribute("data-accent", btn.getAttribute(attr));
        }
      };
    }
  };
  ["data-console-accent", "data-proj-color", "data-proj-icon", "data-mach-color", "data-mach-icon"].forEach(bindPickerGroup);

  const addIdProjBtn = document.getElementById("addIdentityProjBtn");
  if (addIdProjBtn && onSaveInstanceSettings) {
    addIdProjBtn.onclick = () => {
      const k = (document.getElementById("addIdentityProjKey")?.value || "").trim().replace(/[^a-zA-Z0-9._-]/g, "");
      if (!k) return;
      const project_identities = { ...(inst.project_identities || {}), [k]: resolveEntityIdentity("project", k, inst) };
      onSaveInstanceSettings({ section: "appearance", scope: "global", patch: { project_identities } });
    };
  }
  const saveAppBtn = document.getElementById("saveAppearanceBtn");
  if (saveAppBtn && onSaveInstanceSettings) {
    saveAppBtn.onclick = () => {
      const accBtn = root.querySelector("[data-console-accent].is-selected");
      const console_accent_color = accBtn ? accBtn.getAttribute("data-console-accent") : (inst.console_accent_color || "indigo");
      const project_identities = { ...(inst.project_identities || {}) };
      for (const card of root.querySelectorAll("[data-proj-card]")) {
        const key = card.getAttribute("data-proj-card");
        const color = card.querySelector("[data-proj-color].is-selected")?.getAttribute("data-proj-color") || "indigo";
        const icon = card.querySelector("[data-proj-icon].is-selected")?.getAttribute("data-proj-icon") || "folder";
        const label = (card.querySelector("[data-proj-label]")?.value || "").trim() || null;
        project_identities[key] = { color, icon, label };
      }
      const machine_identities = { ...(inst.machine_identities || {}) };
      for (const card of root.querySelectorAll("[data-mach-card]")) {
        const key = card.getAttribute("data-mach-card");
        const color = card.querySelector("[data-mach-color].is-selected")?.getAttribute("data-mach-color") || "indigo";
        const icon = card.querySelector("[data-mach-icon].is-selected")?.getAttribute("data-mach-icon") || "cpu";
        const label = (card.querySelector("[data-mach-label]")?.value || "").trim() || null;
        machine_identities[key] = { color, icon, label };
      }
      onSaveInstanceSettings({ section: "appearance", scope: "global", patch: { console_accent_color, project_identities, machine_identities } });
    };
  }

  // Onglet Classes & Modèles : réordonnancement ↑ / ↓, déplacement entre classes et sauvegarde
  const catalogTable = document.getElementById("classesCatalogTable");
  if (catalogTable) {
    for (const btn of catalogTable.querySelectorAll("[data-move-model]")) {
      btn.onclick = () => {
        const row = btn.closest("[data-model-row]");
        const container = row?.parentElement;
        if (!row || !container) return;
        const dir = Number(btn.getAttribute("data-move-dir"));
        if (dir < 0 && row.previousElementSibling) container.insertBefore(row, row.previousElementSibling);
        else if (dir > 0 && row.nextElementSibling) container.insertBefore(row.nextElementSibling, row);
      };
    }
    for (const sel of catalogTable.querySelectorAll("[data-model-tier]")) {
      sel.onchange = () => {
        const row = sel.closest("[data-model-row]");
        if (!row) return;
        const nextTier = sel.value;
        if (["S", "A", "B", "C"].includes(nextTier)) {
          const targetGroup = catalogTable.querySelector(`[data-tier-group="${nextTier}"]`);
          if (targetGroup && row.parentElement !== targetGroup) {
            targetGroup.appendChild(row);
          }
          if (row.getAttribute("data-was-demoted") === "1" && nextTier !== row.getAttribute("data-effective-tier")) {
            const pinBox = row.querySelector("[data-model-pin]");
            if (pinBox) pinBox.checked = true;
          }
        }
      };
    }
  }
  const saveClassesBtn = document.getElementById("saveClassesBtn");
  if (saveClassesBtn && onSaveInstanceSettings) {
    saveClassesBtn.onclick = () => {
      const classes = { S: [], A: [], B: [], C: [] };
      const archivedSet = new Set();
      const pinnedSet = new Set();
      const model_release_dates = {};

      for (const row of root.querySelectorAll("[data-model-row]")) {
        const model = canonicalBaseModelJs(row.getAttribute("data-model-row"));
        if (!model) continue;
        const tier = row.querySelector("[data-model-tier]")?.value || "A";
        const pinChecked = Boolean(row.querySelector("[data-model-pin]")?.checked);
        const origTier = row.getAttribute("data-effective-tier") || "A";
        const wasDemoted = row.getAttribute("data-was-demoted") === "1";
        if (tier === "archived") {
          archivedSet.add(model);
        } else if (classes[tier]) {
          classes[tier].push(model);
          if (pinChecked || (wasDemoted && tier !== origTier)) {
            pinnedSet.add(model);
          }
        }
      }

      for (const row of root.querySelectorAll("[data-archived-row]")) {
        const model = canonicalBaseModelJs(row.getAttribute("data-archived-row"));
        if (!model) continue;
        const wasManual = row.getAttribute("data-manual-archived") === "1";
        const wasCfg = row.getAttribute("data-was-configured") === "1";
        const nomTier = row.getAttribute("data-nominal-tier") || "A";
        const restoreVal = row.querySelector("[data-archived-restore]")?.value || "archived";
        if (restoreVal === "archived") {
          if (wasManual) {
            archivedSet.add(model);
          } else if (wasCfg && classes[nomTier] && !classes[nomTier].includes(model)) {
            classes[nomTier].push(model);
          }
        } else if (classes[restoreVal]) {
          if (!classes[restoreVal].includes(model)) classes[restoreVal].push(model);
          if (!wasManual) pinnedSet.add(model);
        }
      }

      for (const inp of root.querySelectorAll("[data-model-date]")) {
        const model = canonicalBaseModelJs(inp.getAttribute("data-model-date"));
        const val = (inp.value || "").trim();
        const autoDate = (inp.getAttribute("data-auto-date") || "").trim();
        if (model && val && val !== autoDate) {
          model_release_dates[model] = val;
        }
      }

      const class_default_efforts = {
        S: document.getElementById("optEffortClassS")?.value || "xhigh",
        A: document.getElementById("optEffortClassA")?.value || "high",
        B: document.getElementById("optEffortClassB")?.value || "medium",
        C: document.getElementById("optEffortClassC")?.value || "low",
      };
      const auto_demote_by_lineage = Boolean(document.getElementById("optAutoDemoteLineage")?.checked);
      const auto_demote_by_age_months = Number(document.getElementById("optAutoDemoteAge")?.value ?? 6);
      const family_order = parseListInput(document.getElementById("optFamilyOrder")?.value || "");
      const defProd = document.getElementById("optDefProdClass")?.value || "A";
      const defVer = document.getElementById("optDefVerClass")?.value || "A";
      const patch = {
        classes,
        class_default_efforts,
        model_release_dates,
        archived_models: [...archivedSet],
        pinned_model_classes: [...pinnedSet],
        auto_demote_by_lineage,
        auto_demote_by_age_months,
        family_order,
      };
      if (!projKey || defProd !== globalResolved.default_producer_class || sources.default_producer_class === "project") patch.default_producer_class = defProd;
      if (!projKey || defVer !== globalResolved.default_verifier_class || sources.default_verifier_class === "project") patch.default_verifier_class = defVer;
      onSaveInstanceSettings({ section: "classes", scope: settingsScope, patch });
    };
  }

  // Onglet Quotas & Cache : sauvegarde différentielle sur portée projet
  const saveQuotasBtn = document.getElementById("saveQuotasCacheBtn");
  if (saveQuotasBtn && onSaveInstanceSettings) {
    saveQuotasBtn.onclick = () => {
      const resume = Boolean(document.getElementById("optResumeOnLimit")?.checked);
      const pPol = document.getElementById("optProdQuotaPol")?.value || "propose";
      const vPol = document.getElementById("optVerQuotaPol")?.value || "switch_and_report";
      const preRaw = document.getElementById("optPreVerifyClass")?.value || "";
      const preVal = preRaw || null;
      const ttl = Number(document.getElementById("optCacheTtl")?.value ?? 300);
      const minPct = Number(document.getElementById("optCacheMinPct")?.value ?? 10);
      const patch = {};
      const put = (k, val, gVal) => { if (!projKey || val !== gVal || sources[k] === "project") patch[k] = val; };
      put("default_resume_on_limit", resume, Boolean(globalResolved.default_resume_on_limit));
      put("producer_quota_policy", pPol, globalResolved.producer_quota_policy);
      put("verifier_quota_policy", vPol, globalResolved.verifier_quota_policy);
      put("default_pre_verify_class", preVal, globalResolved.default_pre_verify_class || null);
      put("cache_affinity_ttl_secs", ttl, Number(globalResolved.cache_affinity_ttl_secs ?? 300));
      put("cache_affinity_min_quota_pct", minPct, Number(globalResolved.cache_affinity_min_quota_pct ?? 10));
      if (!projKey) {
        const agentCap = document.getElementById("optMaxMissionsAgent");
        const fleetCap = document.getElementById("optMaxMissionsFleet");
        if (agentCap) patch.max_active_missions_per_agent = Number(agentCap.value || 16);
        if (fleetCap) patch.max_active_missions_fleet = Number(fleetCap.value || 128);
      }
      onSaveInstanceSettings({ section: "quotas_cache", scope: settingsScope, patch });
    };
  }

  // Onglet Gardes & Git : sauvegarde différentielle sur portée projet
  const saveGuardsBtn = document.getElementById("saveGuardsGitBtn");
  if (saveGuardsBtn && onSaveInstanceSettings) {
    saveGuardsBtn.onclick = () => {
      const gg = globalResolved.guards || {};
      const enabled = Boolean(document.getElementById("optGuardsEnabled")?.checked);
      const cleanWt = Boolean(document.getElementById("optGuardCleanWt")?.checked);
      const noSym = Boolean(document.getElementById("optGuardNoSymlink")?.checked);
      const maxBytes = Math.max(1, Number(document.getElementById("optGuardMaxMb")?.value || 10)) * 1048576;
      const commitRx = (document.getElementById("optGuardCommitRx")?.value || "").trim();
      const forbRx = (document.getElementById("optGuardForbiddenRx")?.value || "").trim();
      const excl = parseListInput(document.getElementById("optGuardExcludePaths")?.value || "");
      const forbPaths = parseListInput(document.getElementById("optGuardForbiddenPaths")?.value || "");
      const autoLand = Boolean(document.getElementById("optAutoLand")?.checked);

      const gPatch = {};
      const putG = (gk, val, gVal) => {
        if (!projKey || JSON.stringify(val) !== JSON.stringify(gVal) || sources[`guards.${gk}`] === "project") gPatch[gk] = val;
      };
      putG("enabled", enabled, gg.enabled !== false);
      putG("require_clean_worktree", cleanWt, gg.require_clean_worktree !== false);
      putG("no_external_symlinks", noSym, gg.no_external_symlinks !== false);
      putG("max_file_bytes", maxBytes, Number(gg.max_file_bytes || 10485760));
      putG("commit_message_regex", commitRx, gg.commit_message_regex || "");
      putG("forbidden_added_line_regex", forbRx, gg.forbidden_added_line_regex || "");
      putG("exclude_paths", excl, gg.exclude_paths || []);
      putG("forbidden_paths_glob", forbPaths, gg.forbidden_paths_glob || []);

      const patch = {};
      if (Object.keys(gPatch).length) patch.guards = gPatch;
      if (!projKey || autoLand !== Boolean(globalResolved.auto_land_approved_commits) || sources.auto_land_approved_commits === "project") {
        patch.auto_land_approved_commits = autoLand;
      }
      onSaveInstanceSettings({ section: "guards_git", scope: settingsScope, patch });
    };
  }

  // Onglet Introspection 24 h
  const runIntroBtn = document.getElementById("runIntrospectBtn");
  if (runIntroBtn && onRunIntrospection) runIntroBtn.onclick = () => onRunIntrospection();
  for (const b of root.querySelectorAll("[data-intro-act]")) {
    b.onclick = () => onActIntrospection && onActIntrospection(b.getAttribute("data-intro-id"), b.getAttribute("data-intro-act"));
  }
  const saveIntroCfgBtn = document.getElementById("saveIntrospectCfgBtn");
  if (saveIntroCfgBtn && onSaveInstanceSettings) {
    saveIntroCfgBtn.onclick = () => {
      const enabled = Boolean(document.getElementById("optIntroEnabled")?.checked);
      const min_occurrences = Math.max(3, Number(document.getElementById("optIntroMinOcc")?.value || 3));
      const llm_summarizer_model = (document.getElementById("optIntroModel")?.value || "").trim() || null;
      onSaveInstanceSettings({ section: "introspection_config", scope: "global", patch: { enabled, min_occurrences, llm_summarizer_model } });
    };
  }

  // Onglet Flotte & Kairn (tous les sélecteurs historiques préservés)
  const saveDiskBtn = document.getElementById("saveDiskMaintBtn");
  if (saveDiskBtn && onSaveMaintenance) {
    saveDiskBtn.onclick = () => onSaveMaintenance({
      ...(maintenanceData && maintenanceData.config ? maintenanceData.config : {}),
      enabled: document.getElementById("optDiskEnabled").checked,
      commit_view_retention_hours: Number(document.getElementById("optCvHrs").value) || 2,
      clean_worktree_retention_hours: Number(document.getElementById("optWtHrs").value) || 4,
      dirty_worktree_salvage_hours: Number(document.getElementById("optDirtyHrs").value) || 48,
      salvage_ref_retention_days: Number(document.getElementById("optSalvDays").value) || 30,
      db_retention_days: Number(document.getElementById("optDbDays").value) || 30,
      keep_db_backups: Number(document.getElementById("optKeepBak").value) || 3,
    });
  }
  const runDiskBtn = document.getElementById("runDiskMaintBtn");
  if (runDiskBtn && onRunMaintenance) runDiskBtn.onclick = () => onRunMaintenance();

  const fleetDefaultCb = document.getElementById("optFleetAutoDefault");
  if (fleetDefaultCb && onUpdatesGlobal) fleetDefaultCb.onchange = () => onUpdatesGlobal(fleetDefaultCb.checked);
  const updCheckBtn = document.getElementById("updatesCheckBtn");
  if (updCheckBtn && onUpdatesCheck) updCheckBtn.onclick = () => onUpdatesCheck();
  const updInstBtn = document.getElementById("updatesInstallBtn");
  if (updInstBtn && onUpdatesInstall) updInstBtn.onclick = () => onUpdatesInstall(updInstBtn.getAttribute("data-ver"));
  for (const sel of root.querySelectorAll("[data-upd-host]")) {
    sel.onchange = () => onUpdatesHostMode && onUpdatesHostMode(sel.getAttribute("data-upd-host"), sel.value);
  }

  const saveAutoEl = document.getElementById("saveAutoBtn");
  if (saveAutoEl && onSaveAutomanaged) {
    saveAutoEl.onclick = () => onSaveAutomanaged({
      cli_updates: document.getElementById("optCliUpdates").checked,
      model_sync: document.getElementById("optModelSync").checked,
      interval_secs: Number(document.getElementById("optInterval").value),
      propagate_remotes: true,
    });
  }
  const syncFleetEl = document.getElementById("syncFleetBtn");
  if (syncFleetEl && onSyncFleet) syncFleetEl.onclick = () => onSyncFleet();

  const kairnSaveBtn = document.getElementById("kairnSaveBtn");
  if (kairnSaveBtn && onSaveKairn) {
    kairnSaveBtn.onclick = () => {
      const base_url = (document.getElementById("kairnUrlInput").value || "").trim();
      const rawTok = (document.getElementById("kairnTokenInput").value || "").trim();
      onSaveKairn({ base_url, token: rawTok || null });
    };
  }
  const kairnTestBtn = document.getElementById("kairnTestBtn");
  if (kairnTestBtn && onTestKairn) {
    kairnTestBtn.onclick = () => {
      const base_url = (document.getElementById("kairnUrlInput").value || "").trim();
      const rawTok = (document.getElementById("kairnTokenInput").value || "").trim();
      onTestKairn({ base_url: base_url || null, token: rawTok || null });
    };
  }
  const kairnUnlinkBtn = document.getElementById("kairnUnlinkBtn");
  if (kairnUnlinkBtn && onUnlinkKairn) kairnUnlinkBtn.onclick = () => onUnlinkKairn();

  const globalBtn = document.getElementById("toggleGlobalRouting");
  const rp = data && data.routing && data.routing.routing_policy;
  if (globalBtn && rp && onRoutingPreview) {
    globalBtn.onclick = () => onRoutingPreview({ kind: "set_global_enabled", enabled: !(rp.enabled !== false) });
  }
  for (const b of root.querySelectorAll("[data-toggle-m]")) {
    b.onclick = () => onRoutingPreview && onRoutingPreview({
      kind: "set_machine_enabled",
      machine_id: b.getAttribute("data-toggle-m"),
      enabled: b.getAttribute("data-next") === "true",
    });
  }
  for (const sel of root.querySelectorAll("[data-cap-m]")) {
    sel.onchange = () => onRoutingPreview && onRoutingPreview({
      kind: "set_machine_capacity",
      machine_id: sel.getAttribute("data-cap-m"),
      capacity: Number(sel.value),
    });
  }
  for (const b of root.querySelectorAll("[data-toggle-c]")) {
    b.onclick = () => onRoutingPreview && onRoutingPreview({
      kind: "set_connection_enabled",
      connection_id: b.getAttribute("data-toggle-c"),
      enabled: b.getAttribute("data-next") === "true",
    });
  }
  if (activeTab === "wakes") {
    const host = root.querySelector(".wake-settings");
    // Les réglages du Bureau peuvent être reconstruits deux fois avant le premier affichage.
    requestAnimationFrame(() => { if (host.isConnected) mountWakeSettings(host); });
  }
  if (activeTab === "incidents" && onMountIncidentsSection) {
    const ikHost = document.getElementById("incidentsKitHost");
    if (ikHost) onMountIncidentsSection(ikHost);
  }
}

function mountWakeSettings(host) {
  const title = { watch: "Surveillance", probe: "Sonde", once: "Date unique", reminder: "Rappel" };
  const labels = { pause: "Mettre en pause", resume: "Reprendre", permanent: "Autoriser sans échéance" };
  const q = selector => host.querySelector(selector);
  const number = value => value.toLocaleString("fr-FR");
  const shortTime = at => at > 0 && at < 8640000000000 ? formatTs(at) : "Non prévue";
  let rows = [];
  let selected = new Set();
  let proposal = null;
  let busy = false;

  function status(row) {
    if (row.pending) return "Remise en cours";
    if (!row.policy) return "Ancien rappel";
    if (row.policy.paused) return "En pause";
    if (!row.eligible) return "Fin en cours";
    if (row.policy.resume_at) return "Plafond atteint";
    return row.policy.expires_at ? "Temporaire" : "Permanent";
  }
  function draw() {
    const visible = rows.filter(r => {
      switch (q("select").value) {
        case "absent": return !r.connected;
        case "managed": return r.eligible;
        case "legacy": return !r.policy;
        default: return true;
      }
    });
    const editable = visible.filter(r => r.eligible);
    const all = q("[data-all]");
    all.disabled = busy || !editable.length;
    q("[data-list]").innerHTML = visible.map(row => {
      const p = row.policy;
      const end = p?.expires_at ? "Fin le " + shortTime(p.expires_at) : p ? "Sans échéance" : "Calendrier conservé";
      const at = Math.max(row.next, p?.resume_at || 0);
      const next = row.pending || p?.paused || (p?.expires_at && at >= p.expires_at) ? "" :
        (at <= Date.now() / 1000 ? "Échéance le " : "Prochain passage le ") + shortTime(at);
      const silent = row.silent ? number(row.silent) + (row.silent === 1 ? " contrôle silencieux" : " contrôles silencieux") : "";
      const confirmed = p?.confirmed ? number(p.confirmed) + (p.confirmed === 1 ? " remise confirmée" : " remises confirmées") : "Aucune remise confirmée";
      const cycle = row.cadence?.kind === "interval" ? " · Intervalle de " + number(row.cadence.seconds) + " s" :
        row.cadence?.kind === "at" ? " · À " + esc(row.cadence.time) : "";
      return '<label class="wake-row"><input type="checkbox" ' + (row.eligible && !busy ? "" : "disabled ") +
        (selected.has(row.id) ? "checked " : "") + '><span><strong>' + esc(row.owner || "Auteur non identifié") + '</strong>' +
        (row.connected ? "" : " · Hors ligne") + '<small>' + esc(title[row.source]) + " · " + esc(status(row)) + cycle +
        '</small><small>Création le ' + shortTime(row.created) + '</small></span><span>' + next + '<small>' + end +
        '</small></span><span>' + silent +
        (p ? '<small>' + confirmed + '</small><small>Auteur sur 24 h · ' +
          number(p.owner_prepared_24h) + ' / ' + number(p.owner_limit_24h) + ' préparations</small>' : '<small>Remises non mesurées</small>') +
        '</span></label>';
    }).join("") || '<p>Aucun réveil dans cette sélection.</p>';
    q("[data-list]").querySelectorAll("input").forEach((box, i) => {
      box.onchange = () => {
        if (box.checked) selected.add(visible[i].id);
        else selected.delete(visible[i].id);
        proposal = null;
        controls();
      };
    });
    all.onchange = () => {
      selected = new Set(all.checked ? editable.map(r => r.id) : []);
      proposal = null;
      draw();
    };
    function controls() {
      const chosen = rows.filter(r => selected.has(r.id));
      all.checked = editable.length > 0 && chosen.length === editable.length;
      all.indeterminate = !all.checked && chosen.length > 0;
      q("[data-count]").textContent = chosen.length ? number(chosen.length) + " en sélection" : "Sélectionner les réveils modifiables";
      for (const button of host.querySelectorAll("[data-operation]")) {
        const op = button.dataset.operation;
        button.disabled = busy || !chosen.length || chosen.some(r => op === "permanent" ? !r.can_extend :
          op === "resume" ? !r.policy.paused : r.policy.paused);
        button.onclick = () => { proposal = op; controls(); q("[data-abort]").focus(); };
      }
      q("[data-confirm]").hidden = !proposal;
      q("[data-question]").textContent = proposal ? labels[proposal] + " pour " + chosen.length +
        (chosen.length > 1 ? " réveils ?" : " réveil ?") +
        (proposal === "permanent" ? " Les contrôles continueront jusqu’à leur annulation. Le plafond reste actif." : "") : "";
    }
    controls();
  }
  async function load(operation) {
    if (busy) return;
    busy = true;
    const ids = [...selected];
    selected.clear();
    proposal = null;
    q("fieldset").disabled = true;
    q("[data-refresh]").disabled = true;
    q("[data-confirm]").hidden = true;
    const note = q("[role=status]");
    note.textContent = operation ? "Enregistrement…" : "Lecture des réveils…";
    let confirmed = false;
    try {
      if (operation) {
        const receipt = await apiRequest("/api/settings/wakes", { method: "POST", body: JSON.stringify({ schedule_ids: ids, operation }) });
        if (!receipt?.updated) throw Error();
        confirmed = true;
      }
      const result = await apiRequest("/api/settings/wakes", { cache: "no-store" });
      if (!host.isConnected || !Array.isArray(result?.rows)) throw Error();
      rows = result.rows.sort((a, b) => a.next - b.next);
      q("[data-total]").textContent = rows.length ? number(rows.length) + (rows.length === 1 ? " réveil" : " réveils") : "Aucun réveil";
      note.textContent = confirmed ? "Modification enregistrée." : "";
      busy = false;
      draw();
      q("fieldset").disabled = false;
      q("fieldset").hidden = !rows.length;
    } catch {
      q("[data-total]").textContent = "";
      q("fieldset").hidden = true;
      note.textContent = confirmed ? "Modification enregistrée. Actualisez pour vérifier la liste." :
        operation ? "Modification non confirmée. Actualisez avant toute autre action." :
        "Lecture indisponible. Actualisez pour vérifier les réveils.";
    } finally {
      busy = false;
      q("[data-refresh]").disabled = false;
    }
  }
  host.innerHTML = '<div class="machine-head"><h2>Réveils</h2><strong data-total></strong><button type="button" class="btn" data-refresh>Actualiser</button></div>' +
    '<p>Les nouvelles surveillances expirent après 24 h, avec un délai pour le premier passage. Un rappel simple ne part qu’une fois, sauf autorisation permanente.</p>' +
    '<p>Les contrôles silencieux ne sollicitent aucun modèle. Le plafond de 24 préparations par auteur sur 24 h concerne les nouveaux réveils. Les jetons par réveil ne sont pas mesurés.</p>' +
    '<div role="status"></div><fieldset hidden><legend>Gestion des réveils</legend>' +
    '<div class="wake-tools"><select aria-label="Filtrer les réveils"><option value="all">Tous les réveils</option><option value="absent">Auteur hors ligne</option>' +
    '<option value="managed">Modifiables</option><option value="legacy">Anciens rappels en lecture seule</option></select>' +
    '<label><input type="checkbox" data-all> <span data-count></span></label></div>' +
    '<div class="wake-tools">' + Object.entries(labels).map(([op, label]) => '<button class="btn" type="button" data-operation="' + op + '">' + label + '</button>').join("") +
    '</div><div data-confirm hidden><p data-question></p><button class="btn" type="button" data-abort>Annuler</button> <button class="btn primary" type="button" data-apply>Confirmer</button></div>' +
    '<div data-list></div></fieldset>';
  q("select").onchange = () => { selected.clear(); proposal = null; draw(); };
  q("[data-abort]").onclick = () => { proposal = null; draw(); };
  q("[data-apply]").onclick = () => { if (proposal) load(proposal); };
  q("[data-refresh]").onclick = () => load(null);
  load(null);
}
