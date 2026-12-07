// Referentiel partage d'identite visuelle des projets, machines et classes S/A/B/C (Spec 326).
// Zero attribut CSS en ligne : toutes les teintes passent par des classes CSS dediees.

export const SWATCH_COLORS = [
  { id: "gray", label: "Ardoise" },
  { id: "red", label: "Rouge" },
  { id: "orange", label: "Orange" },
  { id: "amber", label: "Ambre" },
  { id: "yellow", label: "Jaune" },
  { id: "lime", label: "Citron" },
  { id: "green", label: "Vert" },
  { id: "emerald", label: "Émeraude" },
  { id: "teal", label: "Sarcelle" },
  { id: "cyan", label: "Cyan" },
  { id: "sky", label: "Azur" },
  { id: "blue", label: "Bleu" },
  { id: "indigo", label: "Indigo" },
  { id: "violet", label: "Violet" },
  { id: "purple", label: "Pourpre" },
  { id: "fuchsia", label: "Fuchsia" },
  { id: "pink", label: "Rose vif" },
  { id: "rose", label: "Rosé" },
];

export const ENTITY_ICONS = [
  {
    id: "cube",
    label: "3D / Espace",
    svg: '<path d="M12 2 3 7l9 5 9-5-9-5Z"/><path d="m3 7 9 5v10l-9-5V7Z"/><path d="m21 7-9 5v10l9-5V7Z"/>',
  },
  {
    id: "book",
    label: "Revue / Dossier",
    svg: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2Z"/>',
  },
  {
    id: "bridge",
    label: "Pont / Orchestration",
    svg: '<path d="M3 18V9a9 9 0 0 1 18 0v9"/><path d="M2 15h20"/><path d="M8 15v4M16 15v4"/>',
  },
  {
    id: "compass",
    label: "Pilotage / Roadmap",
    svg: '<circle cx="12" cy="12" r="9"/><polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5 15.5 8.5"/>',
  },
  {
    id: "terminal",
    label: "CLI / Scripts",
    svg: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  },
  {
    id: "cpu",
    label: "Serveur calcul",
    svg: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
  },
  {
    id: "laptop",
    label: "Poste / Portable",
    svg: '<rect x="4" y="5" width="16" height="11" rx="2"/><line x1="2" y1="19" x2="22" y2="19"/>',
  },
  {
    id: "shield",
    label: "Sécurité / Gardes",
    svg: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>',
  },
  {
    id: "layers",
    label: "Données / Index",
    svg: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>',
  },
  {
    id: "globe",
    label: "Web / Publication",
    svg: '<circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a14.5 14.5 0 0 1 0 18 14.5 14.5 0 0 1 0-18Z"/>',
  },
  {
    id: "sparkles",
    label: "IA / Recherche",
    svg: '<path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M5 3v4M3 5h4M19 17v4M17 19h4"/>',
  },
  {
    id: "folder",
    label: "Projet",
    svg: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2Z"/>',
  },
];

const COLOR_SET = new Set(SWATCH_COLORS.map((c) => c.id));
const ICON_MAP = new Map(ENTITY_ICONS.map((ic) => [ic.id, ic]));

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

