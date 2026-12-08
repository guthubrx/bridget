/* @guthubrx/grammaire-kit - bundle navigateur IIFE (zero style inline, CSP strict) */
(function (globalObj) {
  'use strict';

/** Les 6 invariants non négociables communs à toutes les grammaires. */
const INVARIANTS_UNIVERSELS = Object.freeze({
    unSigneUnSens: true,
    maxActionsPrincipalesVisibles: 1,
    interdireCompteurZero: true,
    interdireCouleurSeule: true,
    interdireEngagementAveugle: true,
    chevronUniqueMenu: '▾',
});
/** Ordre vertical de lecture et d'engagement imposé sur un écran complet. */
const ORDRE_STRUCTURE_VERTICAL = Object.freeze([
    'en_tete',
    'comprendre',
    'controler',
    'valider',
]);
/** Familles d'actions et portées reconnues par le socle. */
const FAMILLES_ACTIONS = Object.freeze([
    'consulter',
    'modifier',
    'changer_etat',
    'engager',
    'supprimer',
]);
const PORTEES_ACTIONS = Object.freeze([
    'dossier',
    'page',
    'liste',
    'ligne',
]);
const NIVEAUX_ATTENTION = Object.freeze([
    'neutre',
    'informatif',
    'attention',
    'bloquant',
    'verifie',
]);
/** Chaînes techniques ou trompeuses interdites dans les textes affichés. */
const MOTS_BANNIS_DEFAUT = Object.freeze([
    'undefined',
    'NaN',
    'Non disponible',
    '[object Object]',
]);
/** Catalogue immuable des 7 états universels de cycle de vie. */
const SOCLE_ETATS = Object.freeze({
    non_demarre: Object.freeze({
        id: 'non_demarre',
        libelleDefaut: 'Non démarré',
        sens: 'Travail identifié mais pas encore entamé.',
        attention: 'neutre',
        teinte: 'neutre',
        forme: 'carre_pointille',
        roleAria: 'status',
        faitsRequis: Object.freeze([]),
        transitionsAutorisees: Object.freeze(['en_cours', 'en_pause', 'bloque', 'archive']),
    }),
    en_cours: Object.freeze({
        id: 'en_cours',
        libelleDefaut: 'En cours',
        sens: 'Travail actuellement actif.',
        attention: 'informatif',
        teinte: 'accent',
        forme: 'demi_disque',
        roleAria: 'status',
        faitsRequis: Object.freeze([]),
        transitionsAutorisees: Object.freeze(['en_pause', 'bloque', 'a_verifier', 'termine', 'archive']),
    }),
    en_pause: Object.freeze({
        id: 'en_pause',
        libelleDefaut: 'En pause',
        sens: 'Travail suspendu volontairement pour un temps et destiné à reprendre.',
        attention: 'attention',
        teinte: 'warn',
        forme: 'barres_pause',
        roleAria: 'status',
        faitsRequis: Object.freeze(['motif']),
        transitionsAutorisees: Object.freeze(['en_cours', 'bloque', 'archive']),
    }),
    bloque: Object.freeze({
        id: 'bloque',
        libelleDefaut: 'Bloqué',
        sens: 'Travail empêché par un obstacle identifié exigeant une action de déblocage.',
        attention: 'bloquant',
        teinte: 'err',
        forme: 'losange_croix',
        roleAria: 'alert',
        faitsRequis: Object.freeze(['motif', 'actionDeblocage']),
        transitionsAutorisees: Object.freeze(['en_cours', 'en_pause', 'archive']),
    }),
    a_verifier: Object.freeze({
        id: 'a_verifier',
        libelleDefaut: 'À vérifier',
        sens: 'Travail soumis à contrôle ou reprise avant engagement final.',
        attention: 'attention',
        teinte: 'warn',
        forme: 'losange_attention',
        roleAria: 'status',
        faitsRequis: Object.freeze([]),
        transitionsAutorisees: Object.freeze(['en_cours', 'bloque', 'termine', 'en_pause']),
    }),
    termine: Object.freeze({
        id: 'termine',
        libelleDefaut: 'Terminé',
        sens: 'Travail livré ou publié et vérifié.',
        attention: 'verifie',
        teinte: 'ok',
        forme: 'disque_plein',
        roleAria: 'status',
        faitsRequis: Object.freeze([]),
        transitionsAutorisees: Object.freeze(['archive', 'a_verifier']),
    }),
    archive: Object.freeze({
        id: 'archive',
        libelleDefaut: 'Archivé',
        sens: 'Travail clos et conservé pour historique.',
        attention: 'neutre',
        teinte: 'neutre',
        forme: 'carre_barre',
        roleAria: 'status',
        faitsRequis: Object.freeze([]),
        transitionsAutorisees: Object.freeze(['non_demarre']),
    }),
});
const ETATS_CYCLE_VIE = Object.freeze(Object.keys(SOCLE_ETATS));
const ENSEMBLE_ETATS_GK = new Set(ETATS_CYCLE_VIE);
const PRIORITE_SITUATION_GK = Object.freeze({
    bloque: 3,
    en_pause: 2,
});
function texteNonVideGk(valeur) {
    return typeof valeur === 'string' && valeur.trim().length > 0;
}
/** Indique si une chaîne correspond à l'un des 7 états universels. */
function estEtatUniversel(valeur) {
    return ENSEMBLE_ETATS_GK.has(valeur);
}
/** Valide la structure et la cohérence sémantique d'une déclaration métier projet. */
function validerDeclarationMetier(declaration) {
    const erreurs = [];
    if (!declaration || typeof declaration !== 'object') {
        return { valide: false, erreurs: ['Déclaration métier absente ou invalide.'] };
    }
    if (!texteNonVideGk(declaration.identifiant) || !/^[a-z0-9-]+$/.test(declaration.identifiant)) {
        erreurs.push('identifiant doit être une chaîne minuscule alphanumérique avec tirets.');
    }
    if (!texteNonVideGk(declaration.nomApplication)) {
        erreurs.push('nomApplication est obligatoire.');
    }
    if (!declaration.objetPrincipal || !texteNonVideGk(declaration.objetPrincipal.singulier)) {
        erreurs.push('objetPrincipal.singulier est obligatoire.');
    }
    if (!declaration.objetPrincipal || !texteNonVideGk(declaration.objetPrincipal.pluriel)) {
        erreurs.push('objetPrincipal.pluriel est obligatoire.');
    }
    const entrees = Object.entries(declaration.statutsLocaux ?? {});
    if (entrees.length === 0) {
        erreurs.push('statutsLocaux doit déclarer au moins un statut.');
    }
    const libellesParEtat = new Map();
    for (const [cle, def] of entrees) {
        if (!texteNonVideGk(cle)) {
            erreurs.push('Une clé de statut local est vide.');
            continue;
        }
        if (!def || !estEtatUniversel(def.etatUniversel)) {
            erreurs.push(`Le statut local « ${cle} » référence un état universel inconnu : « ${String(def?.etatUniversel)} ».`);
            continue;
        }
        if (!texteNonVideGk(def.libelle)) {
            erreurs.push(`Le statut local « ${cle} » doit avoir un libellé humain non vide.`);
            continue;
        }
        const libNorm = def.libelle.trim().toLowerCase();
        const etatExistant = libellesParEtat.get(libNorm);
        if (etatExistant && etatExistant !== def.etatUniversel) {
            erreurs.push(`Le libellé « ${def.libelle} » associe deux états universels incompatibles (${etatExistant} et ${def.etatUniversel}).`);
        }
        else {
            libellesParEtat.set(libNorm, def.etatUniversel);
        }
    }
    return { valide: erreurs.length === 0, erreurs };
}
/** Résout un état universel ou un statut local déclaré vers sa définition sémantique complète. */
function resoudreEtat(etatOuLocal, declaration) {
    if (declaration && Object.prototype.hasOwnProperty.call(declaration.statutsLocaux, etatOuLocal)) {
        const local = declaration.statutsLocaux[etatOuLocal];
        if (!estEtatUniversel(local.etatUniversel)) {
            throw new Error(`Statut local « ${etatOuLocal} » lié à un état inconnu : « ${String(local.etatUniversel)} ».`);
        }
        return {
            etatUniversel: local.etatUniversel,
            definition: SOCLE_ETATS[local.etatUniversel],
            libelle: local.libelle,
            statutLocal: etatOuLocal,
        };
    }
    if (estEtatUniversel(etatOuLocal)) {
        const def = SOCLE_ETATS[etatOuLocal];
        return {
            etatUniversel: etatOuLocal,
            definition: def,
            libelle: def.libelleDefaut,
        };
    }
    throw new Error(`État ou statut local inconnu du socle : « ${etatOuLocal} ».`);
}
/**
 * Résout l'état effectif lorsqu'une application combine un statut principal et une situation orthogonale
 * (priorité : bloque > en_pause > statutPrincipal), tout en conservant le statut d'origine.
 */
function resoudreEtatEffectif(statutPrincipal, situation, declaration) {
    const base = resoudreEtat(statutPrincipal, declaration);
    if (!situation || situation === 'normale') {
        return base;
    }
    const sitResolu = resoudreEtat(situation, declaration);
    const prioSit = PRIORITE_SITUATION_GK[sitResolu.etatUniversel] ?? 0;
    const prioBase = PRIORITE_SITUATION_GK[base.etatUniversel] ?? 0;
    if (prioSit > prioBase) {
        return {
            etatUniversel: sitResolu.etatUniversel,
            definition: sitResolu.definition,
            libelle: sitResolu.libelle,
            statutLocal: base.statutLocal ?? statutPrincipal,
            situationAppliquee: sitResolu.etatUniversel,
        };
    }
    return base;
}
/** Vérifie que les faits obligatoires exigés par un état universel sont fournis et non vides. */
function verifierFaitsEtat(etat, faits) {
    const def = SOCLE_ETATS[etat];
    const manquants = [];
    for (const cle of def.faitsRequis) {
        if (!texteNonVideGk(faits?.[cle])) {
            manquants.push(cle);
        }
    }
    if (manquants.length === 0) {
        return { valide: true, manquants: [] };
    }
    return {
        valide: false,
        manquants,
        message: `L'état « ${def.libelleDefaut} » exige les faits suivants : ${manquants.join(', ')}.`,
    };
}
/** Vérifie si une action d'engagement (valider, publier, conclure) dispose de preuves ou d'un lien de contrôle. */
function verifierEngagement(options) {
    const aLien = texteNonVideGk(options.lienControle);
    if (options.preuvesVisibles === true || aLien) {
        return { autorise: true };
    }
    return {
        autorise: false,
        motifBlocage: texteNonVideGk(options.motifBlocage)
            ? options.motifBlocage.trim()
            : 'Engagement impossible sans preuve visible ni lien vers un écran de contrôle préalable.',
    };
}
/** Retourne les états universels atteignables depuis un état donné. */
function transitionsAutorisees(etat) {
    return SOCLE_ETATS[etat].transitionsAutorisees;
}
/** Vérifie si une transition entre deux états universels est autorisée par le socle. */
function transitionEstAutorisee(de, vers) {
    return SOCLE_ETATS[de].transitionsAutorisees.includes(vers);
}

const DENSITES_AUTORISEES_GK = new Set(['compacte', 'normale', 'aeree']);
const DISPOSITIONS_AUTORISEES_GK = new Set(['tiroir', 'en_ligne', 'panneau']);
const ANGLES_AUTORISES_GK = new Set(['net', 'doux']);
const MODES_MOTIF_AUTORISES_GK = new Set(['inline', 'sous_titre']);
const CLES_LIBERTES_GK = new Set(['densite', 'dispositionDetail', 'angles', 'affichageMotif']);
const CLES_INVARIANTS_GK = new Set(Object.keys(INVARIANTS_UNIVERSELS));
/** Grammaire 1 : dense et structurée pour le pilotage quotidien (atelier). */
const GRAMMAIRE_ATELIER = Object.freeze({
    id: 'atelier',
    nom: 'Atelier',
    description: 'Grammaire dense pour le pilotage quotidien : informations compactes, détails en tiroir, angles nets.',
    libertes: Object.freeze({
        densite: 'compacte',
        dispositionDetail: 'tiroir',
        angles: 'net',
        affichageMotif: 'inline',
    }),
});
/** Grammaire 2 : calme et aérée pour la relecture, l'édition et l'analyse posée. */
const GRAMMAIRE_LECTURE = Object.freeze({
    id: 'lecture',
    nom: 'Lecture calme',
    description: "Grammaire aérée pour la relecture et l'édition : espaces généreux, détails en ligne, angles doux.",
    libertes: Object.freeze({
        densite: 'aeree',
        dispositionDetail: 'en_ligne',
        angles: 'doux',
        affichageMotif: 'sous_titre',
    }),
});
/** Valide une déclinaison de grammaire en bloquant toute tentative de contourner un invariant universel. */
function validerDeclinaisonGrammaire(declinaison) {
    const erreurs = [];
    if (!declinaison || typeof declinaison !== 'object') {
        return { valide: false, erreurs: ['Déclinaison de grammaire absente ou invalide.'] };
    }
    const obj = declinaison;
    if (typeof obj.id !== 'string' || !/^[a-z0-9-]+$/.test(obj.id)) {
        erreurs.push('id de grammaire invalide (minuscules, chiffres et tirets uniquement).');
    }
    if (typeof obj.nom !== 'string' || obj.nom.trim().length === 0) {
        erreurs.push('nom de grammaire obligatoire.');
    }
    for (const cle of Object.keys(obj)) {
        if (CLES_INVARIANTS_GK.has(cle) || cle === 'invariants') {
            erreurs.push(`Modification interdite d'un invariant non négociable : « ${cle} ».`);
        }
    }
    const libertes = obj.libertes;
    if (!libertes || typeof libertes !== 'object') {
        erreurs.push('libertes doit être un objet décrivant les degrés de liberté autorisés.');
        return { valide: false, erreurs };
    }
    for (const [cle, val] of Object.entries(libertes)) {
        if (CLES_INVARIANTS_GK.has(cle)) {
            erreurs.push(`Modification interdite d'un invariant non négociable dans libertes : « ${cle} ».`);
            continue;
        }
        if (!CLES_LIBERTES_GK.has(cle)) {
            erreurs.push(`Degré de liberté inconnu ou non autorisé : « ${cle} ».`);
            continue;
        }
        if (cle === 'densite' && !DENSITES_AUTORISEES_GK.has(val)) {
            erreurs.push(`Valeur de densité invalide : « ${String(val)} ».`);
        }
        if (cle === 'dispositionDetail' && !DISPOSITIONS_AUTORISEES_GK.has(val)) {
            erreurs.push(`Valeur de dispositionDetail invalide : « ${String(val)} ».`);
        }
        if (cle === 'angles' && !ANGLES_AUTORISES_GK.has(val)) {
            erreurs.push(`Valeur d'angles invalide : « ${String(val)} ».`);
        }
        if (cle === 'affichageMotif' && !MODES_MOTIF_AUTORISES_GK.has(val)) {
            erreurs.push(`Valeur d'affichageMotif invalide : « ${String(val)} ».`);
        }
    }
    return { valide: erreurs.length === 0, erreurs };
}
/** Crée un registre extensible préchargé avec les grammaires Atelier et Lecture calme. */
function creerRegistreGrammaires(supplementaires = []) {
    const table = new Map([
        [GRAMMAIRE_ATELIER.id, GRAMMAIRE_ATELIER],
        [GRAMMAIRE_LECTURE.id, GRAMMAIRE_LECTURE],
    ]);
    function enregistrer(grammaire) {
        const check = validerDeclinaisonGrammaire(grammaire);
        if (!check.valide) {
            throw new Error(`Grammaire invalide : ${check.erreurs.join(' ')}`);
        }
        const lib = grammaire.libertes;
        if (!lib.densite || !lib.dispositionDetail || !lib.angles || !lib.affichageMotif) {
            throw new Error('Une grammaire complète doit renseigner densite, dispositionDetail, angles et affichageMotif.');
        }
        table.set(grammaire.id, Object.freeze({
            id: grammaire.id,
            nom: grammaire.nom.trim(),
            description: grammaire.description,
            libertes: Object.freeze({ ...lib }),
        }));
    }
    for (const g of supplementaires) {
        enregistrer(g);
    }
    return {
        lister: () => Array.from(table.values()),
        obtenir: (id) => table.get(id),
        enregistrer,
        decliner(declinaison) {
            const check = validerDeclinaisonGrammaire(declinaison);
            if (!check.valide) {
                throw new Error(`Déclinaison de grammaire refusée : ${check.erreurs.join(' ')}`);
            }
            const idBase = declinaison.base ?? GRAMMAIRE_ATELIER.id;
            const base = table.get(idBase);
            if (!base) {
                throw new Error(`Grammaire de base introuvable : « ${idBase} ».`);
            }
            const fusionLibertes = Object.freeze({
                densite: declinaison.libertes.densite ?? base.libertes.densite,
                dispositionDetail: declinaison.libertes.dispositionDetail ?? base.libertes.dispositionDetail,
                angles: declinaison.libertes.angles ?? base.libertes.angles,
                affichageMotif: declinaison.libertes.affichageMotif ?? base.libertes.affichageMotif,
            });
            const creee = Object.freeze({
                id: declinaison.id,
                nom: declinaison.nom.trim(),
                description: declinaison.description ?? `Déclinaison projet de ${base.nom}.`,
                libertes: fusionLibertes,
            });
            table.set(creee.id, creee);
            return creee;
        },
    };
}
/** Applique une grammaire sur un conteneur DOM par attributs data-* uniquement (zéro style inline). */
function appliquerGrammaire(racine, idGrammaire, registre = creerRegistreGrammaires()) {
    const grammaire = registre.obtenir(idGrammaire);
    if (!grammaire) {
        throw new Error(`Grammaire inconnue : « ${idGrammaire} ». Grammaires disponibles : ${registre.lister().map((g) => g.id).join(', ')}.`);
    }
    racine.setAttribute('data-grammaire', grammaire.id);
    racine.setAttribute('data-gk-densite', grammaire.libertes.densite);
    racine.setAttribute('data-gk-detail', grammaire.libertes.dispositionDetail);
    racine.setAttribute('data-gk-angles', grammaire.libertes.angles);
    racine.setAttribute('data-gk-motif-mode', grammaire.libertes.affichageMotif);
    return grammaire;
}

const NS_SVG_GK = 'http://www.w3.org/2000/svg';
const FORMES_SVG_GK = {
    carre_pointille: [
        {
            balise: 'rect',
            attrs: { x: '3', y: '3', width: '10', height: '10', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6', 'stroke-dasharray': '3 2' },
        },
    ],
    demi_disque: [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'path', attrs: { d: 'M8 2.5A5.5 5.5 0 0 0 8 13.5Z', fill: 'currentColor' } },
    ],
    barres_pause: [
        { balise: 'rect', attrs: { x: '4.2', y: '3.2', width: '2.6', height: '9.6', rx: '0.6', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '9.2', y: '3.2', width: '2.6', height: '9.6', rx: '0.6', fill: 'currentColor' } },
    ],
    losange_croix: [
        { balise: 'polygon', attrs: { points: '8,1.4 14.6,8 8,14.6 1.4,8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'line', attrs: { x1: '5.6', y1: '5.6', x2: '10.4', y2: '10.4', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'line', attrs: { x1: '10.4', y1: '5.6', x2: '5.6', y2: '10.4', stroke: 'currentColor', 'stroke-width': '1.6' } },
    ],
    losange_attention: [
        { balise: 'polygon', attrs: { points: '8,1.4 14.6,8 8,14.6 1.4,8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'line', attrs: { x1: '8', y1: '4.6', x2: '8', y2: '8.8', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'circle', attrs: { cx: '8', cy: '11', r: '0.9', fill: 'currentColor' } },
    ],
    disque_plein: [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.4', fill: 'currentColor' } },
    ],
    carre_barre: [
        { balise: 'rect', attrs: { x: '3', y: '3', width: '10', height: '10', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'line', attrs: { x1: '3.4', y1: '12.6', x2: '12.6', y2: '3.4', stroke: 'currentColor', 'stroke-width': '1.5' } },
    ],
};
/** Crée l'icône géométrique SVG 16x16 associée à un état universel (compatible theme-kit data-icon-tone). */
function creerIconeEtatSvg(doc, forme, teinte) {
    const svg = doc.createElementNS(NS_SVG_GK, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'gk-ico');
    svg.setAttribute('aria-hidden', 'true');
    if (teinte !== 'neutre') {
        svg.setAttribute('data-icon-tone', teinte);
    }
    for (const prim of FORMES_SVG_GK[forme]) {
        const el = doc.createElementNS(NS_SVG_GK, prim.balise);
        for (const [k, v] of Object.entries(prim.attrs)) {
            if (v !== undefined) {
                el.setAttribute(k, v);
            }
        }
        svg.appendChild(el);
    }
    return svg;
}

let seqIdFabriqueGk = 0;
const MENUS_OUVERTS_PAR_DOC_GK = new WeakMap();
function enregistrerMenuExterieurGk(doc, entree) {
    let ensemble = MENUS_OUVERTS_PAR_DOC_GK.get(doc);
    if (!ensemble) {
        ensemble = new Set();
        MENUS_OUVERTS_PAR_DOC_GK.set(doc, ensemble);
        doc.addEventListener('click', (ev) => {
            const cible = ev.target;
            const cibleValide = Boolean(cible && typeof cible.nodeType === 'number');
            for (const item of Array.from(ensemble)) {
                if (!item.wrap.isConnected) {
                    ensemble.delete(item);
                    continue;
                }
                if (cibleValide && !item.wrap.contains(cible)) {
                    item.fermer();
                }
            }
        });
    }
    ensemble.add(entree);
}
function prochainIdGk(prefixe) {
    seqIdFabriqueGk += 1;
    return `gk-${prefixe}-${seqIdFabriqueGk}`;
}
/** Fabrique une pastille d'état conforme par construction (icône + libellé + faits + ARIA). */
function creerPastilleEtat(doc, options) {
    const resolu = resoudreEtatEffectif(options.etat, options.situation, options.declaration);
    const def = resolu.definition;
    const verifFaits = verifierFaitsEtat(resolu.etatUniversel, options.faits);
    const el = doc.createElement('span');
    el.className = 'gk-pastille';
    el.setAttribute('data-gk-element', 'pastille');
    el.setAttribute('data-gk-etat', resolu.etatUniversel);
    el.setAttribute('data-gk-attention', def.attention);
    el.setAttribute('role', def.roleAria);
    el.setAttribute('aria-live', def.roleAria === 'alert' ? 'assertive' : 'polite');
    el.setAttribute('aria-atomic', 'true');
    if (def.teinte !== 'neutre') {
        el.setAttribute('data-pill-tone', def.teinte);
    }
    if (resolu.statutLocal) {
        el.setAttribute('data-gk-statut-local', resolu.statutLocal);
    }
    if (options.faits?.motif && options.faits.motif.trim().length > 0) {
        el.setAttribute('data-gk-motif', options.faits.motif.trim());
    }
    if (options.faits?.actionDeblocage && options.faits.actionDeblocage.trim().length > 0) {
        el.setAttribute('data-gk-action-deblocage', options.faits.actionDeblocage.trim());
    }
    el.appendChild(creerIconeEtatSvg(doc, def.forme, def.teinte));
    const libelleEl = doc.createElement('span');
    libelleEl.className = 'gk-pastille-libelle';
    libelleEl.textContent = options.libelleOverride?.trim() || resolu.libelle;
    el.appendChild(libelleEl);
    if (!verifFaits.valide) {
        el.setAttribute('data-gk-incomplet', 'true');
        const alerte = doc.createElement('span');
        alerte.className = 'gk-motif';
        alerte.textContent = `(fait requis manquant : ${verifFaits.manquants.join(', ')})`;
        el.appendChild(alerte);
    }
    else if (options.afficherMotif !== false && options.faits?.motif && options.faits.motif.trim().length > 0) {
        const motifEl = doc.createElement('span');
        motifEl.className = 'gk-motif';
        motifEl.textContent = `: ${options.faits.motif.trim()}`;
        el.appendChild(motifEl);
    }
    return el;
}
/** Fabrique un bouton d'action natif conforme (portée, transition licite, anti-engagement aveugle, zéro compteur 0). */
function creerBoutonAction(doc, options) {
    const risque = options.risque ?? (options.famille === 'supprimer' ? 'irreversible' : 'reversible');
    let motifBlocage;
    if (options.famille === 'engager') {
        const verif = verifierEngagement({
            preuvesVisibles: options.preuvesVisibles,
            lienControle: options.lienControle,
            motifBlocage: options.motifBlocage,
        });
        if (!verif.autorise) {
            motifBlocage = verif.motifBlocage;
        }
    }
    if (!motifBlocage && options.etatActuel && options.etatCible && !transitionEstAutorisee(options.etatActuel, options.etatCible)) {
        const libDe = SOCLE_ETATS[options.etatActuel].libelleDefaut;
        const libVers = SOCLE_ETATS[options.etatCible].libelleDefaut;
        motifBlocage = options.motifBlocage?.trim() || `Transition non autorisée de « ${libDe} » vers « ${libVers} ».`;
    }
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'gk-btn';
    if (options.id) {
        btn.id = options.id;
    }
    btn.setAttribute('data-gk-element', 'action');
    btn.setAttribute('data-gk-famille', options.famille);
    btn.setAttribute('data-gk-portee', options.portee);
    btn.setAttribute('data-gk-risque', risque);
    if (options.principale) {
        btn.setAttribute('data-gk-principale', 'true');
    }
    if (options.lienControle && options.lienControle.trim().length > 0) {
        btn.setAttribute('data-gk-lien-controle', options.lienControle.trim());
    }
    const texte = doc.createElement('span');
    texte.textContent = options.libelle.trim();
    btn.appendChild(texte);
    if (typeof options.compteur === 'number' && options.compteur > 0) {
        const badge = doc.createElement('span');
        badge.className = 'gk-compteur';
        badge.textContent = String(options.compteur);
        btn.appendChild(badge);
    }
    if (motifBlocage) {
        const raisonId = prochainIdGk('raison');
        btn.setAttribute('aria-disabled', 'true');
        btn.setAttribute('aria-describedby', raisonId);
        btn.addEventListener('click', (ev) => {
            ev.preventDefault();
        });
        const wrap = doc.createElement('span');
        wrap.className = 'gk-action-wrap';
        wrap.appendChild(btn);
        const raison = doc.createElement('span');
        raison.id = raisonId;
        raison.className = 'gk-btn-raison';
        raison.textContent = motifBlocage;
        wrap.appendChild(raison);
        return wrap;
    }
    if (options.onClick) {
        btn.addEventListener('click', () => options.onClick?.());
    }
    return btn;
}
/** Fabrique un menu déroulant de variantes de même portée, accessible clavier et sans fuite de listeners. */
function creerMenuVariantes(doc, options) {
    if (!options.variantes || options.variantes.length === 0) {
        throw new Error('Un menu de variantes doit contenir au moins une variante.');
    }
    for (const variante of options.variantes) {
        if (variante.portee !== options.portee) {
            throw new Error(`Mélange de portées interdit dans « ${options.libelle} » : attendu « ${options.portee} », reçu « ${variante.portee} » (${variante.libelle}).`);
        }
    }
    const menuId = options.id ?? prochainIdGk('menu');
    const wrap = doc.createElement('div');
    wrap.className = 'gk-menu-wrap';
    wrap.setAttribute('data-gk-element', 'menu');
    wrap.setAttribute('data-gk-portee', options.portee);
    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.className = 'gk-btn';
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', menuId);
    trigger.setAttribute('data-gk-portee', options.portee);
    const labelEl = doc.createElement('span');
    labelEl.textContent = options.libelle.trim();
    const chev = doc.createElement('span');
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = INVARIANTS_UNIVERSELS.chevronUniqueMenu;
    trigger.appendChild(labelEl);
    trigger.appendChild(chev);
    const panel = doc.createElement('div');
    panel.id = menuId;
    panel.className = 'gk-menu-panel';
    panel.setAttribute('role', 'menu');
    panel.hidden = true;
    const boutonsItems = [];
    function fermer(rendreFocus) {
        if (panel.hidden) {
            return;
        }
        panel.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        if (rendreFocus) {
            trigger.focus();
        }
    }
    function ouvrir(focusPremier) {
        panel.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        if (focusPremier && boutonsItems.length > 0) {
            boutonsItems[0].focus();
        }
    }
    for (const variante of options.variantes) {
        const item = doc.createElement('button');
        item.type = 'button';
        item.className = 'gk-menu-item';
        item.setAttribute('role', 'menuitem');
        item.setAttribute('data-gk-portee', variante.portee);
        item.setAttribute('data-gk-famille', variante.famille);
        item.textContent = variante.libelle.trim();
        item.addEventListener('click', () => {
            fermer(true);
            variante.onSelect?.();
        });
        boutonsItems.push(item);
        panel.appendChild(item);
    }
    trigger.addEventListener('click', () => {
        if (panel.hidden) {
            ouvrir(false);
        }
        else {
            fermer(false);
        }
    });
    trigger.addEventListener('keydown', (ev) => {
        if (ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            ouvrir(true);
        }
        else if (ev.key === 'Escape') {
            fermer(false);
        }
    });
    panel.addEventListener('keydown', (ev) => {
        const courant = boutonsItems.indexOf(doc.activeElement);
        if (ev.key === 'Escape') {
            ev.preventDefault();
            fermer(true);
        }
        else if (ev.key === 'ArrowDown' && boutonsItems.length > 0) {
            ev.preventDefault();
            boutonsItems[(courant + 1) % boutonsItems.length].focus();
        }
        else if (ev.key === 'ArrowUp' && boutonsItems.length > 0) {
            ev.preventDefault();
            boutonsItems[(courant - 1 + boutonsItems.length) % boutonsItems.length].focus();
        }
    });
    wrap.addEventListener('focusout', (ev) => {
        const suivant = ev.relatedTarget;
        if (!panel.hidden && suivant && typeof suivant.nodeType === 'number' && !wrap.contains(suivant)) {
            fermer(false);
        }
    });
    enregistrerMenuExterieurGk(doc, { wrap, fermer: () => fermer(false) });
    wrap.appendChild(trigger);
    wrap.appendChild(panel);
    return wrap;
}

/** Règle unique partagée : garantit au plus une action principale par barre. */
function normaliserActionPrincipaleGk(action, dejaPrincipale) {
    if (!action.principale) {
        return { options: action, consommePrincipale: false };
    }
    if (dejaPrincipale) {
        return { options: { ...action, principale: false }, consommePrincipale: false };
    }
    return { options: action, consommePrincipale: true };
}
/** Fabrique un bandeau de blocage ou de prérequis manquant guidant vers le déblocage. */
function creerBandeauBlocage(doc, options) {
    const bloquant = options.bloquant !== false;
    const motifNet = options.motif.trim();
    const bandeau = doc.createElement('section');
    bandeau.className = 'gk-bandeau';
    bandeau.setAttribute('data-gk-element', 'bandeau');
    bandeau.setAttribute('data-gk-attention', bloquant ? 'bloquant' : 'attention');
    bandeau.setAttribute('role', bloquant ? 'alert' : 'status');
    bandeau.setAttribute('aria-live', bloquant ? 'assertive' : 'polite');
    bandeau.setAttribute('aria-atomic', 'true');
    if (motifNet.length === 0) {
        bandeau.setAttribute('data-gk-incomplet', 'true');
    }
    else {
        bandeau.setAttribute('data-gk-motif', motifNet);
    }
    const titre = doc.createElement('div');
    titre.className = 'gk-bandeau-titre';
    titre.textContent = options.titre.trim();
    bandeau.appendChild(titre);
    const motifEl = doc.createElement('div');
    motifEl.className = 'gk-bandeau-motif';
    motifEl.textContent = motifNet || 'Motif de blocage manquant.';
    bandeau.appendChild(motifEl);
    if (options.etapes && options.etapes.length > 0) {
        const liste = doc.createElement('ol');
        liste.className = 'gk-bandeau-etapes';
        for (const etape of options.etapes) {
            const li = doc.createElement('li');
            li.textContent = etape.trim();
            liste.appendChild(li);
        }
        bandeau.appendChild(liste);
    }
    if (options.actionDeblocage || options.libelleAction || options.lienControle) {
        const pied = doc.createElement('div');
        pied.className = 'gk-bandeau-pied';
        if (options.lienControle) {
            const lien = doc.createElement('a');
            lien.className = 'gk-lien-controle';
            lien.href = options.lienControle;
            lien.setAttribute('data-gk-lien-controle', 'true');
            lien.textContent = options.libelleAction?.trim() || options.actionDeblocage?.trim() || "Ouvrir l'étape de contrôle";
            pied.appendChild(lien);
        }
        else if (options.libelleAction || options.actionDeblocage) {
            pied.appendChild(creerBoutonAction(doc, {
                libelle: options.libelleAction?.trim() || options.actionDeblocage.trim(),
                famille: 'changer_etat',
                portee: 'page',
                onClick: options.onAction,
            }));
        }
        bandeau.appendChild(pied);
    }
    return bandeau;
}
/** Fabrique une barre d'actions par portée avec séparateurs de familles et unicité de l'action principale. */
function creerBarreActions(doc, options) {
    const barre = doc.createElement('div');
    barre.className = 'gk-barre';
    barre.setAttribute('role', 'toolbar');
    barre.setAttribute('data-gk-element', 'barre');
    barre.setAttribute('data-gk-portee', options.portee);
    if (options.libelleAria) {
        barre.setAttribute('aria-label', options.libelleAria);
    }
    let aPrincipale = false;
    let groupesRendus = 0;
    for (const groupe of options.groupes) {
        if (groupe.actions.length === 0) {
            continue;
        }
        if (groupesRendus > 0) {
            const sep = doc.createElement('span');
            sep.className = 'gk-sep';
            sep.setAttribute('aria-hidden', 'true');
            barre.appendChild(sep);
        }
        for (const action of groupe.actions) {
            const { options: actionNorm, consommePrincipale } = normaliserActionPrincipaleGk(action, aPrincipale);
            if (consommePrincipale) {
                aPrincipale = true;
            }
            barre.appendChild(creerBoutonAction(doc, { ...actionNorm, portee: options.portee }));
        }
        groupesRendus += 1;
    }
    return barre;
}

/** Fabrique un jeton de filtre actif amovible avec bouton de retrait accessible (aria-label dédié). */
function creerJetonFiltre(doc, jeton) {
    const el = doc.createElement('span');
    el.className = 'gk-jeton';
    el.setAttribute('data-gk-element', 'jeton');
    el.setAttribute('data-gk-filtre-groupe', jeton.groupe);
    if (jeton.etatUniversel) {
        const def = SOCLE_ETATS[jeton.etatUniversel];
        el.setAttribute('data-gk-facette-statut', jeton.etatUniversel);
        el.appendChild(creerIconeEtatSvg(doc, def.forme, def.teinte));
    }
    const txt = doc.createElement('span');
    txt.className = 'gk-jeton-txt';
    txt.textContent = `${jeton.groupe} : ${jeton.libelle}`;
    el.appendChild(txt);
    if (jeton.onRetirer) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'gk-jeton-retrait';
        btn.setAttribute('data-gk-element', 'jeton-retrait');
        btn.setAttribute('aria-label', `Retirer le filtre ${jeton.groupe} : ${jeton.libelle}`);
        btn.textContent = '×';
        btn.addEventListener('click', () => jeton.onRetirer?.());
        el.appendChild(btn);
    }
    return el;
}
/**
 * Fabrique une barre de filtres à jetons conforme :
 * zéro compteur à 0 au repos, bouton Réinitialiser masqué quand aucun filtre n'est actif.
 */
function creerBarreFiltres(doc, options) {
    const barre = doc.createElement('div');
    barre.className = 'gk-filtres-barre';
    barre.setAttribute('role', 'search');
    barre.setAttribute('data-gk-element', 'barre-filtres');
    if (options.libelleAria) {
        barre.setAttribute('aria-label', options.libelleAria);
    }
    const nbActifs = options.jetons.length;
    if (options.onBasculerPanneau) {
        const decl = doc.createElement('button');
        decl.type = 'button';
        decl.className = 'gk-btn';
        decl.setAttribute('data-gk-element', 'filtres-declencheur');
        decl.setAttribute('aria-expanded', options.panneauOuvert ? 'true' : 'false');
        const lbl = doc.createElement('span');
        lbl.textContent = options.libelleDeclencheur?.trim() || 'Filtres';
        decl.appendChild(lbl);
        if (nbActifs > 0) {
            const cnt = doc.createElement('span');
            cnt.className = 'gk-compteur';
            cnt.textContent = String(nbActifs);
            decl.appendChild(cnt);
        }
        const chev = doc.createElement('span');
        chev.setAttribute('aria-hidden', 'true');
        chev.textContent = INVARIANTS_UNIVERSELS.chevronUniqueMenu;
        decl.appendChild(chev);
        decl.addEventListener('click', () => options.onBasculerPanneau?.());
        barre.appendChild(decl);
    }
    const listeJetons = doc.createElement('div');
    listeJetons.className = 'gk-jetons-liste';
    for (const j of options.jetons) {
        listeJetons.appendChild(creerJetonFiltre(doc, j));
    }
    barre.appendChild(listeJetons);
    if (options.onReinitialiser) {
        const reset = doc.createElement('button');
        reset.type = 'button';
        reset.className = 'gk-btn gk-filtres-reset';
        reset.setAttribute('data-gk-element', 'filtres-reset');
        reset.textContent = options.libelleReinitialiser?.trim() || 'Réinitialiser';
        reset.hidden = nbActifs === 0;
        reset.addEventListener('click', () => options.onReinitialiser?.());
        barre.appendChild(reset);
    }
    return barre;
}
/**
 * Fabrique un panneau de facettes croisées multi-colonnes (style Finder).
 * Les options Statut reprennent les icônes du socle sans poser data-gk-etat (évite GK-VER-001).
 * Une option non sélectionnée à 0 résultat est atténuée sans badge 0 ; une option active à 0 reste retirable.
 */
function creerPanneauFacettes(doc, options) {
    const panneau = doc.createElement('div');
    panneau.className = 'gk-facettes-panneau';
    panneau.setAttribute('data-gk-element', 'panneau-facettes');
    if (options.libelleAria) {
        panneau.setAttribute('aria-label', options.libelleAria);
    }
    for (const col of options.colonnes) {
        const section = doc.createElement('section');
        section.className = 'gk-facette-col';
        section.setAttribute('data-gk-facette-col', col.id);
        const titre = doc.createElement('div');
        titre.className = 'gk-facette-titre';
        titre.textContent = col.titre;
        section.appendChild(titre);
        const liste = doc.createElement('div');
        liste.className = 'gk-facette-liste';
        liste.setAttribute('role', 'listbox');
        liste.setAttribute('aria-multiselectable', 'true');
        liste.setAttribute('aria-label', col.titre);
        for (const opt of col.options) {
            const actif = Boolean(opt.actif);
            const videNonActif = !actif && typeof opt.compteur === 'number' && opt.compteur <= 0;
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = actif ? 'gk-facette-opt is-active' : 'gk-facette-opt';
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', actif ? 'true' : 'false');
            if (videNonActif) {
                btn.setAttribute('aria-disabled', 'true');
            }
            if (opt.etatUniversel) {
                btn.setAttribute('data-gk-facette-statut', opt.etatUniversel);
            }
            const gauche = doc.createElement('span');
            gauche.className = 'gk-facette-opt-l';
            if (opt.etatUniversel) {
                const def = SOCLE_ETATS[opt.etatUniversel];
                gauche.appendChild(creerIconeEtatSvg(doc, def.forme, def.teinte));
            }
            const lbl = doc.createElement('span');
            lbl.textContent = opt.libelle;
            gauche.appendChild(lbl);
            btn.appendChild(gauche);
            if (typeof opt.compteur === 'number' && opt.compteur > 0) {
                const cnt = doc.createElement('span');
                cnt.className = 'gk-compteur';
                cnt.textContent = String(opt.compteur);
                btn.appendChild(cnt);
            }
            btn.addEventListener('click', () => {
                if (videNonActif)
                    return;
                opt.onBasculer?.(!actif);
            });
            liste.appendChild(btn);
        }
        section.appendChild(liste);
        panneau.appendChild(section);
    }
    return panneau;
}

let seqIdPeriodeGk = 0;
/** Les 10 périodes rapides nommées validées pour toute la suite (Kairn, Publishr, Bridget, Revue). */
const PERIODES_RAPIDES_DEFAUT = Object.freeze([
    Object.freeze({ id: 'depuis_derniere_visite', libelle: 'Depuis ma dernière visite', libelleCourt: 'Dernière visite' }),
    Object.freeze({ id: 'cette_nuit', libelle: 'Cette nuit', libelleCourt: 'Cette nuit' }),
    Object.freeze({ id: 'aujourdhui', libelle: "Aujourd'hui", libelleCourt: "Aujourd'hui" }),
    Object.freeze({ id: 'hier', libelle: 'Hier', libelleCourt: 'Hier' }),
    Object.freeze({ id: 'cette_semaine', libelle: 'Cette semaine', libelleCourt: 'Cette semaine' }),
    Object.freeze({ id: 'semaine_derniere', libelle: 'Semaine dernière', libelleCourt: 'Semaine dernière' }),
    Object.freeze({ id: 'ce_mois', libelle: 'Ce mois-ci', libelleCourt: 'Ce mois-ci' }),
    Object.freeze({ id: 'mois_dernier', libelle: 'Le mois dernier', libelleCourt: 'Mois dernier' }),
    Object.freeze({ id: 'cette_annee', libelle: 'Cette année', libelleCourt: 'Cette année' }),
    Object.freeze({ id: 'annee_derniere', libelle: "L'année dernière", libelleCourt: 'Année dernière' }),
]);
function debutJourLocalGk(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}
function finJourLocalGk(d) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}
function debutLundiSemaineGk(d) {
    const jour = d.getDay();
    const decalage = jour === 0 ? -6 : 1 - jour;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + decalage, 0, 0, 0, 0);
}
function parserDateIsoLocaleGk(chaine) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(chaine.trim());
    if (!m)
        return null;
    const annee = Number(m[1]);
    const mois = Number(m[2]) - 1;
    const jour = Number(m[3]);
    const date = new Date(annee, mois, jour, 0, 0, 0, 0);
    if (date.getFullYear() !== annee || date.getMonth() !== mois || date.getDate() !== jour) {
        return null;
    }
    return date;
}
/** Résout de manière déterministe les bornes (debut, fin) d'une des 10 périodes nommées. */
function resoudrePlagePeriode(id, options = {}) {
    const now = options.maintenant ? new Date(options.maintenant.getTime()) : new Date();
    const def = PERIODES_RAPIDES_DEFAUT.find((p) => p.id === id);
    if (!def) {
        throw new Error(`Période rapide inconnue : « ${String(id)} ».`);
    }
    if (id === 'depuis_derniere_visite') {
        if (!options.derniereVisite)
            return null;
        return { id, libelle: def.libelle, debut: new Date(options.derniereVisite.getTime()), fin: now };
    }
    if (id === 'cette_nuit') {
        const debut = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 20, 0, 0, 0);
        return { id, libelle: def.libelle, debut, fin: now };
    }
    if (id === 'aujourdhui') {
        return { id, libelle: def.libelle, debut: debutJourLocalGk(now), fin: finJourLocalGk(now) };
    }
    if (id === 'hier') {
        const hier = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
        return { id, libelle: def.libelle, debut: debutJourLocalGk(hier), fin: finJourLocalGk(hier) };
    }
    if (id === 'cette_semaine') {
        const lundi = debutLundiSemaineGk(now);
        const dimanche = new Date(lundi.getFullYear(), lundi.getMonth(), lundi.getDate() + 6);
        return { id, libelle: def.libelle, debut: lundi, fin: finJourLocalGk(dimanche) };
    }
    if (id === 'semaine_derniere') {
        const lundiCourant = debutLundiSemaineGk(now);
        const lundiPrec = new Date(lundiCourant.getFullYear(), lundiCourant.getMonth(), lundiCourant.getDate() - 7);
        const dimPrec = new Date(lundiCourant.getFullYear(), lundiCourant.getMonth(), lundiCourant.getDate() - 1);
        return { id, libelle: def.libelle, debut: lundiPrec, fin: finJourLocalGk(dimPrec) };
    }
    if (id === 'ce_mois') {
        const debut = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
        const fin = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
        return { id, libelle: def.libelle, debut, fin };
    }
    if (id === 'mois_dernier') {
        const debut = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
        const fin = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
        return { id, libelle: def.libelle, debut, fin };
    }
    if (id === 'cette_annee') {
        const debut = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
        const fin = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
        return { id, libelle: def.libelle, debut, fin };
    }
    const debut = new Date(now.getFullYear() - 1, 0, 1, 0, 0, 0, 0);
    const fin = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999);
    return { id, libelle: def.libelle, debut, fin };
}
/**
 * Fabrique le sélecteur de période nommée (10 presets) + tiroir Calendrier plage libre déplié par « ▾ ».
 * Valide strictement debut <= fin avec message d'erreur explicite.
 */
function creerSelecteurPeriode(doc, options = {}) {
    seqIdPeriodeGk += 1;
    const tiroirId = `gk-periode-tiroir-${seqIdPeriodeGk}`;
    const racine = doc.createElement('section');
    racine.className = 'gk-periode';
    racine.setAttribute('data-gk-element', 'selecteur-periode');
    const liste = doc.createElement('div');
    liste.className = 'gk-periode-liste';
    liste.setAttribute('role', 'listbox');
    liste.setAttribute('aria-label', 'Périodes rapides');
    for (const p of PERIODES_RAPIDES_DEFAUT) {
        if (p.id === 'depuis_derniere_visite' && !options.derniereVisite) {
            continue;
        }
        const estActif = options.actif === p.id;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = estActif ? 'gk-periode-opt is-active' : 'gk-periode-opt';
        btn.setAttribute('role', 'option');
        btn.setAttribute('aria-selected', estActif ? 'true' : 'false');
        btn.setAttribute('data-gk-periode-id', p.id);
        btn.textContent = p.libelle;
        btn.addEventListener('click', () => {
            const plage = resoudrePlagePeriode(p.id, {
                maintenant: options.maintenant,
                derniereVisite: options.derniereVisite,
            });
            if (plage) {
                options.onChoisirPeriode?.(plage);
            }
        });
        liste.appendChild(btn);
    }
    racine.appendChild(liste);
    const tiroirWrap = doc.createElement('div');
    tiroirWrap.className = 'gk-periode-manuel-wrap';
    tiroirWrap.setAttribute('data-gk-element', 'tiroir-periode');
    const decl = doc.createElement('button');
    decl.type = 'button';
    decl.className = 'gk-btn gk-periode-trigger';
    decl.setAttribute('aria-expanded', options.tiroirOuvert ? 'true' : 'false');
    decl.setAttribute('aria-controls', tiroirId);
    const lblDecl = doc.createElement('span');
    lblDecl.textContent = options.libelleManuel?.trim() || 'Période manuelle...';
    const chev = doc.createElement('span');
    chev.className = 'gk-chev-rot';
    chev.setAttribute('aria-hidden', 'true');
    chev.textContent = INVARIANTS_UNIVERSELS.chevronUniqueMenu;
    decl.appendChild(lblDecl);
    decl.appendChild(chev);
    const tiroir = doc.createElement('div');
    tiroir.id = tiroirId;
    tiroir.className = 'gk-periode-tiroir';
    tiroir.hidden = !options.tiroirOuvert;
    const champDebut = doc.createElement('label');
    champDebut.className = 'gk-periode-champ';
    const lblDebut = doc.createElement('span');
    lblDebut.textContent = 'Du';
    const inpDebut = doc.createElement('input');
    inpDebut.type = 'date';
    inpDebut.className = 'gk-periode-input';
    inpDebut.value = options.dateDebut ?? '';
    champDebut.appendChild(lblDebut);
    champDebut.appendChild(inpDebut);
    const champFin = doc.createElement('label');
    champFin.className = 'gk-periode-champ';
    const lblFin = doc.createElement('span');
    lblFin.textContent = 'Au';
    const inpFin = doc.createElement('input');
    inpFin.type = 'date';
    inpFin.className = 'gk-periode-input';
    inpFin.value = options.dateFin ?? '';
    champFin.appendChild(lblFin);
    champFin.appendChild(inpFin);
    const msgErr = doc.createElement('div');
    msgErr.className = 'gk-periode-err';
    msgErr.setAttribute('role', 'alert');
    msgErr.hidden = true;
    const btnAppliquer = doc.createElement('button');
    btnAppliquer.type = 'button';
    btnAppliquer.className = 'gk-btn';
    btnAppliquer.textContent = 'Appliquer la plage';
    btnAppliquer.addEventListener('click', () => {
        const d1 = parserDateIsoLocaleGk(inpDebut.value);
        const d2 = parserDateIsoLocaleGk(inpFin.value);
        if (!d1 || !d2) {
            msgErr.textContent = 'Veuillez renseigner une date de début et une date de fin valides.';
            msgErr.hidden = false;
            return;
        }
        if (d1.getTime() > d2.getTime()) {
            msgErr.textContent = 'La date de fin doit être postérieure ou égale à la date de début.';
            msgErr.hidden = false;
            return;
        }
        msgErr.hidden = true;
        msgErr.textContent = '';
        options.onChoisirPeriode?.({
            id: 'manuelle',
            libelle: `Du ${inpDebut.value} au ${inpFin.value}`,
            debut: debutJourLocalGk(d1),
            fin: finJourLocalGk(d2),
        });
    });
    decl.addEventListener('click', () => {
        const ouvert = tiroir.hidden;
        tiroir.hidden = !ouvert;
        decl.setAttribute('aria-expanded', ouvert ? 'true' : 'false');
    });
    tiroir.appendChild(champDebut);
    tiroir.appendChild(champFin);
    tiroir.appendChild(msgErr);
    tiroir.appendChild(btnAppliquer);
    tiroirWrap.appendChild(decl);
    tiroirWrap.appendChild(tiroir);
    racine.appendChild(tiroirWrap);
    return racine;
}

/** Fabrique un sélecteur segmenté accessible (remplace les copies locales de choixSegmente). */
function creerChoixSegmente(doc, options) {
    const groupe = doc.createElement('div');
    groupe.className = 'gk-seg';
    groupe.setAttribute('role', 'group');
    groupe.setAttribute('data-gk-element', 'choix-segmente');
    if (options.libelleAria) {
        groupe.setAttribute('aria-label', options.libelleAria);
    }
    for (const opt of options.options) {
        const actif = opt.id === options.actifId;
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = actif ? 'gk-seg-btn is-active' : 'gk-seg-btn';
        btn.setAttribute('aria-pressed', actif ? 'true' : 'false');
        btn.setAttribute('data-gk-seg-id', opt.id);
        if (opt.desactive) {
            btn.disabled = true;
        }
        btn.textContent = opt.libelle;
        btn.addEventListener('click', () => opt.onChoisir?.());
        groupe.appendChild(btn);
    }
    return groupe;
}
/** Fabrique un toast annulable conforme WCAG 4.1.3 (role=status polite ou role=alert assertive). */
function creerToastAnnulable(doc, options) {
    const estErr = options.ton === 'err';
    const toast = doc.createElement('div');
    toast.className = estErr ? 'gk-toast is-err' : 'gk-toast';
    toast.setAttribute('data-gk-element', 'toast');
    toast.setAttribute('role', estErr ? 'alert' : 'status');
    toast.setAttribute('aria-live', estErr ? 'assertive' : 'polite');
    toast.setAttribute('aria-atomic', 'true');
    toast.hidden = options.visible === false;
    if (estErr) {
        toast.appendChild(creerIconeEtatSvg(doc, 'losange_croix', 'err'));
    }
    const msg = doc.createElement('span');
    msg.className = 'gk-toast-msg';
    msg.textContent = options.message;
    toast.appendChild(msg);
    if (options.libelleAction) {
        const act = doc.createElement('button');
        act.type = 'button';
        act.className = 'gk-btn';
        act.textContent = options.libelleAction;
        act.addEventListener('click', () => options.onAction?.());
        toast.appendChild(act);
    }
    const close = doc.createElement('button');
    close.type = 'button';
    close.className = 'gk-toast-close';
    close.setAttribute('aria-label', 'Fermer la notification');
    close.textContent = '×';
    close.addEventListener('click', () => {
        toast.hidden = true;
        options.onFermer?.();
    });
    toast.appendChild(close);
    return toast;
}
/** Fabrique un état vide guidé en étapes numérotées + action claire vers le déblocage. */
function creerEtatVideGuide(doc, options) {
    const bloc = doc.createElement('section');
    bloc.className = 'gk-vide';
    bloc.setAttribute('data-gk-element', 'etat-vide');
    const titre = doc.createElement('strong');
    titre.className = 'gk-vide-titre';
    titre.textContent = options.titre;
    bloc.appendChild(titre);
    if (options.etapes.length > 0) {
        const liste = doc.createElement('ol');
        liste.className = 'gk-vide-etapes';
        for (const etape of options.etapes) {
            const li = doc.createElement('li');
            li.textContent = etape;
            liste.appendChild(li);
        }
        bloc.appendChild(liste);
    }
    if (options.libelleAction) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'gk-btn';
        btn.textContent = options.libelleAction;
        btn.addEventListener('click', () => options.onAction?.());
        bloc.appendChild(btn);
    }
    return bloc;
}
/** Fabrique un accordéon natif (<details>/<summary>) thématisé sans style inline. */
function creerAccordeon(doc, options) {
    const details = doc.createElement('details');
    details.className = 'gk-accordeon';
    details.setAttribute('data-gk-element', 'accordeon');
    if (options.id) {
        details.id = options.id;
    }
    if (options.ouvert) {
        details.open = true;
    }
    const summary = doc.createElement('summary');
    summary.className = 'gk-accordeon-head';
    const titre = doc.createElement('span');
    titre.textContent = options.titre;
    summary.appendChild(titre);
    if (options.badge && options.badge.trim().length > 0) {
        const badge = doc.createElement('span');
        badge.className = 'gk-compteur';
        badge.textContent = options.badge.trim();
        summary.appendChild(badge);
    }
    details.appendChild(summary);
    const corps = doc.createElement('div');
    corps.className = 'gk-accordeon-body';
    if (typeof options.contenu === 'string') {
        corps.textContent = options.contenu;
    }
    else {
        corps.appendChild(options.contenu);
    }
    details.appendChild(corps);
    return details;
}

