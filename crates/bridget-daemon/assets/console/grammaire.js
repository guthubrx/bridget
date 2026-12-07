/* Déclinaison Bridget du module partagé @guthubrx/grammaire-kit (v0.1.1).
 * Compatible CSP stricte (style-src 'self', script-src 'self') sans style inline ni mutation CSS inline par script.
 */

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[ch]));
}

export const CLE_STOCKAGE_GRAMMAIRE = "bridget.grammaire";
export const ID_GRAMMAIRE_DEFAUT = "bridget-atelier";

const MOTS_BANNIS_BRIDGET = Object.freeze([
  "confi" + "gured",
  "disco" + "vered",
]);

export const DECLARATION_BRIDGET = Object.freeze({
  identifiant: "bridget",
  nomApplication: "Bridget",
  objetPrincipal: Object.freeze({
    singulier: "mission",
    pluriel: "missions",
  }),
  statutsLocaux: Object.freeze({
    en_attente: Object.freeze({ etatUniversel: "non_demarre", libelle: "En file" }),
    inactif: Object.freeze({ etatUniversel: "non_demarre", libelle: "Désactivé" }),
    actif: Object.freeze({ etatUniversel: "en_cours", libelle: "En cours" }),
    demarrage: Object.freeze({ etatUniversel: "en_cours", libelle: "Démarrage" }),
    pris_en_charge: Object.freeze({ etatUniversel: "en_cours", libelle: "Pris en charge" }),
    suspendu: Object.freeze({ etatUniversel: "en_pause", libelle: "En pause" }),
    reporte: Object.freeze({ etatUniversel: "en_pause", libelle: "En veille" }),
    hors_ligne: Object.freeze({ etatUniversel: "bloque", libelle: "Hors ligne" }),
    echec: Object.freeze({ etatUniversel: "bloque", libelle: "En échec" }),
    quota_epuise: Object.freeze({ etatUniversel: "bloque", libelle: "Forfait épuisé" }),
    a_connecter: Object.freeze({ etatUniversel: "bloque", libelle: "Connexion requise" }),
    incident_bloquant: Object.freeze({ etatUniversel: "bloque", libelle: "Incident bloquant" }),
    revue: Object.freeze({ etatUniversel: "a_verifier", libelle: "En vérification" }),
    attention: Object.freeze({ etatUniversel: "a_verifier", libelle: "À contrôler" }),
    mise_a_jour: Object.freeze({ etatUniversel: "a_verifier", libelle: "Mise à jour prête" }),
    en_ligne: Object.freeze({ etatUniversel: "termine", libelle: "En ligne" }),
    connecte: Object.freeze({ etatUniversel: "termine", libelle: "Connecté" }),
    termine_ok: Object.freeze({ etatUniversel: "termine", libelle: "Terminé" }),
    a_jour: Object.freeze({ etatUniversel: "termine", libelle: "Conforme" }),
    annule: Object.freeze({ etatUniversel: "archive", libelle: "Annulé" }),
    ecarte: Object.freeze({ etatUniversel: "archive", libelle: "Archivé" }),
  }),
  motsBannisSup: MOTS_BANNIS_BRIDGET,
});

export const DECLINAISONS_BRIDGET = Object.freeze([
  Object.freeze({
    id: "bridget-atelier",
    nom: "Atelier d'exploitation",
    base: "atelier",
    description: "Pilotage dense de la flotte, des graphes et des forfaits, angles nets et motif compact.",
    libertes: Object.freeze({
      densite: "normale",
      dispositionDetail: "panneau",
      angles: "net",
      affichageMotif: "inline",
    }),
  }),
  Object.freeze({
    id: "bridget-lecture",
    nom: "Lecture aérée",
    base: "lecture",
    description: "Affichage aéré pour l'audit des missions, des coûts et des réglages, angles doux en conservant les 6 invariants.",
    libertes: Object.freeze({
      densite: "aeree",
      dispositionDetail: "panneau",
      angles: "doux",
      affichageMotif: "inline",
    }),
  }),
]);