const INTERNAL_HASH_OR_UUID_RE = /^(?:[0-9a-f]{24,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export function normalizeEntityKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  const clean = s.replace(/\/\.git\/?$/, "").replace(/\/+$/, "");
  const parts = clean.split("/");
  const candidate = parts[parts.length - 1] || s;
  if (INTERNAL_HASH_OR_UUID_RE.test(candidate)) return "";
  return candidate;
}

function stableColorForKey(key) {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const palette = [
    "indigo", "emerald", "amber", "sky", "violet", "teal",
    "rose", "blue", "orange", "cyan", "purple", "green",
  ];
  return palette[(h >>> 0) % palette.length];
}

function defaultIconForEntity(kind, keyLower) {
  if (kind === "machine") {
    if (keyLower.includes("mac") || keyLower.includes("ordinateur") || keyLower.includes("laptop")) {
      return "laptop";
    }
    return "cpu";
  }
  if (keyLower.includes("3d") || keyLower.includes("render")) return "cube";
  if (keyLower.includes("doc") || keyLower.includes("audit")) return "book";
  if (keyLower.includes("bridget") || keyLower.includes("bridge")) return "bridge";
  if (keyLower.includes("roadmap") || keyLower.includes("plan")) return "compass";
  if (keyLower.includes("search") || keyLower.includes("index")) return "layers";
  if (keyLower.includes("publish") || keyLower.includes("web") || keyLower.includes("site")) return "globe";
  return "folder";
}

function cleanHumanLabel(key) {
  const stripped = key.replace(/^\d+\./, "");
  if (!stripped) return key;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export function resolveEntityIdentity(kind, rawId, instanceSettings) {
  const key = normalizeEntityKey(rawId);
  if (!key) {
    return { key: "", label: kind === "machine" ? "Serveur" : "Projet", color: "gray", icon: "folder", custom: false };
  }
  const map = kind === "machine"
    ? (instanceSettings && instanceSettings.machine_identities) || {}
    : (instanceSettings && instanceSettings.project_identities) || {};

  const keyLower = key.toLowerCase();
  const strippedLower = keyLower.replace(/^\d+\./, "");
  let hit = map[key] || map[keyLower] || map[strippedLower] || null;
  if (!hit) {
    for (const [k, val] of Object.entries(map)) {
      const kl = k.toLowerCase();
      if (kl === keyLower || kl === strippedLower || kl.replace(/^\d+\./, "") === strippedLower) {
        hit = val;
        break;
      }
    }
  }
  const color = hit && COLOR_SET.has(hit.color) ? hit.color : stableColorForKey(strippedLower || keyLower);
  const icon = hit && ICON_MAP.has(hit.icon) ? hit.icon : defaultIconForEntity(kind, keyLower);
  const label = (hit && hit.label && String(hit.label).trim()) || (kind === "machine" ? key : cleanHumanLabel(key));
  return { key, label, color, icon, custom: Boolean(hit) };
}

export function renderEntityIconSvg(iconId, cls = "entity-ico") {
  const entry = ICON_MAP.get(iconId) || ICON_MAP.get("folder");
  return `<svg class="${esc(cls)}" viewBox="0 0 24 24" aria-hidden="true">${entry.svg}</svg>`;
}

export function renderEntityBadge(kind, rawId, instanceSettings, extraCls = "") {
  const id = resolveEntityIdentity(kind, rawId, instanceSettings);
  if (!id.key) return "";
  const cls = `entity-badge entity-tone-${id.color}${extraCls ? ` ${extraCls}` : ""}`;
  return `<span class="${esc(cls)}" title="${esc(id.key)}">${renderEntityIconSvg(id.icon)}<span>${esc(id.label)}</span></span>`;
}

export function renderClassBadge(tierRaw, unclassified = false) {
  const t = String(tierRaw || "A").trim().toUpperCase();
  const cls = ["S", "A", "B", "C"].includes(t) ? t : "A";
  const main = `<span class="tier-pill tier-pill-${cls.toLowerCase()}">Classe ${cls}</span>`;
  if (!unclassified) return main;
  return `${main} <span class="tier-unclassified" title="Modèle découvert automatiquement : choisissez sa classe définitive">Nouveau · À classer</span>`;
}

export function renderSwatchGrid(selectedColor, attrName, entityKey = "") {
  const cur = COLOR_SET.has(selectedColor) ? selectedColor : "indigo";
  const dataEnt = entityKey ? ` data-entity-key="${esc(entityKey)}"` : "";
  return `<div class="swatch-grid" role="radiogroup" aria-label="Couleur">${SWATCH_COLORS.map((c) => {
    const active = c.id === cur;
    return `<button type="button" role="radio" aria-checked="${active}" class="swatch-btn swatch-bg-${c.id}${active ? " is-selected" : ""}" ${attrName}="${c.id}"${dataEnt} title="${esc(c.label)}" aria-label="${esc(c.label)}"></button>`;
  }).join("")}</div>`;
}

export function renderIconGrid(selectedIcon, attrName, entityKey = "") {
  const cur = ICON_MAP.has(selectedIcon) ? selectedIcon : "folder";
  const dataEnt = entityKey ? ` data-entity-key="${esc(entityKey)}"` : "";
  return `<div class="icon-picker-grid" role="radiogroup" aria-label="Icône">${ENTITY_ICONS.map((ic) => {
    const active = ic.id === cur;
    return `<button type="button" role="radio" aria-checked="${active}" class="icon-pick-btn${active ? " is-selected" : ""}" ${attrName}="${ic.id}"${dataEnt} title="${esc(ic.label)}" aria-label="${esc(ic.label)}">${renderEntityIconSvg(ic.id)}</button>`;
  }).join("")}</div>`;
}