const REGEX_UUID_GK = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const REGEX_COMPTEUR_ZERO_GK = /\(\s*0\s*\)/;
const CHEVRONS_OBSERVES_GK = ['⌄', '▾', '▼'];
function decrireElementGk(el) {
    const tag = el.tagName.toLowerCase();
    const id = el.id ? `#${el.id}` : '';
    const roleGk = el.getAttribute('data-gk-element');
    const texte = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 42);
    return `${tag}${id}${roleGk ? `[data-gk-element="${roleGk}"]` : ''}${texte ? ` (« ${texte} »)` : ''}`;
}
function estVisibleGk(el) {
    const win = el.ownerDocument?.defaultView;
    let courant = el;
    while (courant) {
        if (courant.hasAttribute('hidden') || courant.getAttribute('aria-hidden') === 'true') {
            return false;
        }
        if (win && courant.isConnected && typeof win.getComputedStyle === 'function') {
            const style = win.getComputedStyle(courant);
            if (style.display === 'none' || style.visibility === 'hidden') {
                return false;
            }
        }
        courant = courant.parentElement;
    }
    return true;
}
function texteVisibleGk(el) {
    const parts = [];
    for (const noeud of Array.from(el.childNodes)) {
        if (noeud.nodeType === 3) {
            parts.push(noeud.textContent ?? '');
        }
        else if (noeud.nodeType === 1) {
            const enfant = noeud;
            if (estVisibleGk(enfant)) {
                parts.push(texteVisibleGk(enfant));
            }
        }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
}
function trouverParIdDansZoneGk(zone, id) {
    for (const el of Array.from(zone.querySelectorAll('[id]'))) {
        if (el.id === id) {
            return el;
        }
    }
    return zone.ownerDocument.getElementById(id);
}
function aPreuvePourBoutonGk(btn, zone) {
    if ((btn.getAttribute('data-gk-lien-controle') ?? '').trim().length > 0) {
        return true;
    }
    const conteneur = btn.closest('[data-gk-unite]') ?? zone;
    const preuve = Array.from(conteneur.querySelectorAll('[data-gk-preuve]')).some((el) => estVisibleGk(el) && texteVisibleGk(el).length > 0);
    if (preuve) {
        return true;
    }
    return Array.from(conteneur.querySelectorAll('a[data-gk-lien-controle][href]')).some((el) => estVisibleGk(el) && (el.getAttribute('href') ?? '').trim().length > 0);
}
function pousserAnomalieGk(liste, code, regle, message, cible, correctionAttendue) {
    liste.push({ code, gravite: 'bloquant', regle, message, cible, correctionAttendue });
}
function controlerVocabulaireEtEtatsGk(zone, declaration, motsBannis, anomalies) {
    const texteZone = texteVisibleGk(zone);
    for (const mot of motsBannis) {
        const echappe = mot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = /^[a-z0-9]+$/i.test(mot) ? new RegExp(`\\b${echappe}\\b`, 'i') : new RegExp(echappe, 'i');
        if (regex.test(texteZone)) {
            pousserAnomalieGk(anomalies, 'GK-VOC-001', 'Vocabulaire 100 % humain', `Chaîne interdite détectée dans l'interface : « ${mot} ».`, decrireElementGk(zone), `Remplacer « ${mot} » par un libellé métier humain explicite.`);
        }
    }
    if (REGEX_UUID_GK.test(texteZone)) {
        pousserAnomalieGk(anomalies, 'GK-VOC-001', 'Vocabulaire 100 % humain', 'Identifiant technique brut (UUID) exposé dans le texte visible.', decrireElementGk(zone), 'Masquer cet identifiant interne et afficher un titre ou numéro métier lisible.');
    }
    const etatsEnTete = new Set();
    for (const pastille of Array.from(zone.querySelectorAll('[data-gk-element="pastille"], [data-gk-etat]'))) {
        if (!estVisibleGk(pastille)) {
            continue;
        }
        const etat = pastille.getAttribute('data-gk-etat') ?? '';
        const statutLocal = pastille.getAttribute('data-gk-statut-local');
        if (INVARIANTS_UNIVERSELS.interdireCouleurSeule && texteVisibleGk(pastille).length === 0) {
            pousserAnomalieGk(anomalies, 'GK-SIG-003', 'Jamais la couleur seule', "Pastille d'état affichée sans libellé textuel visible.", decrireElementGk(pastille), "Afficher un libellé texte court avec l'icône géométrique via creerPastilleEtat.");
        }
        if (!estEtatUniversel(etat)) {
            pousserAnomalieGk(anomalies, 'GK-VOC-002', 'État reconnu par le socle', `État inconnu du socle universel : « ${etat} ».`, decrireElementGk(pastille), "Utiliser l'un des 7 états universels déclarés dans SOCLE_ETATS.");
            continue;
        }
        if (statutLocal && declaration && !Object.prototype.hasOwnProperty.call(declaration.statutsLocaux, statutLocal)) {
            pousserAnomalieGk(anomalies, 'GK-VOC-002', 'Statut local déclaré', `Statut local « ${statutLocal} » absent de la déclaration métier « ${declaration.nomApplication} ».`, decrireElementGk(pastille), `Déclarer « ${statutLocal} » dans declaration.statutsLocaux ou corriger sa clé.`);
        }
        const def = SOCLE_ETATS[etat];
        for (const fait of def.faitsRequis) {
            const attr = fait === 'motif' ? 'data-gk-motif' : 'data-gk-action-deblocage';
            const val = (pastille.getAttribute(attr) ?? '').trim();
            if (val.length === 0 || pastille.getAttribute('data-gk-incomplet') === 'true') {
                pousserAnomalieGk(anomalies, 'GK-VER-001', 'Fait obligatoire présent pour cet état', `L'état « ${def.libelleDefaut} » est affiché sans le fait requis « ${fait} ».`, decrireElementGk(pastille), `Fournir « ${fait} » dans options.faits de creerPastilleEtat.`);
            }
        }
        if (pastille.closest('[data-gk-zone="en_tete"]')) {
            etatsEnTete.add(etat);
        }
    }
    return etatsEnTete;
}
function controlerBoutonsEtBarresGk(zone, anomalies) {
    const principauxVisibles = [];
    for (const btn of Array.from(zone.querySelectorAll('button'))) {
        if (!estVisibleGk(btn)) {
            continue;
        }
        const famille = btn.getAttribute('data-gk-famille');
        const desactive = btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true';
        const texteBtn = texteVisibleGk(btn);
        if (btn.getAttribute('data-gk-principale') === 'true') {
            principauxVisibles.push(btn);
        }
        const compteurEl = btn.querySelector('.gk-compteur');
        const valeurCompteur = compteurEl ? (compteurEl.textContent ?? '').trim() : '';
        if (INVARIANTS_UNIVERSELS.interdireCompteurZero && (valeurCompteur === '0' || REGEX_COMPTEUR_ZERO_GK.test(texteBtn))) {
            pousserAnomalieGk(anomalies, 'GK-SIG-002', 'Zéro compteur (0) au repos', 'Compteur nul affiché sur un bouton au repos.', decrireElementGk(btn), 'Masquer le compteur tant que sa valeur est égale à 0.');
        }
        if (INVARIANTS_UNIVERSELS.interdireEngagementAveugle && famille === 'engager' && !desactive && !aPreuvePourBoutonGk(btn, zone)) {
            pousserAnomalieGk(anomalies, 'GK-VER-002', "Aucune validation à l'aveugle", "Bouton d'engagement actif sans preuve visible ([data-gk-preuve]) ni lien de contrôle dans son unité.", decrireElementGk(btn), 'Afficher une preuve vérifiable ou désactiver le bouton avec aria-disabled="true" et un motif.');
        }
        if (famille === 'engager' && btn.getAttribute('aria-disabled') === 'true') {
            const idDesc = btn.getAttribute('aria-describedby');
            const descEl = idDesc ? trouverParIdDansZoneGk(zone, idDesc) : null;
            if (!descEl || (descEl.textContent ?? '').trim().length === 0) {
                pousserAnomalieGk(anomalies, 'GK-ACC-001', 'Accessibilité des actions bloquées', "Bouton d'engagement désactivé sans motif accessible (aria-describedby).", decrireElementGk(btn), 'Associer un texte explicatif via aria-describedby (produit automatiquement par creerBoutonAction).');
            }
        }
        const svgs = btn.querySelectorAll('svg');
        if (svgs.length > 1) {
            pousserAnomalieGk(anomalies, 'GK-SIG-005', "Pas de superposition d'icônes SVG", `Le contrôle contient ${svgs.length} icônes SVG simultanées.`, decrireElementGk(btn), 'Conserver une seule icône SVG par bouton.');
        }
        if (texteBtn.length === 0 && !(btn.getAttribute('aria-label') ?? '').trim()) {
            pousserAnomalieGk(anomalies, 'GK-ACC-002', 'Aucun bouton muet', 'Bouton sans texte visible ni aria-label.', decrireElementGk(btn), 'Ajouter un libellé texte visible ou un aria-label explicite.');
        }
    }
    if (principauxVisibles.length > INVARIANTS_UNIVERSELS.maxActionsPrincipalesVisibles) {
        pousserAnomalieGk(anomalies, 'GK-SIG-001', 'Une seule action principale visible', `${principauxVisibles.length} boutons d'action principale visibles simultanément dans la même zone.`, principauxVisibles.map(decrireElementGk).join(', '), "Ne garder qu'une seule action principale (data-gk-principale=\"true\") et passer les autres en secondaire.");
    }
    for (const barre of Array.from(zone.querySelectorAll('[data-gk-element="barre"], [role="toolbar"]'))) {
        if (!estVisibleGk(barre)) {
            continue;
        }
        const chevronsPresents = new Set();
        const libellesVus = new Set();
        for (const btn of Array.from(barre.querySelectorAll('button'))) {
            if (!estVisibleGk(btn) || btn.getAttribute('role') === 'menuitem') {
                continue;
            }
            const txt = (btn.textContent ?? '').trim();
            for (const ch of CHEVRONS_OBSERVES_GK) {
                if (txt.includes(ch)) {
                    chevronsPresents.add(ch);
                }
            }
            const identite = (btn.getAttribute('aria-label') ?? '').trim() || txt;
            const norm = identite.toLowerCase();
            if (norm.length > 0 && libellesVus.has(norm)) {
                pousserAnomalieGk(anomalies, 'GK-SIG-006', "Aucun doublon d'action dans une barre", `Libellé d'action dupliqué dans la même barre : « ${identite} ».`, decrireElementGk(barre), 'Supprimer le doublon ou différencier clairement les deux actions.');
            }
            libellesVus.add(norm);
        }
        const chevronUnique = INVARIANTS_UNIVERSELS.chevronUniqueMenu;
        if (chevronsPresents.size > 1 || (chevronsPresents.size === 1 && !chevronsPresents.has(chevronUnique))) {
            pousserAnomalieGk(anomalies, 'GK-SIG-004', 'Style unique de chevron de menu', `Chevrons non conformes détectés dans la barre : ${Array.from(chevronsPresents).join(', ')}.`, decrireElementGk(barre), `Utiliser exclusivement le chevron « ${chevronUnique} » pour les menus déroulants.`);
        }
    }
}
/** Contrôle le vocabulaire, les états, les boutons et les barres d'une zone DOM. */
function controlerBaseZoneDomGk(zone, declaration, motsBannis, anomalies) {
    const etatsEnTete = controlerVocabulaireEtEtatsGk(zone, declaration, motsBannis, anomalies);
    controlerBoutonsEtBarresGk(zone, anomalies);
    return etatsEnTete;
}

const REGEX_STATUT_ENREGISTRE_GK = /(?:^|[^\p{L}])(?:enregistr[eé]|finalis[eé])(?:$|[^\p{L}])/iu;
/** Contrôle les bandeaux, l'ordre vertical, les menus, la cohérence verticale et la politique CSP. */
function controlerStructureEtCoherenceGk(zone, etatsEnTete, anomalies) {
    for (const bandeau of Array.from(zone.querySelectorAll('[data-gk-element="bandeau"]'))) {
        if (!estVisibleGk(bandeau)) {
            continue;
        }
        const motif = (bandeau.getAttribute('data-gk-motif') ?? '').trim();
        if (motif.length === 0 || bandeau.getAttribute('data-gk-incomplet') === 'true') {
            pousserAnomalieGk(anomalies, 'GK-VER-004', 'Bandeau de blocage complet', 'Bandeau de blocage affiché sans motif explicite.', decrireElementGk(bandeau), 'Fournir un motif non vide à creerBandeauBlocage.');
        }
    }
    let rangMax = -1;
    for (const bloc of Array.from(zone.querySelectorAll('[data-gk-zone]'))) {
        if (!estVisibleGk(bloc)) {
            continue;
        }
        const nom = bloc.getAttribute('data-gk-zone');
        const rang = ORDRE_STRUCTURE_VERTICAL.indexOf(nom);
        if (rang !== -1) {
            if (rang < rangMax) {
                pousserAnomalieGk(anomalies, 'GK-STR-002', 'Ordre vertical comprendre -> contrôler -> valider', `Zone « ${nom} » placée après une zone aval dans le flux vertical.`, decrireElementGk(bloc), "Respecter l'ordre en_tete -> comprendre -> controler -> valider.");
            }
            rangMax = Math.max(rangMax, rang);
        }
    }
    for (const menu of Array.from(zone.querySelectorAll('[data-gk-element="menu"]'))) {
        const porteeMenu = menu.getAttribute('data-gk-portee');
        const trigger = menu.querySelector('button[aria-haspopup], button');
        if (!trigger || trigger.getAttribute('aria-haspopup') !== 'menu' || !trigger.hasAttribute('aria-expanded')) {
            pousserAnomalieGk(anomalies, 'GK-ACC-003', 'Accessibilité des menus déroulants', 'Déclencheur de menu sans aria-haspopup="menu" ou aria-expanded.', decrireElementGk(menu), 'Construire le menu avec creerMenuVariantes.');
        }
        const porteesItems = new Set();
        for (const item of Array.from(menu.querySelectorAll('[role="menuitem"]'))) {
            const p = item.getAttribute('data-gk-portee');
            if (p) {
                porteesItems.add(p);
            }
        }
        if (porteesItems.size > 1 || (porteeMenu && porteesItems.size === 1 && !porteesItems.has(porteeMenu))) {
            pousserAnomalieGk(anomalies, 'GK-STR-001', 'Un menu regroupe des variantes de même portée', `Le menu mélange plusieurs portées : ${Array.from(porteesItems).join(', ')}.`, decrireElementGk(menu), 'Séparer les actions de portées différentes et réserver le menu aux variantes de même portée.');
        }
    }
    for (const tiroir of Array.from(zone.querySelectorAll('[data-gk-element="tiroir-periode"]'))) {
        const decl = tiroir.querySelector('button');
        const txtDecl = decl ? (decl.textContent ?? '') : '';
        const manqueAria = !decl || !decl.hasAttribute('aria-expanded');
        const manqueChevron = !txtDecl.includes(INVARIANTS_UNIVERSELS.chevronUniqueMenu);
        if (manqueAria || manqueChevron) {
            pousserAnomalieGk(anomalies, 'GK-ACC-004', 'Tiroir calendrier accessible avec chevron unique', 'Le déclencheur du tiroir période doit porter aria-expanded et le chevron unique « ▾ ».', decrireElementGk(tiroir), 'Construire le sélecteur de période avec creerSelecteurPeriode.');
        }
    }
    const zoneValider = zone.querySelector('[data-gk-zone="valider"]');
    if (zoneValider && estVisibleGk(zoneValider) && (etatsEnTete.has('non_demarre') || etatsEnTete.has('bloque'))) {
        const txtPied = texteVisibleGk(zoneValider);
        const engagementActifPied = Array.from(zoneValider.querySelectorAll('button[data-gk-famille="engager"]')).some((b) => estVisibleGk(b) && !b.hasAttribute('disabled') && b.getAttribute('aria-disabled') !== 'true');
        if (REGEX_STATUT_ENREGISTRE_GK.test(txtPied) || engagementActifPied) {
            pousserAnomalieGk(anomalies, 'GK-VER-003', 'Cohérence verticale haut/bas de page', "Contradiction entre l'en-tête (non démarré ou bloqué) et la zone de validation en bas de page.", decrireElementGk(zoneValider), "Aligner la zone de validation sur l'état réel (masquer ou désactiver avec motif).");
        }
    }
    const elementsStyle = [
        ...(zone.hasAttribute('style') ? [zone] : []),
        ...Array.from(zone.querySelectorAll('[style]')),
    ];
    for (const el of elementsStyle) {
        if (estVisibleGk(el)) {
            pousserAnomalieGk(anomalies, 'GK-CSP-001', 'Politique CSP stricte sans style inline', 'Attribut HTML style="..." détecté dans la zone contrôlée.', decrireElementGk(el), "Supprimer l'attribut style et utiliser les classes CSS ou attributs data-gk-* de grammaire-kit.");
        }
    }
}

/** Formate un rapport de conformité en texte court exploitable par un humain ou un agent IA. */
function formaterRapportTexte(rapport) {
    const verdict = rapport.conforme ? 'CONFORME' : 'BLOQUE';
    const meta = `mode=${rapport.mode}, grammaire=${rapport.grammaire ?? 'aucune'}`;
    const stats = `zones=${rapport.couverture.zonesControlees}/${rapport.couverture.totalZones}, anomalies=${rapport.anomalies.length}`;
    const entete = `[grammaire-kit] ${verdict} (${meta}, ${stats})`;
    if (rapport.anomalies.length === 0) {
        return entete;
    }
    const lignes = rapport.anomalies.map((a, idx) => `${idx + 1}. [${a.code}] ${a.message} | Cible: ${a.cible} | Correction: ${a.correctionAttendue}`);
    return `${entete}\n${lignes.join('\n')}`;
}
/** Contrôle statiquement une déclaration métier au format RapportConformite. */
function controlerDeclaration(declaration) {
    const res = validerDeclarationMetier(declaration);
    const anomalies = res.erreurs.map((err) => ({
        code: 'GK-VOC-002',
        gravite: 'bloquant',
        regle: 'Déclaration métier valide',
        message: err,
        cible: `declaration:${declaration?.identifiant ?? 'inconnue'}`,
        correctionAttendue: 'Corriger les statuts ou champs obligatoires de la déclaration métier.',
    }));
    const base = {
        conforme: anomalies.length === 0,
        mode: 'strict',
        grammaire: null,
        couverture: { zonesControlees: 1, totalZones: 1 },
        anomalies,
    };
    return { ...base, resumeTexte: formaterRapportTexte(base) };
}
/** Contrôle un écran DOM complet (mode strict) ou par zones marquées [data-gk-conforme="true"] (mode progressif). */
function controlerEcran(racine, options = {}) {
    const mode = options.mode ?? 'strict';
    const grammaire = racine.getAttribute('data-grammaire') ??
        racine.closest('[data-grammaire]')?.getAttribute('data-grammaire') ??
        null;
    const anomalies = [];
    const motsBannis = [
        ...MOTS_BANNIS_DEFAUT,
        ...(options.declaration?.motsBannisSup ?? []),
        ...(options.motsBannisSup ?? []),
    ];
    let zones = [];
    let totalZones = 1;
    if (mode === 'progressif') {
        const marquees = Array.from(racine.querySelectorAll('[data-gk-conforme="true"]'));
        if (racine.getAttribute('data-gk-conforme') === 'true') {
            marquees.unshift(racine);
        }
        const enfantsSections = Array.from(racine.querySelectorAll('[data-gk-zone], section, main'));
        totalZones = Math.max(marquees.length, enfantsSections.length, 1);
        zones = marquees;
        if (zones.length === 0) {
            pousserAnomalieGk(anomalies, 'GK-COV-001', 'Couverture non nulle en mode progressif', 'Aucune zone marquée data-gk-conforme="true" trouvée en mode progressif.', decrireElementGk(racine), 'Marquer au moins une zone migrée avec data-gk-conforme="true" ou utiliser le mode strict.');
        }
    }
    else {
        zones = [racine];
    }
    for (const zone of zones) {
        const etatsEnTete = controlerBaseZoneDomGk(zone, options.declaration, motsBannis, anomalies);
        controlerStructureEtCoherenceGk(zone, etatsEnTete, anomalies);
    }
    const base = {
        conforme: anomalies.length === 0,
        mode,
        grammaire,
        couverture: { zonesControlees: zones.length, totalZones },
        anomalies,
    };
    return { ...base, resumeTexte: formaterRapportTexte(base) };
}

/** Base CSS CSP stricte de @guthubrx/grammaire-kit (tokens, pastilles, boutons, menus, bandeaux). */
const CSS_GRAMMAIRE_BASE = `
/* @guthubrx/grammaire-kit - CSS strict CSP, variables heritees de @guthubrx/theme-kit */
[data-grammaire] {
  --gk-radius: 4px;
  --gk-gap: 8px;
  --gk-pad-x: 10px;
  --gk-pad-y: 5px;
  --gk-btn-h: 30px;
  --gk-font-size: 12.5px;
  --gk-surface: var(--panel, #1a1a1a);
  --gk-surface-2: var(--sub, #262626);
  --gk-ink: var(--text, #f2f2f2);
  --gk-ink-2: var(--text-2, #c9c9c9);
  --gk-muted: var(--muted, #9a9a9a);
  --gk-border: var(--border, #2e2e2e);
  --gk-border-strong: var(--border-strong, #414141);
  color: var(--gk-ink);
}

/* Grammaire Atelier (dense, angles nets) */
[data-grammaire="atelier"],
[data-gk-densite="compacte"] {
  --gk-gap: 6px;
  --gk-pad-x: 9px;
  --gk-pad-y: 4px;
  --gk-btn-h: 28px;
  --gk-font-size: 12px;
}

/* Grammaire Lecture calme (aeree, angles doux) */
[data-grammaire="lecture"],
[data-gk-densite="aeree"] {
  --gk-gap: 12px;
  --gk-pad-x: 13px;
  --gk-pad-y: 7px;
  --gk-btn-h: 34px;
  --gk-font-size: 13.5px;
}

[data-gk-angles="net"] { --gk-radius: 4px; }
[data-gk-angles="doux"] { --gk-radius: 9px; }

/* Pastille d'etat semantique (forme + texte, jamais couleur seule) */
.gk-pastille {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px var(--gk-pad-x);
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface-2);
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  font-weight: 600;
  line-height: 1.3;
  vertical-align: middle;
}

.gk-pastille[data-pill-tone="accent"] {
  border-color: var(--accent-border, rgba(37, 125, 225, 0.45));
  background: var(--accent-soft, rgba(37, 125, 225, 0.14));
  color: var(--accent, #5aa4ff);
}
.gk-pastille[data-pill-tone="warn"] {
  border-color: var(--warn-border, rgba(217, 155, 38, 0.45));
  background: var(--warn-soft, rgba(217, 155, 38, 0.14));
  color: var(--warn, #e3b341);
}
.gk-pastille[data-pill-tone="err"] {
  border-color: var(--err-border, rgba(224, 82, 82, 0.48));
  background: var(--err-soft, rgba(224, 82, 82, 0.14));
  color: var(--err, #f07171);
}
.gk-pastille[data-pill-tone="ok"] {
  border-color: var(--ok-border, rgba(58, 173, 108, 0.45));
  background: var(--ok-soft, rgba(58, 173, 108, 0.14));
  color: var(--ok, #4dc482);
}

.gk-pastille[data-gk-incomplet="true"] {
  border-style: dashed;
  border-color: var(--err, #f07171);
}

.gk-ico {
  width: 15px;
  height: 15px;
  flex: 0 0 15px;
  display: inline-block;
}

.gk-motif {
  font-weight: 400;
  color: var(--gk-ink-2);
  font-size: 0.92em;
}
[data-gk-motif-mode="sous_titre"] .gk-pastille {
  flex-wrap: wrap;
}
[data-gk-motif-mode="sous_titre"] .gk-motif {
  flex-basis: 100%;
  padding-left: 21px;
}

/* Boutons d'action et barre par portee */
.gk-barre {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--gk-gap);
}
.gk-sep {
  width: 1px;
  height: 18px;
  background: var(--gk-border-strong);
  margin: 0 2px;
}
.gk-action-wrap {
  display: inline-flex;
  flex-direction: column;
  gap: 3px;
}
.gk-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: var(--gk-btn-h);
  padding: 0 var(--gk-pad-x);
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface-2);
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  font-weight: 600;
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.gk-btn:hover {
  border-color: var(--accent, #1f72d4);
}
.gk-btn[data-gk-principale="true"] {
  background: var(--accent, #1f72d4);
  border-color: var(--accent, #1f72d4);
  color: var(--accent-ink, #ffffff);
}
.gk-btn[data-gk-risque="irreversible"]:not([data-gk-principale="true"]) {
  border-color: var(--err-border, rgba(224, 82, 82, 0.48));
  color: var(--err, #f07171);
}
.gk-btn[aria-disabled="true"] {
  opacity: 0.62;
  cursor: not-allowed;
  border-style: dashed;
}
.gk-btn-raison {
  font-size: 11px;
  color: var(--warn, #e3b341);
  max-width: 320px;
}
.gk-compteur {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  padding: 0 5px;
  border-radius: var(--gk-radius);
  background: var(--gk-surface);
  border: 1px solid var(--gk-border-strong);
  color: var(--gk-ink);
  font-size: 11px;
  font-family: var(--font-mono, monospace);
}
.gk-btn[data-gk-principale="true"] .gk-compteur {
  background: var(--gk-surface);
  border-color: transparent;
  color: var(--gk-ink);
}

/* Menu de variantes de meme portee */
.gk-menu-wrap {
  position: relative;
  display: inline-flex;
}
.gk-menu-panel {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 40;
  min-width: 190px;
  padding: 4px;
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.28);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.gk-menu-panel[hidden] { display: none; }
.gk-menu-item {
  width: 100%;
  text-align: left;
  padding: 6px 9px;
  border: 0;
  border-radius: calc(var(--gk-radius) - 1px);
  background: transparent;
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  cursor: pointer;
}
.gk-menu-item:hover,
.gk-menu-item:focus-visible {
  background: var(--sub-hover, rgba(255, 255, 255, 0.08));
  outline: none;
}

/* Bandeau de blocage ou prerequis manquant */
.gk-bandeau {
  display: flex;
  flex-direction: column;
  gap: var(--gk-gap);
  padding: calc(var(--gk-pad-y) * 2) calc(var(--gk-pad-x) * 1.2);
  border-radius: var(--gk-radius);
  border: 1px solid var(--warn-border, rgba(217, 155, 38, 0.45));
  background: var(--warn-soft, rgba(217, 155, 38, 0.1));
}
.gk-bandeau[data-gk-attention="bloquant"] {
  border-color: var(--err-border, rgba(224, 82, 82, 0.48));
  background: var(--err-soft, rgba(224, 82, 82, 0.1));
}
.gk-bandeau-titre { font-weight: 700; font-size: var(--gk-font-size); }
.gk-bandeau-motif { font-size: var(--gk-font-size); color: var(--gk-ink-2); }
.gk-bandeau-etapes { margin: 0; padding-left: 18px; font-size: var(--gk-font-size); color: var(--gk-ink-2); }
.gk-bandeau-pied { display: flex; align-items: center; gap: var(--gk-gap); flex-wrap: wrap; }
.gk-lien-controle { color: var(--accent, #5aa4ff); font-size: var(--gk-font-size); font-weight: 600; }
`.trim();

/** Styles des composants v0.2.0 : filtres a jetons, facettes croisees, periode, segment, toast, vide, accordeon. */
const CSS_GRAMMAIRE_COMPOSANTS = `
/* Barre de filtres a jetons */
.gk-filtres-barre {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--gk-gap);
}
.gk-jetons-liste {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.gk-jeton {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: var(--gk-btn-h);
  padding: 2px 6px 2px var(--gk-pad-x);
  border-radius: var(--gk-radius);
  border: 1px solid var(--accent-border, rgba(37, 125, 225, 0.45));
  background: var(--accent-soft, rgba(37, 125, 225, 0.14));
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  font-weight: 600;
}
.gk-jeton-retrait {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: calc(var(--gk-radius) - 1px);
  background: transparent;
  color: var(--gk-ink-2);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
}
.gk-jeton-retrait:hover,
.gk-jeton-retrait:focus-visible {
  background: var(--sub-hover, rgba(255, 255, 255, 0.12));
  color: var(--gk-ink);
  outline: none;
}
.gk-filtres-reset[hidden] { display: none; }

/* Panneau de facettes croisees (colonnes Finder) */
.gk-facettes-panneau {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
  gap: 10px;
  padding: 10px;
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface);
}
.gk-facette-col {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.gk-facette-titre {
  font-size: 10.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--gk-muted);
  padding: 2px 6px;
}
.gk-facette-liste {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.gk-facette-opt {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: 1px solid transparent;
  border-radius: var(--gk-radius);
  background: transparent;
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  text-align: left;
  cursor: pointer;
}
.gk-facette-opt:hover:not([aria-disabled="true"]),
.gk-facette-opt:focus-visible {
  background: var(--sub-hover, rgba(255, 255, 255, 0.08));
  outline: none;
}
.gk-facette-opt.is-active {
  background: var(--accent-soft, rgba(37, 125, 225, 0.14));
  border-color: var(--accent-border, rgba(37, 125, 225, 0.45));
  font-weight: 600;
}
.gk-facette-opt[aria-disabled="true"] {
  opacity: 0.45;
  cursor: not-allowed;
}
.gk-facette-opt-l {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

/* Selecteur de periode nommee + tiroir calendrier manuel */
.gk-periode {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface);
}
.gk-periode-liste {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.gk-periode-opt {
  height: var(--gk-btn-h);
  padding: 0 var(--gk-pad-x);
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface-2);
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  cursor: pointer;
}
.gk-periode-opt.is-active {
  background: var(--accent-soft, rgba(37, 125, 225, 0.16));
  border-color: var(--accent, #1f72d4);
  font-weight: 600;
}
.gk-periode-manuel-wrap {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.gk-periode-trigger { align-self: flex-start; }
.gk-chev-rot {
  display: inline-block;
  transition: transform 140ms ease;
}
.gk-periode-trigger[aria-expanded="true"] .gk-chev-rot {
  transform: rotate(180deg);
}
.gk-periode-tiroir {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--gk-border);
}
.gk-periode-tiroir[hidden] { display: none; }
.gk-periode-champ {
  display: inline-flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: var(--gk-muted);
}
.gk-periode-input {
  height: var(--gk-btn-h);
  padding: 0 8px;
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface-2);
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
}
.gk-periode-err {
  flex-basis: 100%;
  font-size: 12px;
  font-weight: 600;
  color: var(--err, #f07171);
}
.gk-periode-err[hidden] { display: none; }

/* Choix segmente */
.gk-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface-2);
  gap: 2px;
}
.gk-seg-btn {
  height: calc(var(--gk-btn-h) - 4px);
  padding: 0 var(--gk-pad-x);
  border: 0;
  border-radius: calc(var(--gk-radius) - 1px);
  background: transparent;
  color: var(--gk-ink-2);
  font-size: var(--gk-font-size);
  font-weight: 600;
  cursor: pointer;
}
.gk-seg-btn.is-active {
  background: var(--gk-surface);
  color: var(--gk-ink);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
}
.gk-seg-btn:disabled { opacity: 0.45; cursor: not-allowed; }

/* Toast annulable WCAG 4.1.3 */
.gk-toast {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface);
  color: var(--gk-ink);
  font-size: var(--gk-font-size);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.28);
}
.gk-toast[hidden] { display: none; }
.gk-toast.is-err {
  border-color: var(--err-border, rgba(224, 82, 82, 0.48));
  background: var(--err-soft, rgba(224, 82, 82, 0.14));
}
.gk-toast-close {
  border: 0;
  background: transparent;
  color: var(--gk-ink-2);
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  padding: 2px 5px;
  border-radius: var(--gk-radius);
}
.gk-toast-close:hover { background: var(--sub-hover, rgba(255, 255, 255, 0.1)); }

/* Etat vide guide */
.gk-vide {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 16px;
  border-radius: var(--gk-radius);
  border: 1px dashed var(--gk-border-strong);
  background: var(--gk-surface);
}
.gk-vide-titre { font-size: calc(var(--gk-font-size) + 1px); color: var(--gk-ink); }
.gk-vide-etapes { margin: 0; padding-left: 18px; color: var(--gk-ink-2); font-size: var(--gk-font-size); }

/* Accordeon natif */
.gk-accordeon {
  border-radius: var(--gk-radius);
  border: 1px solid var(--gk-border-strong);
  background: var(--gk-surface);
}
.gk-accordeon-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  font-size: var(--gk-font-size);
  font-weight: 600;
  cursor: pointer;
  list-style: none;
}
.gk-accordeon-head::-webkit-details-marker { display: none; }
.gk-accordeon-body {
  padding: 0 12px 10px;
  color: var(--gk-ink-2);
  font-size: var(--gk-font-size);
}

/* Respect accessibilite WCAG / EAA 2025 */
@media (prefers-reduced-motion: reduce) {
  .gk-btn,
  .gk-chev-rot { transition: none; }
}
`.trim();
/** Génère la feuille CSS CSP stricte (zéro style inline) consommant les variables de @guthubrx/theme-kit. */
function genererCssGrammaire() {
    return `${CSS_GRAMMAIRE_BASE}\n\n${CSS_GRAMMAIRE_COMPOSANTS}`;
}

  globalObj.GrammaireKit = { INVARIANTS_UNIVERSELS, ORDRE_STRUCTURE_VERTICAL, FAMILLES_ACTIONS, PORTEES_ACTIONS, NIVEAUX_ATTENTION, MOTS_BANNIS_DEFAUT, SOCLE_ETATS, ETATS_CYCLE_VIE, estEtatUniversel, validerDeclarationMetier, resoudreEtat, resoudreEtatEffectif, verifierFaitsEtat, verifierEngagement, transitionsAutorisees, transitionEstAutorisee, GRAMMAIRE_ATELIER, GRAMMAIRE_LECTURE, validerDeclinaisonGrammaire, creerRegistreGrammaires, appliquerGrammaire, creerIconeEtatSvg, creerPastilleEtat, creerBoutonAction, creerMenuVariantes, creerBandeauBlocage, creerBarreActions, creerJetonFiltre, creerBarreFiltres, creerPanneauFacettes, PERIODES_RAPIDES_DEFAUT, resoudrePlagePeriode, creerSelecteurPeriode, creerChoixSegmente, creerToastAnnulable, creerEtatVideGuide, creerAccordeon, decrireElementGk, estVisibleGk, texteVisibleGk, pousserAnomalieGk, controlerBaseZoneDomGk, controlerStructureEtCoherenceGk, formaterRapportTexte, controlerDeclaration, controlerEcran, CSS_GRAMMAIRE_BASE, genererCssGrammaire };
})(typeof globalThis !== "undefined" ? globalThis : window);