const DEFAUTS_FAITS_PAR_STATUT = Object.freeze({
  suspendu: { motif: "Exécution mise en pause volontairement." },
  reporte: { motif: "Signalement mis en veille temporaire." },
  hors_ligne: {
    motif: "Serveur injoignable depuis le maître.",
    actionDeblocage: "Vérifier l'accès SSH et le service worker sur l'hôte.",
  },
  echec: {
    motif: "La mission ou l'étape s'est arrêtée sur une erreur.",
    actionDeblocage: "Consulter le détail de l'erreur avant de relancer.",
  },
  quota_epuise: {
    motif: "Plafond de forfait atteint sur ce compte.",
    actionDeblocage: "Basculer sur un autre compte de même classe ou attendre la réinitialisation.",
  },
  a_connecter: {
    motif: "Session fournisseur absente ou expirée.",
    actionDeblocage: "Lancer la connexion du compte depuis la carte serveur.",
  },
  incident_bloquant: {
    motif: "Incident actif signalé sur la flotte.",
    actionDeblocage: "Prendre en charge ou corriger la cause signalée.",
  },
  en_pause: { motif: "Travail temporairement suspendu." },
  bloque: {
    motif: "Obstacle actif détecté.",
    actionDeblocage: "Corriger le prérequis manquant puis reprendre.",
  },
});

const grammaireEtat = {
  registre: null,
  declaration: DECLARATION_BRIDGET,
  validationDeclaration: null,
  controleDeclaration: null,
  idActif: ID_GRAMMAIRE_DEFAUT,
};

export function lireIdGrammaireActif() {
  try {
    const brut = window.localStorage.getItem(CLE_STOCKAGE_GRAMMAIRE);
    if (brut && DECLINAISONS_BRIDGET.some((d) => d.id === brut)) {
      return brut;
    }
  } catch {
    // Stockage local indisponible
  }
  return grammaireEtat.idActif || ID_GRAMMAIRE_DEFAUT;
}

function enregistrerIdGrammaire(id) {
  try {
    window.localStorage.setItem(CLE_STOCKAGE_GRAMMAIRE, id);
  } catch {
    // Stockage local indisponible
  }
}

export function initialiserDeclinaisonBridget(cibleEl) {
  const gk = window.GrammaireKit;
  if (!gk) return grammaireEtat;

  if (!grammaireEtat.registre) {
    const registre = gk.creerRegistreGrammaires();
    for (const decl of DECLINAISONS_BRIDGET) {
      registre.decliner({
        id: decl.id,
        nom: decl.nom,
        base: decl.base,
        description: decl.description,
        libertes: { ...decl.libertes },
      });
    }
    const validation = gk.validerDeclarationMetier(DECLARATION_BRIDGET);
    const controle = gk.controlerDeclaration(DECLARATION_BRIDGET);
    if (!validation.valide || !controle.conforme) {
      throw new Error(`Déclaration métier Bridget invalide : ${validation.erreurs.join(" ; ")}`);
    }
    grammaireEtat.registre = registre;
    grammaireEtat.validationDeclaration = validation;
    grammaireEtat.controleDeclaration = controle;
  }

  return appliquerDeclinaisonBridget(lireIdGrammaireActif(), cibleEl);
}

export function appliquerDeclinaisonBridget(idGrammaire, cibleEl) {
  const gk = window.GrammaireKit;
  const el = cibleEl || document.documentElement;
  if (!gk || !el) return grammaireEtat;
  if (!grammaireEtat.registre) {
    return initialiserDeclinaisonBridget(el);
  }
  const idValide = DECLINAISONS_BRIDGET.some((d) => d.id === idGrammaire)
    ? idGrammaire
    : ID_GRAMMAIRE_DEFAUT;
  gk.appliquerGrammaire(el, idValide, grammaireEtat.registre);
  grammaireEtat.idActif = idValide;
  enregistrerIdGrammaire(idValide);
  return grammaireEtat;
}

function completerFaitsRequis(etatCle, faits) {
  const base = DEFAUTS_FAITS_PAR_STATUT[etatCle] || {};
  const motif = (faits && typeof faits.motif === "string" && faits.motif.trim()) || base.motif;
  const actionDeblocage =
    (faits && typeof faits.actionDeblocage === "string" && faits.actionDeblocage.trim()) ||
    base.actionDeblocage;
  const out = {};
  if (motif) out.motif = motif;
  if (actionDeblocage) out.actionDeblocage = actionDeblocage;
  return out;
}

export function pastilleEtatHtml({
  statut,
  situation,
  faits,
  libelleOverride,
  afficherMotif = false,
}) {
  const gk = window.GrammaireKit;
  const cle = statut || "en_attente";
  const faitsComplets = completerFaitsRequis(situation && situation !== "normale" ? situation : cle, {
    ...completerFaitsRequis(cle, faits),
    ...(faits || {}),
  });
  if (!gk) {
    const def = DECLARATION_BRIDGET.statutsLocaux[cle];
    return `<span class="gk-pastille">${esc(libelleOverride || (def && def.libelle) || cle)}</span>`;
  }
  const el = gk.creerPastilleEtat(document, {
    etat: cle,
    situation,
    faits: faitsComplets,
    libelleOverride,
    afficherMotif,
    declaration: DECLARATION_BRIDGET,
  });
  return el.outerHTML;
}

export function boutonActionHtml({
  id,
  libelle,
  famille = "modifier",
  portee = "page",
  risque,
  principale = false,
  compteur,
  preuvesVisibles,
  lienControle,
  motifBlocage,
  disabled = false,
}) {
  const gk = window.GrammaireKit;
  if (!gk) {
    const idAttr = id ? ` id="${esc(id)}"` : "";
    const cls = principale ? "btn primary" : "btn";
    return `<button type="button" class="${cls}"${idAttr}${disabled ? " disabled" : ""}>${esc(libelle)}</button>`;
  }
  const noeud = gk.creerBoutonAction(document, {
    id,
    libelle,
    famille,
    portee,
    risque,
    principale,
    compteur,
    preuvesVisibles,
    lienControle,
    motifBlocage,
  });
  const btn = noeud.tagName === "BUTTON" ? noeud : noeud.querySelector("button");
  if (btn && disabled) {
    btn.disabled = true;
  }
  return noeud.outerHTML;
}

export function bandeauBlocageHtml({
  titre,
  motif,
  actionDeblocage,
  libelleAction,
  lienControle,
  etapes,
  bloquant = true,
}) {
  const gk = window.GrammaireKit;
  const motifSain = (motif && String(motif).trim()) || "Vérification requise.";
  if (!gk) {
    return `<div class="gk-bandeau" role="${bloquant ? "alert" : "status"}"><strong>${esc(titre)}</strong><span>${esc(motifSain)}</span></div>`;
  }
  const el = gk.creerBandeauBlocage(document, {
    titre: titre || "Attention",
    motif: motifSain,
    actionDeblocage,
    libelleAction,
    lienControle,
    etapes,
    bloquant,
  });
  return el.outerHTML;
}

export function verifierConformiteEcran(racineEl, mode = "strict") {
  const gk = window.GrammaireKit;
  const cible = racineEl || document.getElementById("appShell") || document.body;
  if (!gk || !cible) {
    return {
      conforme: false,
      mode,
      grammaire: null,
      couverture: { zonesControlees: 0, totalZones: 1 },
      anomalies: [{ code: "GK-INIT", gravite: "bloquant", message: "GrammaireKit non chargé." }],
      resumeTexte: "[grammaire-kit] BLOQUE (GrammaireKit non chargé)",
    };
  }
  return gk.controlerEcran(cible, {
    mode,
    declaration: DECLARATION_BRIDGET,
  });
}

export function clampPctInt(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function pctWidthCls(val) {
  return `gk-w-${clampPctInt(val)}`;
}

export function pctLeftCls(val) {
  return `gk-l-${clampPctInt(val)}`;
}

const REGEX_UUID_COMPLET = /\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const REGEX_UUID_EXACT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function shortHumanId(id, prefix = "#") {
  const s = String(id ?? "").trim();
  if (!s) return "";
  if (REGEX_UUID_EXACT.test(s)) {
    return `${prefix}${s.slice(0, 8)}`;
  }
  return s.replace(REGEX_UUID_COMPLET, (_, head) => `${prefix}${head}`);
}

const REGEX_NON_DISP = new RegExp("\\bnon" + " disponible\\b", "gi");

export function humaniserTexteVisible(texte) {
  const s = String(texte ?? "");
  if (!s) return "";
  return s
    .replace(REGEX_UUID_COMPLET, (_, head) => `#${head}`)
    .replace(REGEX_NON_DISP, (m) => (m[0] === "N" ? "Indisponible" : "indisponible"))
    .replace(/[\u2013\u2014]/g, "-");
}

export const BridgetGrammaire = Object.freeze({
  DECLARATION_BRIDGET,
  DECLINAISONS_BRIDGET,
  initialiserDeclinaisonBridget,
  appliquerDeclinaisonBridget,
  lireIdGrammaireActif,
  pastilleEtatHtml,
  boutonActionHtml,
  bandeauBlocageHtml,
  verifierConformiteEcran,
  clampPctInt,
  pctWidthCls,
  pctLeftCls,
  shortHumanId,
  humaniserTexteVisible,
});

if (typeof window !== "undefined") {
  window.BridgetGrammaire = BridgetGrammaire;
}
