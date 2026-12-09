/* @guthubrx/incident-kit - bundle navigateur IIFE (zero style inline, CSP strict) */
(function (globalObj) {
  'use strict';

const MASQUE_SECRET = '[masque]';
const SOCLE_CLES_SECRETES = [
    'pass',
    'mdp',
    'motdepasse',
    'token',
    'secret',
    'credential',
    'authorization',
    'bearer',
    'api_key',
    'apikey',
    'api-key',
    'refresh',
    'cookie',
    'session',
    'iban',
];
const CACHE_REGEX = new Map();
const MAX_CACHE_REGEX = 32;
function echappeRegex(texte) {
    return texte.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function obtenirRegex(motsSup = []) {
    const propres = motsSup.map((m) => m.trim().toLowerCase()).filter((m) => m.length >= 2);
    propres.sort();
    const cleCache = propres.join('\u0000');
    const existant = CACHE_REGEX.get(cleCache);
    if (existant)
        return existant;
    const tous = Array.from(new Set([...SOCLE_CLES_SECRETES, ...propres]));
    const motsTexte = Array.from(new Set([...tous, 'password']));
    const entree = {
        reCles: new RegExp(`(${tous.map(echappeRegex).join('|')})`, 'i'),
        rePaires: new RegExp(`(["']?(?:${motsTexte.map(echappeRegex).join('|')})["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;&"']+)`, 'gi'),
    };
    if (CACHE_REGEX.size >= MAX_CACHE_REGEX) {
        const premiere = CACHE_REGEX.keys().next().value;
        if (premiere !== undefined)
            CACHE_REGEX.delete(premiere);
    }
    CACHE_REGEX.set(cleCache, entree);
    return entree;
}
function masquerInterne(valeur, regex, vus, profondeur) {
    if (valeur === null || valeur === undefined)
        return valeur;
    if (typeof valeur !== 'object')
        return valeur;
    if (profondeur > 8)
        return MASQUE_SECRET;
    if (vus.has(valeur))
        return '[cycle]';
    vus.add(valeur);
    if (Array.isArray(valeur)) {
        return valeur.map((v) => masquerInterne(v, regex, vus, profondeur + 1));
    }
    const sortie = {};
    for (const [cle, val] of Object.entries(valeur)) {
        sortie[cle] = regex.test(cle) ? MASQUE_SECRET : masquerInterne(val, regex, vus, profondeur + 1);
    }
    return sortie;
}
function masquerSecrets(valeur, motsClesSup = []) {
    return masquerInterne(valeur, obtenirRegex(motsClesSup).reCles, new WeakSet(), 0);
}
function masquerTexteSecrets(texte, motsClesSup = []) {
    const { rePaires } = obtenirRegex(motsClesSup);
    rePaires.lastIndex = 0;
    return texte
        .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${MASQUE_SECRET}`)
        .replace(rePaires, `$1${MASQUE_SECRET}`);
}
function serialiserBorneSecrets(valeur, motsClesSup = [], maxCaracteres = 640) {
    if (typeof valeur === 'string')
        return valeur.slice(0, maxCaracteres);
    if (valeur instanceof Error)
        return `${valeur.name}: ${valeur.message}`.slice(0, maxCaracteres);
    if (valeur === null || typeof valeur !== 'object')
        return String(valeur).slice(0, maxCaracteres);
    const { reCles } = obtenirRegex(motsClesSup);
    const vus = new WeakSet();
    let taille = 0;
    const morceaux = [];
    const pousser = (s) => {
        if (taille >= maxCaracteres)
            return false;
        const reste = maxCaracteres - taille;
        const bloc = s.length > reste ? s.slice(0, reste) : s;
        morceaux.push(bloc);
        taille += bloc.length;
        return taille < maxCaracteres;
    };
    const visiter = (val, profondeur) => {
        if (taille >= maxCaracteres)
            return;
        if (val === null || val === undefined) {
            pousser(String(val));
            return;
        }
        if (typeof val === 'string') {
            pousser(JSON.stringify(val.slice(0, Math.max(32, maxCaracteres - taille))));
            return;
        }
        if (typeof val !== 'object') {
            pousser(String(val));
            return;
        }
        if (profondeur >= 4) {
            pousser('"[...]"');
            return;
        }
        if (vus.has(val)) {
            pousser('"[cycle]"');
            return;
        }
        vus.add(val);
        if (Array.isArray(val)) {
            if (!pousser('['))
                return;
            const limite = Math.min(val.length, 20);
            for (let i = 0; i < limite; i++) {
                if (taille >= maxCaracteres)
                    break;
                if (i > 0 && !pousser(','))
                    break;
                visiter(val[i], profondeur + 1);
            }
            if (val.length > limite)
                pousser(',"..."');
            pousser(']');
            return;
        }
        if (!pousser('{'))
            return;
        const entries = Object.entries(val);
        const limite = Math.min(entries.length, 25);
        for (let i = 0; i < limite; i++) {
            if (taille >= maxCaracteres)
                break;
            const [k, v] = entries[i];
            if (i > 0 && !pousser(','))
                break;
            if (!pousser(`${JSON.stringify(k)}:`))
                break;
            if (reCles.test(k)) {
                pousser(JSON.stringify(MASQUE_SECRET));
            }
            else {
                visiter(v, profondeur + 1);
            }
        }
        if (entries.length > limite)
            pousser(',"..."');
        pousser('}');
    };
    visiter(valeur, 0);
    return morceaux.join('');
}
function tronquerTexteIncident(texte, max = 1600) {
    return texte.length > max ? `${texte.slice(0, max)}...[+${texte.length - max}]` : texte;
}

function tamponCirculaire(capacite) {
    const buf = [];
    return {
        ajouter(val) {
            buf.push(val);
            if (buf.length > capacite)
                buf.shift();
        },
        lister() {
            return buf.slice();
        },
    };
}
function cheminSansParametres(url) {
    try {
        const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
        return new URL(url, base).pathname;
    }
    catch {
        return String(url).split('?')[0];
    }
}
function creerCollecteurContexte(options = {}) {
    const logs = tamponCirculaire(options.capaciteConsole ?? 60);
    const erreurs = tamponCirculaire(30);
    const reseau = tamponCirculaire(options.capaciteReseau ?? 40);
    const actions = tamponCirculaire(options.capaciteActions ?? 40);
    let actif = false;
    const originaux = {};
    function mots() {
        return options.motsClesSup ? options.motsClesSup() : [];
    }
    function serialiser(arg) {
        return serialiserBorneSecrets(arg, mots(), 640);
    }
    const surErreur = (ev) => {
        erreurs.ajouter({
            message: tronquerTexteIncident(masquerTexteSecrets(ev.message || 'Erreur JS', mots()), 400),
            source: ev.filename ? cheminSansParametres(ev.filename) : undefined,
            t: Date.now(),
        });
    };
    return {
        demarrer() {
            if (actif)
                return;
            actif = true;
            for (const niveau of ['log', 'warn', 'error', 'info']) {
                const fn = console[niveau].bind(console);
                originaux[niveau] = fn;
                console[niveau] = (...args) => {
                    const texte = tronquerTexteIncident(masquerTexteSecrets(args.map(serialiser).join(' '), mots()), 600);
                    logs.ajouter({ niveau, message: texte, t: Date.now() });
                    fn(...args);
                };
            }
            if (typeof window !== 'undefined') {
                window.addEventListener('error', surErreur);
            }
        },
        arreter() {
            if (!actif)
                return;
            actif = false;
            for (const niveau of ['log', 'warn', 'error', 'info']) {
                const fn = originaux[niveau];
                if (fn)
                    console[niveau] = fn;
            }
            if (typeof window !== 'undefined') {
                window.removeEventListener('error', surErreur);
            }
        },
        noterAction(type, libelle) {
            actions.ajouter({
                type: type.slice(0, 32),
                libelle: tronquerTexteIncident(masquerTexteSecrets(libelle, mots()), 140),
                t: Date.now(),
            });
        },
        noterRequete(methode, url, statut, ms) {
            reseau.ajouter({
                methode: methode.toUpperCase(),
                chemin: cheminSansParametres(url),
                statut,
                ms: Math.round(ms),
                t: Date.now(),
            });
        },
        extraire() {
            const hasWin = typeof window !== 'undefined';
            return {
                url: hasWin ? cheminSansParametres(window.location.href) : '/',
                ecran: options.ecranCourant ? options.ecranCourant() : undefined,
                navigateur: typeof navigator !== 'undefined' ? navigator.userAgent : 'inconnu',
                resolution: hasWin ? `${window.innerWidth}x${window.innerHeight}` : '0x0',
                console: logs.lister(),
                erreurs: erreurs.lister(),
                reseau: reseau.lister(),
                filActions: actions.lister(),
            };
        },
    };
}

const TRAIT = { fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
const ICONES_EXTRA_IK = {
    pastille: [
        { balise: 'path', attrs: { d: 'M3 3.5h10a1 1 0 0 1 1 1V10a1 1 0 0 1-1 1H8l-3 2.4V11H3a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z', ...TRAIT } },
        { balise: 'line', attrs: { x1: '8', y1: '5.6', x2: '8', y2: '7.6', ...TRAIT } },
        { balise: 'circle', attrs: { cx: '8', cy: '9.1', r: '0.6', fill: 'currentColor' } },
    ],
    fermer: [
        { balise: 'line', attrs: { x1: '4', y1: '4', x2: '12', y2: '12', ...TRAIT } },
        { balise: 'line', attrs: { x1: '12', y1: '4', x2: '4', y2: '12', ...TRAIT } },
    ],
    plus: [
        { balise: 'line', attrs: { x1: '8', y1: '3.5', x2: '8', y2: '12.5', ...TRAIT } },
        { balise: 'line', attrs: { x1: '3.5', y1: '8', x2: '12.5', y2: '8', ...TRAIT } },
    ],
    // Fenêtre complète : cadre plein, barre de titre et 3 points.
    'capture-fenetre': [
        { balise: 'rect', attrs: { x: '1.8', y: '2.6', width: '12.4', height: '10.8', rx: '1.6', ...TRAIT } },
        { balise: 'line', attrs: { x1: '1.8', y1: '5.8', x2: '14.2', y2: '5.8', ...TRAIT } },
        { balise: 'circle', attrs: { cx: '3.9', cy: '4.2', r: '0.55', fill: 'currentColor' } },
        { balise: 'circle', attrs: { cx: '5.7', cy: '4.2', r: '0.55', fill: 'currentColor' } },
        { balise: 'circle', attrs: { cx: '7.5', cy: '4.2', r: '0.55', fill: 'currentColor' } },
    ],
    // Zone : cadre en pointillés et viseur en croix en bas à droite.
    'capture-zone': [
        { balise: 'rect', attrs: { x: '2', y: '2', width: '10', height: '10', rx: '1', ...TRAIT, 'stroke-dasharray': '2 2' } },
        { balise: 'line', attrs: { x1: '12', y1: '9.2', x2: '12', y2: '14.8', ...TRAIT } },
        { balise: 'line', attrs: { x1: '9.2', y1: '12', x2: '14.8', y2: '12', ...TRAIT } },
    ],
    'outil-flou': [
        { balise: 'rect', attrs: { x: '2.5', y: '2.5', width: '4', height: '4', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '9.5', y: '2.5', width: '4', height: '4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2' } },
        { balise: 'rect', attrs: { x: '2.5', y: '9.5', width: '4', height: '4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2' } },
        { balise: 'rect', attrs: { x: '9.5', y: '9.5', width: '4', height: '4', fill: 'currentColor' } },
    ],
    'outil-cadre': [{ balise: 'rect', attrs: { x: '2.5', y: '3.5', width: '11', height: '9', rx: '1', ...TRAIT } }],
    'outil-fleche': [
        { balise: 'line', attrs: { x1: '3', y1: '13', x2: '13', y2: '3', ...TRAIT } },
        { balise: 'polyline', attrs: { points: '6.5,3 13,3 13,9.5', ...TRAIT } },
    ],
    'outil-texte': [
        { balise: 'polyline', attrs: { points: '3,4.5 3,3 13,3 13,4.5', ...TRAIT } },
        { balise: 'line', attrs: { x1: '8', y1: '3', x2: '8', y2: '13', ...TRAIT } },
        { balise: 'line', attrs: { x1: '6', y1: '13', x2: '10', y2: '13', ...TRAIT } },
    ],
    epingle: [
        { balise: 'path', attrs: { d: 'M6 2.5h4l-.6 4 2 2.2H4.6l2-2.2L6 2.5Z', ...TRAIT } },
        { balise: 'line', attrs: { x1: '8', y1: '8.7', x2: '8', y2: '13.5', ...TRAIT } },
    ],
    piece: [
        { balise: 'path', attrs: { d: 'M11.5 7.2 7.3 11.4a2.2 2.2 0 0 1-3.1-3.1l4.6-4.6a1.5 1.5 0 0 1 2.1 2.1L6.4 10.4', ...TRAIT } },
    ],
    recherche: [
        { balise: 'circle', attrs: { cx: '7', cy: '7', r: '4', ...TRAIT } },
        { balise: 'line', attrs: { x1: '10', y1: '10', x2: '13.5', y2: '13.5', ...TRAIT } },
    ],
    'avant-apres': [
        { balise: 'rect', attrs: { x: '2', y: '3', width: '12', height: '10', rx: '1.2', ...TRAIT } },
        { balise: 'line', attrs: { x1: '8', y1: '3', x2: '8', y2: '13', ...TRAIT } },
        { balise: 'polyline', attrs: { points: '5.5,6.5 4,8 5.5,9.5', ...TRAIT } },
        { balise: 'polyline', attrs: { points: '10.5,6.5 12,8 10.5,9.5', ...TRAIT } },
    ],
    retour: [{ balise: 'polyline', attrs: { points: '9.5,3.5 5,8 9.5,12.5', ...TRAIT } }],
    envoyer: [{ balise: 'path', attrs: { d: 'M2.5 8 13.5 3 10 13.5 8 9 2.5 8Z', ...TRAIT } }],
};

const NS_SVG_IK = 'http://www.w3.org/2000/svg';
let seqMenuIk = 0;
const ICONES_BASE_IK = {
    'cat-bug': [
        { balise: 'rect', attrs: { x: '5', y: '5.2', width: '6', height: '7.4', rx: '3', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M6.2 5.2V4a1.8 1.8 0 0 1 3.6 0v1.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '2.4', y1: '7.4', x2: '4.8', y2: '7.9', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '13.6', y1: '7.4', x2: '11.2', y2: '7.9', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '2.4', y1: '10.6', x2: '4.8', y2: '10', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '13.6', y1: '10.6', x2: '11.2', y2: '10', stroke: 'currentColor', 'stroke-width': '1.4' } },
    ],
    'cat-amelioration': [
        { balise: 'polygon', attrs: { points: '8,1.8 9.6,6.4 14.2,8 9.6,9.6 8,14.2 6.4,9.6 1.8,8 6.4,6.4', fill: 'currentColor' } },
    ],
    'cat-question': [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M6.4 6.2a1.7 1.7 0 1 1 2.7 1.4c-.7.4-1.1.8-1.1 1.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.45' } },
        { balise: 'circle', attrs: { cx: '8', cy: '11.4', r: '0.85', fill: 'currentColor' } },
    ],
    'cat-securite': [
        { balise: 'path', attrs: { d: 'M8 2.2 13 4v4.1c0 3-2.1 5.1-5 6-2.9-.9-5-3-5-6V4l5-1.8Z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '1.3', fill: 'currentColor' } },
    ],
    'prio-basse': [
        { balise: 'rect', attrs: { x: '2.5', y: '10', width: '2.6', height: '3.6', rx: '0.6', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '6.7', y: '6.8', width: '2.6', height: '6.8', rx: '0.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2' } },
        { balise: 'rect', attrs: { x: '10.9', y: '3.2', width: '2.6', height: '10.4', rx: '0.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2' } },
    ],
    'prio-normale': [
        { balise: 'rect', attrs: { x: '2.5', y: '10', width: '2.6', height: '3.6', rx: '0.6', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '6.7', y: '6.8', width: '2.6', height: '6.8', rx: '0.6', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '10.9', y: '3.2', width: '2.6', height: '10.4', rx: '0.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.2' } },
    ],
    'prio-haute': [
        { balise: 'rect', attrs: { x: '2.5', y: '10', width: '2.6', height: '3.6', rx: '0.6', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '6.7', y: '6.8', width: '2.6', height: '6.8', rx: '0.6', fill: 'currentColor' } },
        { balise: 'rect', attrs: { x: '10.9', y: '3.2', width: '2.6', height: '10.4', rx: '0.6', fill: 'currentColor' } },
    ],
    'prio-critique': [
        {
            balise: 'polygon',
            attrs: { points: '8,2.2 14.2,13.2 1.8,13.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linejoin': 'round' },
        },
        { balise: 'line', attrs: { x1: '8', y1: '6.2', x2: '8', y2: '9.5', stroke: 'currentColor', 'stroke-width': '1.55' } },
        { balise: 'circle', attrs: { cx: '8', cy: '11.4', r: '0.85', fill: 'currentColor' } },
    ],
    'st-nouveau': [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '2.1', fill: 'currentColor' } },
    ],
    'st-en_cours': [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M8 2.8A5.2 5.2 0 0 1 13.2 8H8V2.8Z', fill: 'currentColor' } },
    ],
    'st-resolu': [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'polyline', attrs: { points: '5.4,8.2 7.2,10 10.8,6.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
    ],
    'st-ferme': [
        { balise: 'rect', attrs: { x: '3', y: '3', width: '10', height: '10', rx: '2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'line', attrs: { x1: '5.5', y1: '8', x2: '10.5', y2: '8', stroke: 'currentColor', 'stroke-width': '1.6' } },
    ],
    chevron: [
        { balise: 'polyline', attrs: { points: '4.5,6.2 8,9.8 11.5,6.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
    ],
};
const ICONES_IK = { ...ICONES_BASE_IK, ...ICONES_EXTRA_IK };
const OPTIONS_CATEGORIE_IK = [
    { valeur: 'bug', libelle: 'Anomalie', icone: 'cat-bug', teinte: 'err' },
    { valeur: 'amelioration', libelle: 'Amélioration', icone: 'cat-amelioration', teinte: 'accent' },
    { valeur: 'question', libelle: 'Question', icone: 'cat-question', teinte: 'neutre' },
    { valeur: 'securite', libelle: 'Sécurité', icone: 'cat-securite', teinte: 'warn' },
];
const OPTIONS_PRIORITE_IK = [
    { valeur: 'basse', libelle: 'Basse', icone: 'prio-basse', teinte: 'neutre' },
    { valeur: 'normale', libelle: 'Normale', icone: 'prio-normale', teinte: 'accent' },
    { valeur: 'haute', libelle: 'Haute', icone: 'prio-haute', teinte: 'warn' },
    { valeur: 'critique', libelle: 'Critique', icone: 'prio-critique', teinte: 'err' },
];
const OPTIONS_STATUT_IK = [
    { valeur: 'nouveau', libelle: 'Nouveau', icone: 'st-nouveau', teinte: 'accent' },
    { valeur: 'en_cours', libelle: 'En cours', icone: 'st-en_cours', teinte: 'warn' },
    { valeur: 'resolu', libelle: 'Résolu', icone: 'st-resolu', teinte: 'ok' },
    { valeur: 'ferme', libelle: 'Fermé', icone: 'st-ferme', teinte: 'neutre' },
];
function creerIconeIncident(doc, nom, teinte) {
    const svg = doc.createElementNS(NS_SVG_IK, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', teinte ? `ik-ico is-tone-${teinte}` : 'ik-ico');
    for (const f of ICONES_IK[nom]) {
        const el = doc.createElementNS(NS_SVG_IK, f.balise);
        for (const [k, v] of Object.entries(f.attrs))
            el.setAttribute(k, v);
        svg.appendChild(el);
    }
    return svg;
}
function creerBadgeMetaIncident(doc, liste, valeur) {
    const opt = liste.find((o) => o.valeur === valeur) ?? liste[0];
    const pill = doc.createElement('span');
    pill.className = `ik-pill is-tone-${opt.teinte}`;
    pill.appendChild(creerIconeIncident(doc, opt.icone, opt.teinte));
    pill.appendChild(doc.createTextNode(opt.libelle));
    return pill;
}
function bornesAncetreScroll(el) {
    const win = el.ownerDocument.defaultView;
    let top = 0;
    let bottom = win?.innerHeight || 900;
    let cur = el.parentElement;
    while (cur && win) {
        const ov = win.getComputedStyle(cur).overflowY;
        if (ov === 'auto' || ov === 'scroll' || ov === 'hidden') {
            const r = cur.getBoundingClientRect();
            top = Math.max(top, r.top);
            bottom = Math.min(bottom, r.bottom);
            break;
        }
        cur = cur.parentElement;
    }
    return { top, bottom };
}
function creerMenuChoixIncident(doc, config) {
    let courant = config.valeurInitiale;
    let ouvert = false;
    let desactive = false;
    const menuId = `ik-dd-menu-${++seqMenuIk}`;
    const wrap = doc.createElement('div');
    wrap.className = `ik-dd${config.compact ? ' is-compact' : ''}${config.alignerDroite ? ' is-right' : ''}`;
    const trigger = doc.createElement('button');
    trigger.type = 'button';
    trigger.className = 'ik-dd-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', menuId);
    const labelWrap = doc.createElement('span');
    labelWrap.className = 'ik-dd-val';
    const chev = creerIconeIncident(doc, 'chevron');
    chev.setAttribute('class', 'ik-ico ik-dd-chev');
    trigger.appendChild(labelWrap);
    trigger.appendChild(chev);
    const menu = doc.createElement('div');
    menu.id = menuId;
    menu.className = 'ik-dd-menu';
    menu.setAttribute('role', 'listbox');
    menu.setAttribute('aria-label', config.ariaLabel);
    menu.hidden = true;
    const surDocClick = (ev) => {
        if (ouvert && !wrap.contains(ev.target))
            fermer();
    };
    function fermer() {
        if (!ouvert)
            return;
        ouvert = false;
        menu.hidden = true;
        trigger.setAttribute('aria-expanded', 'false');
        wrap.classList.remove('is-open', 'is-up');
        doc.removeEventListener('click', surDocClick);
    }
    function boutonsOptions() {
        return Array.from(menu.querySelectorAll('.ik-dd-opt'));
    }
    function majTrigger() {
        const opt = config.options.find((o) => o.valeur === courant) ?? config.options[0];
        labelWrap.replaceChildren(creerIconeIncident(doc, opt.icone, opt.teinte), doc.createTextNode(opt.libelle));
        trigger.dataset.tone = opt.teinte;
        trigger.setAttribute('aria-label', `${config.ariaLabel} : ${opt.libelle}`);
    }
    function construireOptions() {
        menu.replaceChildren();
        for (const opt of config.options) {
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.tabIndex = -1;
            btn.className = `ik-dd-opt${opt.valeur === courant ? ' is-selected' : ''}`;
            btn.setAttribute('role', 'option');
            btn.setAttribute('aria-selected', opt.valeur === courant ? 'true' : 'false');
            btn.dataset.value = opt.valeur;
            btn.appendChild(creerIconeIncident(doc, opt.icone, opt.teinte));
            const txt = doc.createElement('span');
            txt.textContent = opt.libelle;
            btn.appendChild(txt);
            btn.addEventListener('click', () => {
                const prec = courant;
                courant = opt.valeur;
                majTrigger();
                construireOptions();
                fermer();
                trigger.focus();
                if (prec !== courant)
                    config.surChangement?.(courant, prec);
            });
            menu.appendChild(btn);
        }
    }
    function ouvrir(cible = 'selection') {
        if (desactive || ouvert)
            return;
        ouvert = true;
        construireOptions();
        menu.hidden = false;
        trigger.setAttribute('aria-expanded', 'true');
        wrap.classList.add('is-open');
        doc.addEventListener('click', surDocClick);
        const tRect = trigger.getBoundingClientRect();
        const mRect = menu.getBoundingClientRect();
        const bornes = bornesAncetreScroll(wrap);
        const espaceBas = bornes.bottom - tRect.bottom;
        const espaceHaut = tRect.top - bornes.top;
        const hauteur = mRect.height || 160;
        const ouvrirHaut = espaceBas < hauteur + 8 && espaceHaut > espaceBas;
        wrap.classList.toggle('is-up', ouvrirHaut);
        if (!ouvrirHaut && espaceBas < hauteur + 8 && typeof menu.scrollIntoView === 'function') {
            menu.scrollIntoView({ block: 'nearest' });
        }
        const liste = boutonsOptions();
        const selIdx = liste.findIndex((b) => b.dataset.value === courant);
        const idx = cible === 'premier' ? 0 : cible === 'dernier' ? liste.length - 1 : Math.max(0, selIdx);
        liste[idx]?.focus();
    }
    trigger.addEventListener('click', () => {
        if (ouvert)
            fermer();
        else
            ouvrir('selection');
    });
    wrap.addEventListener('keydown', (ev) => {
        if (!ouvert) {
            if (ev.key === 'ArrowDown' || ev.key === 'Home') {
                ev.preventDefault();
                ouvrir(ev.key === 'Home' ? 'premier' : 'selection');
            }
            else if (ev.key === 'ArrowUp' || ev.key === 'End') {
                ev.preventDefault();
                ouvrir('dernier');
            }
            return;
        }
        if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            fermer();
            trigger.focus();
            return;
        }
        if (ev.key === 'Tab') {
            fermer();
            return;
        }
        const liste = boutonsOptions();
        if (!liste.length)
            return;
        const actif = doc.activeElement;
        const idx = Math.max(0, liste.indexOf(actif));
        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            liste[(idx + 1) % liste.length]?.focus();
        }
        else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            liste[(idx - 1 + liste.length) % liste.length]?.focus();
        }
        else if (ev.key === 'Home') {
            ev.preventDefault();
            liste[0]?.focus();
        }
        else if (ev.key === 'End') {
            ev.preventDefault();
            liste[liste.length - 1]?.focus();
        }
    });
    wrap.addEventListener('focusout', (ev) => {
        if (ouvert && !wrap.contains(ev.relatedTarget))
            fermer();
    });
    majTrigger();
    construireOptions();
    wrap.appendChild(trigger);
    wrap.appendChild(menu);
    return {
        element: wrap,
        valeur: () => courant,
        definirValeur(v) {
            courant = v;
            majTrigger();
            construireOptions();
        },
        definirDesactive(d) {
            desactive = d;
            trigger.disabled = d;
            if (d)
                fermer();
        },
        fermer,
        detruire: fermer,
    };
}

function genererCssIncidents() {
    return `/* @guthubrx/incident-kit - Feuille de styles CSP strict (zero style inline) */
.ik-overlay {
  position: fixed;
  inset: 0;
  z-index: 95;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(8, 10, 16, 0.62);
  backdrop-filter: blur(4px);
}
.ik-overlay[hidden], .ik-stack[hidden], .ik-msg[hidden], .ik-dd-menu[hidden] { display: none; }
.ik-modal {
  width: min(760px, calc(100vw - 32px));
  max-height: min(88vh, 800px);
  display: flex;
  flex-direction: column;
  border-radius: 6px;
  background: var(--panel, #1a1a1a);
  border: 1px solid var(--border-strong, #414141);
  color: var(--text, #f2f2f2);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  overflow: hidden;
}
.ik-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--border, #2e2e2e);
  background: var(--bg, #141414);
}
.ik-head-title { margin: 0; font-size: 14.5px; font-weight: 700; }
.ik-head-sub { margin: 2px 0 0; font-size: 11.5px; color: var(--muted, #9a9a9a); }
.ik-body { padding: 16px 18px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px; }
.ik-stack { display: flex; flex-direction: column; gap: 12px; }
.ik-card {
  border-radius: 5px;
  border: 1px solid var(--border, #2e2e2e);
  background: var(--bg, #141414);
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ik-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ik-title { font-size: 13px; font-weight: 700; color: var(--text, #f2f2f2); }
.ik-muted { font-size: 11.5px; color: var(--muted, #9a9a9a); }
.ik-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ik-field { display: flex; flex-direction: column; gap: 4px; }
.ik-field.is-full, .ik-check.is-full, .ik-actions.is-full { grid-column: 1 / -1; }
.ik-label { font-size: 11px; font-weight: 600; color: var(--text-2, #c9c9c9); }
.ik-input, .ik-select, .ik-textarea {
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-size: 12.5px;
  font-family: inherit;
  outline: none;
}
.ik-input, .ik-select { height: 30px; padding: 0 9px; }
.ik-textarea { min-height: 82px; padding: 8px 9px; resize: vertical; }
.ik-input:focus, .ik-select:focus, .ik-textarea:focus { border-color: var(--accent, #1f72d4); }
.ik-check { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--text-2, #c9c9c9); cursor: pointer; }
.ik-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ik-btn {
  height: 28px;
  padding: 0 11px;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ik-btn:hover { border-color: var(--accent, #1f72d4); }
.ik-btn.is-primary { background: var(--accent, #1f72d4); border-color: var(--accent, #1f72d4); color: var(--accent-ink, #ffffff); }
.ik-btn.is-active { background: var(--accent-soft, rgba(37, 125, 225, 0.16)); border-color: var(--accent, #1f72d4); color: var(--accent, #1f72d4); }
.ik-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.ik-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 3px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--panel, #1a1a1a);
  color: var(--text-2, #c9c9c9);
}
.ik-pill.is-tone-accent, .ik-pill.is-nouveau {
  border-color: var(--accent-border, rgba(37, 125, 225, 0.44));
  background: var(--accent-soft, rgba(37, 125, 225, 0.16));
  color: var(--accent, #1f72d4);
}
.ik-pill.is-tone-ok, .ik-pill.is-resolu {
  border-color: var(--ok-border, rgba(69, 183, 135, 0.4));
  background: var(--ok-soft, rgba(69, 183, 135, 0.14));
  color: var(--ok, #45b787);
}
.ik-pill.is-tone-warn {
  border-color: var(--warn-border, rgba(217, 155, 56, 0.45));
  background: var(--warn-soft, rgba(217, 155, 56, 0.14));
  color: var(--warn, #d99b38);
}
.ik-pill.is-tone-err, .ik-pill.is-critique {
  border-color: var(--err-border, rgba(224, 108, 117, 0.4));
  background: var(--err-soft, rgba(224, 108, 117, 0.12));
  color: var(--err, #e06c75);
}
.ik-ico { width: 13px; height: 13px; flex-shrink: 0; display: inline-block; }
.ik-ico.is-tone-accent { color: var(--accent, #1f72d4); }
.ik-ico.is-tone-ok { color: var(--ok, #45b787); }
.ik-ico.is-tone-warn { color: var(--warn, #d99b38); }
.ik-ico.is-tone-err { color: var(--err, #e06c75); }
.ik-ico.is-tone-neutre { color: var(--muted, #9a9a9a); }
.ik-dd { position: relative; width: 100%; }
.ik-dd.is-compact { width: auto; min-width: 122px; }
.ik-dd-trigger {
  width: 100%;
  height: 30px;
  padding: 0 9px;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-size: 12.5px;
  font-family: inherit;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}
.ik-dd.is-compact .ik-dd-trigger {
  height: 27px;
  padding: 0 8px;
  font-size: 11.5px;
  font-weight: 600;
  background: var(--panel, #1a1a1a);
}
.ik-dd.is-compact .ik-dd-trigger[data-tone="accent"] { border-color: var(--accent-border, rgba(37, 125, 225, 0.44)); }
.ik-dd.is-compact .ik-dd-trigger[data-tone="warn"] { border-color: var(--warn-border, rgba(217, 155, 56, 0.45)); }
.ik-dd.is-compact .ik-dd-trigger[data-tone="ok"] { border-color: var(--ok-border, rgba(69, 183, 135, 0.4)); }
.ik-dd-trigger:hover, .ik-dd.is-open .ik-dd-trigger { border-color: var(--accent, #1f72d4); }
.ik-dd-trigger:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 1px; }
.ik-dd-trigger:disabled { opacity: 0.55; cursor: not-allowed; }
.ik-dd-val { display: inline-flex; align-items: center; gap: 7px; min-width: 0; white-space: nowrap; }
.ik-dd-chev { color: var(--muted, #9a9a9a); transition: transform 0.14s ease; }
.ik-dd.is-open .ik-dd-chev { transform: rotate(180deg); }
.ik-dd-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  min-width: 100%;
  z-index: 40;
  padding: 4px;
  border-radius: 6px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--panel, #1a1a1a);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.36);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ik-dd.is-up .ik-dd-menu { top: auto; bottom: calc(100% + 4px); }
.ik-dd.is-right .ik-dd-menu { left: auto; right: 0; min-width: 150px; }
.ik-dd-opt {
  width: 100%;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: var(--text, #f2f2f2);
  font-size: 12px;
  font-family: inherit;
  display: flex;
  align-items: center;
  gap: 8px;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}
.ik-dd-opt:hover, .ik-dd-opt:focus-visible { background: var(--sub, #262626); outline: none; border-color: var(--accent, #1f72d4); }
.ik-dd-opt.is-selected {
  background: var(--accent-soft, rgba(37, 125, 225, 0.16));
  border-color: var(--accent-border, rgba(37, 125, 225, 0.44));
  font-weight: 600;
}
.ik-meta-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
.ik-list { display: flex; flex-direction: column; gap: 6px; }
.ik-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 11px;
  border-radius: 4px;
  border: 1px solid var(--border, #2e2e2e);
  background: var(--sub, #262626);
}
.ik-annot-bar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ik-canvas {
  display: block;
  width: 100%;
  max-height: 260px;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  cursor: crosshair;
}
.ik-msg {
  font-size: 12px;
  padding: 7px 10px;
  border-radius: 4px;
  border: 1px solid var(--ok-border, rgba(69, 183, 135, 0.36));
  background: var(--ok-soft, rgba(69, 183, 135, 0.14));
  color: var(--ok, #45b787);
}
.ik-msg.is-err {
  border-color: var(--err-border, rgba(224, 108, 117, 0.4));
  background: var(--err-soft, rgba(224, 108, 117, 0.12));
  color: var(--err, #e06c75);
}
.ik-tabs {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 4px;
  background: var(--sub, #262626);
  border: 1px solid var(--border, #2e2e2e);
}
.ik-tab {
  height: 26px;
  padding: 0 10px;
  border-radius: 3px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted, #9a9a9a);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.ik-tab.is-active { background: var(--panel, #1a1a1a); border-color: var(--border-strong, #414141); color: var(--text, #f2f2f2); }
.ik-brouillon {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: -2px 0 4px 14px;
  padding: 10px 12px;
  border-radius: 4px;
  border: 1px solid var(--accent-border, rgba(37, 125, 225, 0.44));
  border-left-width: 3px;
  background: var(--panel, #1a1a1a);
}
.ik-pont {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 4px;
  border: 1px solid var(--border, #2e2e2e);
  background: var(--panel, #1a1a1a);
}
.ik-pont-etat { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.ik-pont-manuel { grid-column: 1 / -1; }
.ik-pont-manuel[hidden] { display: none; }
.ik-liaison { text-decoration: none; }
a.ik-liaison:hover, .ik-lien:hover { text-decoration: underline; }
.ik-lien { font-size: 12px; color: var(--accent, #1f72d4); text-decoration: none; }
.ik-lien:focus-visible, a.ik-liaison:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 1px; }
@media (max-width: 720px) { .ik-grid { grid-template-columns: 1fr; } }
${genererCssPastilleIk()}${genererCssBoiteIk()}`;
}

// CSS de la pastille, du formulaire de signalement, des captures et de l'annotateur (1.5.0). Zéro style inline.
function genererCssPastilleIk() {
    return `
.ik-pastille {
  position: fixed;
  right: 20px;
  bottom: 20px;
  z-index: 96;
  width: 52px;
  height: 52px;
  padding: 0;
  border-radius: 9999px;
  border: 1px solid var(--accent, #1f72d4);
  background: var(--accent, #1f72d4);
  color: var(--accent-ink, #ffffff);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
}
.ik-pastille .ik-ico { width: 24px; height: 24px; }
.ik-pastille:hover { filter: brightness(1.08); }
.ik-pastille:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 3px; }
.ik-pastille.is-ouverte { background: var(--panel, #1a1a1a); color: var(--text, #f2f2f2); border-color: var(--border-strong, #414141); }
.ik-pastille.is-decalee { bottom: 84px; }
.ik-pastille[hidden], .ik-badge[hidden], .ik-tk-tri[hidden] { display: none; }
.ik-badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 9999px;
  background: var(--err, #e06c75);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 18px;
  text-align: center;
}
.ik-pastille-badge { position: absolute; top: -4px; right: -4px; }
.ik-btn-ico { display: inline-flex; align-items: center; gap: 6px; }
.ik-btn-ico .ik-badge { margin-left: 2px; }
.ik-btn-mini { height: 24px; min-width: 24px; padding: 0 6px; font-size: 11px; display: inline-flex; align-items: center; justify-content: center; }
.ik-btn:focus-visible, .ik-tuile:focus-visible, .ik-puce:focus-visible, .ik-pilule:focus-visible, .ik-lien-btn:focus-visible {
  outline: 2px solid var(--accent, #1f72d4);
  outline-offset: 1px;
}
.ik-tuiles { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.ik-tuile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 12px 8px;
  border-radius: 5px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.ik-tuile .ik-ico { width: 24px; height: 24px; }
.ik-tuile:hover { border-color: var(--accent, #1f72d4); }
.ik-tuile.is-active { border-color: var(--accent, #1f72d4); background: var(--accent-soft, rgba(37, 125, 225, 0.16)); }
.ik-puce {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border-radius: 4px;
  border: 1px dashed var(--border-strong, #414141);
  background: transparent;
  color: var(--text-2, #c9c9c9);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ik-puce:hover { border-color: var(--accent, #1f72d4); color: var(--accent, #1f72d4); }
.ik-puce[hidden], .ik-field[hidden], .ik-annot-texte[hidden] { display: none; }
.ik-drop {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 5px;
  border: 1px dashed var(--border-strong, #414141);
  background: var(--sub, #262626);
  grid-column: 1 / -1;
}
.ik-drop.is-survol { border-color: var(--accent, #1f72d4); background: var(--accent-soft, rgba(37, 125, 225, 0.16)); }
.ik-drop:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 1px; }
.ik-drop-invite { display: flex; align-items: center; gap: 8px; }
.ik-drop-liste { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.ik-drop-liste:empty { display: none; }
.ik-drop-item { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; }
.ik-lien-btn { border: 0; background: transparent; padding: 0; cursor: pointer; font-family: inherit; text-decoration: underline; }
.ik-annot-bar .ik-btn { height: 28px; }
.ik-annot-texte { max-width: 320px; }
.ik-crop-canvas { position: fixed; inset: 0; width: 100vw; height: 100vh; z-index: 99; cursor: crosshair; }
.ik-crop-bar {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 100;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 5px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--panel, #1a1a1a);
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.4);
}
`;
}

// CSS de la boîte de restitution (1.5.0), grammaire Cartae : angles 4 et 5 px, focus 2 px, zéro style inline.
function genererCssBoiteIk() {
    return `
.ik-bt { display: flex; flex-direction: column; gap: 10px; min-height: 0; color: var(--text, #f2f2f2); }
.ik-bt-split { display: grid; grid-template-columns: minmax(280px, 380px) minmax(0, 1fr); gap: 12px; min-height: 0; }
.ik-bt-colonne, .ik-bt-detail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px;
  border-radius: 5px;
  border: 1px solid var(--border, #2e2e2e);
  background: var(--bg, #141414);
}
.ik-bt-detail { padding: 14px 16px; overflow-y: auto; }
.ik-bt-outils { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.ik-bt-outils .ik-input { grid-column: 1 / -1; }
.ik-bt-filtres { display: flex; flex-wrap: wrap; gap: 5px; }
.ik-pilule {
  height: 26px;
  padding: 0 10px;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--panel, #1a1a1a);
  color: var(--text-2, #c9c9c9);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.ik-pilule.is-active { border-color: var(--accent, #1f72d4); background: var(--accent-soft, rgba(37, 125, 225, 0.16)); color: var(--accent, #1f72d4); }
.ik-bt-liste { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; overflow-y: auto; }
.ik-bt-vide { padding: 12px 6px; }
.ik-bt-ligne { position: relative; border-radius: 4px; border: 1px solid transparent; }
.ik-bt-ligne:hover, .ik-bt-ligne.is-selectionnee { background: var(--sub, #262626); border-color: var(--border-strong, #414141); }
.ik-bt-ligne.is-selectionnee { border-color: var(--accent, #1f72d4); }
.ik-bt-choisir {
  width: 100%;
  display: grid;
  grid-template-columns: 8px 28px minmax(0, 1fr);
  align-items: start;
  gap: 8px;
  padding: 8px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}
.ik-bt-choisir:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: -2px; }
.ik-bt-point { width: 8px; height: 8px; margin-top: 10px; border-radius: 9999px; background: transparent; }
.ik-bt-ligne.is-non-lue .ik-bt-point { background: var(--accent, #1f72d4); }
.ik-bt-ligne.is-non-lue .ik-bt-l2 strong { font-weight: 800; }
.ik-avatar {
  width: 28px;
  height: 28px;
  border-radius: 9999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--accent-soft, rgba(37, 125, 225, 0.16));
  color: var(--accent, #1f72d4);
  font-size: 10.5px;
  font-weight: 700;
  flex-shrink: 0;
}
.ik-bt-texte { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.ik-bt-l1 { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--muted, #9a9a9a); }
.ik-bt-l1 time { margin-left: auto; }
.ik-bt-nb { padding: 0 5px; border-radius: 4px; background: var(--sub, #262626); border: 1px solid var(--border, #2e2e2e); }
.ik-bt-l2 { display: flex; align-items: center; gap: 6px; font-size: 12.5px; }
.ik-bt-l3 { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.ik-bt-extrait { font-size: 11.5px; color: var(--muted, #9a9a9a); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.ik-bt-colonne.is-vue-compacte .ik-bt-extrait { display: none; }
.ik-bt-cmds { display: flex; gap: 4px; padding: 0 8px 6px 52px; }
.ik-pill.is-statut-a_tester {
  border-color: var(--ok-border, rgba(69, 183, 135, 0.4));
  background: var(--ok-soft, rgba(69, 183, 135, 0.14));
  color: var(--ok, #45b787);
}
.ik-pill.is-statut-a_repondre {
  border-color: var(--warn-border, rgba(217, 155, 56, 0.45));
  background: var(--warn-soft, rgba(217, 155, 56, 0.14));
  color: var(--warn, #d99b38);
}
.ik-pill.is-statut-nouveau { border-color: var(--accent-border, rgba(37, 125, 225, 0.44)); color: var(--accent, #1f72d4); }
.ik-pill.is-statut-resolu { border-color: var(--ok-border, rgba(69, 183, 135, 0.4)); color: var(--ok, #45b787); }
.ik-pill.is-statut-en_cours { border-color: var(--warn-border, rgba(217, 155, 56, 0.45)); color: var(--warn, #d99b38); }
.ik-maj { display: flex; flex-direction: column; gap: 12px; }
.ik-maj-h2 { margin: 0; font-size: 16px; font-weight: 700; }
.ik-maj-titre { margin: 0; font-size: 13.5px; font-weight: 700; }
.ik-maj-cartes { display: flex; flex-direction: column; gap: 10px; }
.ik-maj-carte {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  padding: 12px 14px;
  border-radius: 5px;
  border: 1px solid var(--border, #2e2e2e);
  background: var(--panel, #1a1a1a);
}
.ik-maj-carte.is-non-lue { border-left: 3px solid var(--accent, #1f72d4); }
.ik-maj-corps { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.ik-maj-extrait { margin: 0; font-size: 12.5px; color: var(--text-2, #c9c9c9); }
.ik-maj-mini { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.ik-maj-mini-ligne {
  width: 100%;
  text-align: left;
  padding: 7px 10px;
  border-radius: 4px;
  border: 1px solid var(--border, #2e2e2e);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
.ik-maj-mini-ligne:hover { border-color: var(--accent, #1f72d4); }
.ik-maj-mini-ligne:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 1px; }
.ik-tk { display: flex; flex-direction: column; gap: 12px; }
.ik-tk-barre { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ik-tk-tri { margin-left: auto; width: auto; }
.ik-fil { display: flex; flex-direction: column; gap: 8px; }
.ik-fil-msg { border-radius: 5px; border: 1px solid var(--border, #2e2e2e); background: var(--panel, #1a1a1a); }
.ik-fil-msg.is-equipe { border-left: 3px solid var(--accent, #1f72d4); }
.ik-fil-msg summary { display: flex; align-items: center; gap: 8px; padding: 8px 10px; cursor: pointer; list-style: none; }
.ik-fil-msg summary:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: -2px; }
.ik-fil-msg summary time { margin-left: auto; }
.ik-fil-corps { display: flex; flex-direction: column; gap: 10px; padding: 4px 12px 12px; }
.ik-fil-texte { margin: 0; font-size: 12.5px; white-space: pre-wrap; overflow-wrap: anywhere; }
.ik-pieces { display: flex; flex-wrap: wrap; gap: 8px; }
.ik-piece {
  width: 96px;
  height: 72px;
  padding: 0;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  overflow: hidden;
  cursor: zoom-in;
  background: var(--sub, #262626);
}
.ik-piece:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 1px; }
.ik-piece img { width: 100%; height: 100%; object-fit: cover; display: block; }
.ik-lightbox { position: fixed; inset: 0; z-index: 110; display: flex; align-items: center; justify-content: center; background: rgba(8, 10, 16, 0.86); }
.ik-lightbox-img { max-width: 92vw; max-height: 90vh; border-radius: 4px; }
.ik-lightbox-fermer { position: absolute; top: 16px; right: 16px; }
.ik-contexte { border-radius: 5px; border: 1px solid var(--border, #2e2e2e); padding: 8px 12px; background: var(--panel, #1a1a1a); }
.ik-contexte summary { cursor: pointer; font-size: 12px; font-weight: 600; }
.ik-contexte summary:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 1px; }
.ik-contexte-liste { margin: 8px 0 0; padding-left: 18px; font-size: 11.5px; color: var(--text-2, #c9c9c9); overflow-wrap: anywhere; }
.ik-composer { display: flex; flex-direction: column; gap: 8px; }
.ik-comparateur { margin: 0; display: flex; flex-direction: column; gap: 6px; }
.ik-comparateur-entete { display: flex; gap: 6px; }
.ik-comparateur-canvas { width: 100%; max-height: 360px; border-radius: 4px; border: 1px solid var(--border-strong, #414141); background: var(--sub, #262626); }
.ik-comparateur-curseur { width: 100%; accent-color: var(--accent, #1f72d4); }
.ik-comparateur-curseur:focus-visible { outline: 2px solid var(--accent, #1f72d4); outline-offset: 2px; }
.ik-comparateur-paire { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.ik-comparateur-paire img { width: 100%; border-radius: 4px; border: 1px solid var(--border-strong, #414141); }
@media (max-width: 860px) {
  .ik-bt-split { grid-template-columns: 1fr; }
  .ik-tuiles { grid-template-columns: 1fr; }
}
`;
}

const TAILLE_BLOC_FLOU = 9;
/** Floutage par blocs : chaque bloc de `bloc` pixels prend la couleur moyenne de ses pixels. Modifie `donnees`. */
function pixeliserBlocs(donnees, largeur, hauteur, bloc) {
    for (let by = 0; by < hauteur; by += bloc) {
        for (let bx = 0; bx < largeur; bx += bloc) {
            const fin = { x: Math.min(bx + bloc, largeur), y: Math.min(by + bloc, hauteur) };
            const somme = [0, 0, 0, 0];
            let n = 0;
            for (let y = by; y < fin.y; y++) {
                for (let x = bx; x < fin.x; x++) {
                    const i = (y * largeur + x) * 4;
                    for (let c = 0; c < 4; c++)
                        somme[c] += donnees[i + c];
                    n++;
                }
            }
            for (let y = by; y < fin.y; y++) {
                for (let x = bx; x < fin.x; x++) {
                    const i = (y * largeur + x) * 4;
                    for (let c = 0; c < 4; c++)
                        donnees[i + c] = Math.round(somme[c] / n);
                }
            }
        }
    }
}
function dessinerForme(ctx, f) {
    const x = Math.round(Math.min(f.x1, f.x2));
    const y = Math.round(Math.min(f.y1, f.y2));
    const w = Math.round(Math.abs(f.x2 - f.x1));
    const h = Math.round(Math.abs(f.y2 - f.y1));
    if (f.outil === 'flou') {
        if (w < 2 || h < 2)
            return;
        const pixels = ctx.getImageData(x, y, w, h);
        pixeliserBlocs(pixels.data, w, h, TAILLE_BLOC_FLOU);
        ctx.putImageData(pixels, x, y);
        return;
    }
    ctx.save();
    if (f.outil === 'masquer') {
        ctx.fillStyle = '#18181b';
        ctx.fillRect(x, y, w, h);
    }
    else if (f.outil === 'texte') {
        ctx.font = 'bold 20px sans-serif';
        ctx.textBaseline = 'top';
        ctx.lineWidth = 4;
        ctx.strokeStyle = '#ffffff';
        ctx.fillStyle = '#ef4444';
        ctx.strokeText(f.texte ?? '', f.x1, f.y1);
        ctx.fillText(f.texte ?? '', f.x1, f.y1);
    }
    else {
        ctx.strokeStyle = '#ef4444';
        ctx.fillStyle = '#ef4444';
        ctx.lineWidth = 3;
        if (f.outil === 'cadre') {
            ctx.strokeRect(x, y, w, h);
        }
        else {
            ctx.beginPath();
            ctx.moveTo(f.x1, f.y1);
            ctx.lineTo(f.x2, f.y2);
            ctx.stroke();
            const angle = Math.atan2(f.y2 - f.y1, f.x2 - f.x1);
            const l = 14;
            ctx.beginPath();
            ctx.moveTo(f.x2, f.y2);
            ctx.lineTo(f.x2 - l * Math.cos(angle - Math.PI / 6), f.y2 - l * Math.sin(angle - Math.PI / 6));
            ctx.lineTo(f.x2 - l * Math.cos(angle + Math.PI / 6), f.y2 - l * Math.sin(angle + Math.PI / 6));
            ctx.closePath();
            ctx.fill();
        }
    }
    ctx.restore();
}
const OUTILS = [
    ['flou', 'Flouter', 'outil-flou'],
    ['cadre', 'Cadre', 'outil-cadre'],
    ['fleche', 'Flèche', 'outil-fleche'],
    ['texte', 'Texte', 'outil-texte'],
];
function creerAnnotateurCapture(doc, options = {}) {
    const racine = doc.createElement('div');
    racine.className = 'ik-stack ik-annot';
    const barre = doc.createElement('div');
    barre.className = 'ik-annot-bar';
    barre.setAttribute('role', 'toolbar');
    barre.setAttribute('aria-label', 'Outils d’annotation');
    const canvas = doc.createElement('canvas');
    canvas.className = 'ik-canvas';
    canvas.width = 640;
    canvas.height = 360;
    let outil = 'cadre';
    const formes = [];
    let imageBase = null;
    let enCours = null;
    let positionTexte = null;
    const boutons = new Map();
    const champTexte = doc.createElement('input');
    champTexte.className = 'ik-input ik-annot-texte';
    champTexte.placeholder = 'Votre texte, puis Entrée';
    champTexte.setAttribute('aria-label', 'Texte à placer sur la capture');
    champTexte.hidden = true;
    function majOutils() {
        for (const [cle, btn] of boutons.entries()) {
            btn.className = `ik-btn ik-btn-ico${cle === outil ? ' is-active' : ''}`;
            btn.setAttribute('aria-pressed', cle === outil ? 'true' : 'false');
        }
    }
    function bouton(libelle, icone, action) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'ik-btn ik-btn-ico';
        if (icone)
            btn.appendChild(creerIconeIncident(doc, icone));
        btn.appendChild(doc.createTextNode(libelle));
        btn.addEventListener('click', action);
        return btn;
    }
    function redessiner() {
        const ctx = canvas.getContext('2d');
        if (!ctx)
            return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (imageBase)
            ctx.drawImage(imageBase, 0, 0, canvas.width, canvas.height);
        for (const f of formes)
            dessinerForme(ctx, f);
        if (enCours)
            dessinerForme(ctx, enCours);
    }
    function fermerTexte() {
        positionTexte = null;
        champTexte.hidden = true;
        champTexte.value = '';
    }
    for (const [cle, lib, ico] of OUTILS) {
        const btn = bouton(lib, ico, () => {
            outil = cle;
            if (cle !== 'texte')
                fermerTexte();
            majOutils();
        });
        boutons.set(cle, btn);
        barre.appendChild(btn);
    }
    barre.appendChild(bouton('Annuler', null, () => {
        formes.pop();
        redessiner();
    }));
    barre.appendChild(bouton('Réinitialiser', null, () => {
        formes.length = 0;
        fermerTexte();
        redessiner();
    }));
    if (options.surRecapturer)
        barre.appendChild(bouton('Recapturer', null, () => options.surRecapturer?.()));
    if (options.surRetirer) {
        barre.appendChild(bouton('Retirer', null, () => {
            formes.length = 0;
            imageBase = null;
            fermerTexte();
            redessiner();
            racine.hidden = true;
            options.surRetirer?.();
        }));
    }
    majOutils();
    function coord(ev) {
        const rect = canvas.getBoundingClientRect();
        const rx = rect.width ? canvas.width / rect.width : 1;
        const ry = rect.height ? canvas.height / rect.height : 1;
        return { x: (ev.clientX - rect.left) * rx, y: (ev.clientY - rect.top) * ry };
    }
    function validerTexte() {
        const texte = champTexte.value.trim();
        if (positionTexte && texte) {
            formes.push({ outil: 'texte', x1: positionTexte.x, y1: positionTexte.y, x2: positionTexte.x, y2: positionTexte.y, texte });
            redessiner();
        }
        fermerTexte();
    }
    champTexte.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
            ev.preventDefault();
            validerTexte();
        }
        else if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            fermerTexte();
        }
    });
    canvas.addEventListener('pointerdown', (ev) => {
        const pt = coord(ev);
        if (outil === 'texte') {
            validerTexte();
            positionTexte = pt;
            champTexte.hidden = false;
            champTexte.focus();
            return;
        }
        enCours = { outil, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
    });
    canvas.addEventListener('pointermove', (ev) => {
        if (!enCours)
            return;
        const pt = coord(ev);
        enCours.x2 = pt.x;
        enCours.y2 = pt.y;
        redessiner();
    });
    canvas.addEventListener('pointerup', () => {
        if (!enCours)
            return;
        formes.push(enCours);
        enCours = null;
        redessiner();
    });
    racine.appendChild(barre);
    racine.appendChild(canvas);
    racine.appendChild(champTexte);
    return {
        element: racine,
        chargerImage(dataUrl) {
            const img = doc.createElement('img');
            img.addEventListener('load', () => {
                imageBase = img;
                canvas.width = Math.min(960, img.naturalWidth || 640);
                canvas.height = Math.round((canvas.width * (img.naturalHeight || 360)) / (img.naturalWidth || 640));
                redessiner();
            });
            img.src = dataUrl;
            racine.hidden = false;
        },
        exporterPng() {
            if (!imageBase && formes.length === 0)
                return null;
            try {
                return canvas.toDataURL('image/png');
            }
            catch {
                return null;
            }
        },
        annulerDernier() {
            formes.pop();
            redessiner();
        },
        reinitialiser() {
            formes.length = 0;
            fermerTexte();
            redessiner();
        },
        effacerTout() {
            formes.length = 0;
            imageBase = null;
            fermerTexte();
            redessiner();
        },
        aImage: () => imageBase !== null,
        outilActif: () => outil,
    };
}

// Capture d'écran directe : fenêtre entière ou zone tracée. Aucun style inline : tout passe par des classes CSS.
/** Rectangle normalisé (coin haut gauche, tailles positives) entre deux points quelconques. */
function normaliserZone(a, b) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), largeur: Math.abs(b.x - a.x), hauteur: Math.abs(b.y - a.y) };
}
const TAILLE_MIN_ZONE = 8;
/** Laisse au navigateur le temps de retirer l'interface avant de capturer. */
function attendreRetraitInterface(ms) {
    return new Promise((ok) => setTimeout(ok, ms));
}
/**
 * Capture par le navigateur (getDisplayMedia). Le flux est arrêté dès la première image lue.
 * Renvoie null si l'API n'existe pas.
 */
function capturerEcranNavigateur(doc) {
    return lireImageEcran(doc);
}
async function lireImageEcran(doc) {
    const nav = doc.defaultView?.navigator;
    if (!nav?.mediaDevices?.getDisplayMedia)
        return null;
    const flux = await nav.mediaDevices.getDisplayMedia({ video: true, preferCurrentTab: true });
    try {
        const video = doc.createElement('video');
        video.muted = true;
        video.srcObject = flux;
        await video.play();
        await attendreRetraitInterface(120);
        const canvas = doc.createElement('canvas');
        canvas.width = video.videoWidth || doc.defaultView?.innerWidth || 1280;
        canvas.height = video.videoHeight || doc.defaultView?.innerHeight || 720;
        canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/png');
    }
    finally {
        for (const piste of flux.getTracks())
            piste.stop();
    }
}
/** Découpe `zone` (en pixels de la fenêtre `vue`) dans une capture de n'importe quelle résolution. */
function decouperCapture(doc, dataUrl, zone, vue) {
    return new Promise((resoudre, rejeter) => {
        const img = doc.createElement('img');
        img.addEventListener('load', () => {
            const ex = img.naturalWidth / (vue.largeur || 1);
            const ey = img.naturalHeight / (vue.hauteur || 1);
            const sortie = doc.createElement('canvas');
            sortie.width = Math.max(1, Math.round(zone.largeur * ex));
            sortie.height = Math.max(1, Math.round(zone.hauteur * ey));
            const ctx = sortie.getContext('2d');
            if (!ctx) {
                rejeter(new Error('Découpe impossible dans ce navigateur.'));
                return;
            }
            ctx.drawImage(img, zone.x * ex, zone.y * ey, sortie.width, sortie.height, 0, 0, sortie.width, sortie.height);
            resoudre(sortie.toDataURL('image/png'));
        });
        img.addEventListener('error', () => rejeter(new Error('Capture illisible.')));
        img.src = dataUrl;
    });
}
/**
 * Plein écran : un <canvas class="ik-crop-canvas"> où tracer un rectangle, et une barre d'actions.
 * La promesse se résout une fois l'interface retirée du document (la capture suivante est donc propre).
 */
function choisirZoneCapture(doc, hote) {
    return new Promise((resoudre) => {
        const vue = doc.defaultView;
        const canvas = doc.createElement('canvas');
        canvas.className = 'ik-crop-canvas';
        canvas.width = vue?.innerWidth || 1280;
        canvas.height = vue?.innerHeight || 720;
        canvas.setAttribute('aria-label', 'Tracez la zone à capturer');
        const barre = doc.createElement('div');
        barre.className = 'ik-crop-bar';
        barre.setAttribute('role', 'toolbar');
        const aide = doc.createElement('span');
        aide.className = 'ik-muted';
        aide.textContent = 'Tracez un rectangle sur la zone à capturer.';
        barre.appendChild(aide);
        let debut = null;
        let zone = null;
        function bouton(libelle, classe, action) {
            const b = doc.createElement('button');
            b.type = 'button';
            b.className = `ik-btn ${classe}`.trim();
            b.textContent = libelle;
            b.addEventListener('click', action);
            barre.appendChild(b);
            return b;
        }
        function dessiner() {
            const ctx = canvas.getContext('2d');
            if (!ctx)
                return;
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = 'rgba(8, 10, 16, 0.55)';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            if (!zone)
                return;
            ctx.clearRect(zone.x, zone.y, zone.largeur, zone.hauteur);
            ctx.strokeStyle = '#4a9eff';
            ctx.lineWidth = 2;
            ctx.setLineDash([6, 4]);
            ctx.strokeRect(zone.x, zone.y, zone.largeur, zone.hauteur);
        }
        function terminer(res) {
            doc.removeEventListener('keydown', surTouche, true);
            canvas.remove();
            barre.remove();
            // Deux images d'attente : le navigateur retire l'interface avant la capture.
            const suite = () => resoudre(res);
            if (vue?.requestAnimationFrame)
                vue.requestAnimationFrame(() => vue.requestAnimationFrame(suite));
            else
                suite();
        }
        function surTouche(ev) {
            if (ev.key !== 'Escape')
                return;
            ev.preventDefault();
            ev.stopPropagation();
            terminer(null);
        }
        const btnValider = bouton('Valider cette zone', 'is-primary', () => {
            if (zone)
                terminer({ mode: 'zone', zone });
        });
        btnValider.disabled = true;
        bouton('Recommencer', '', () => {
            zone = null;
            btnValider.disabled = true;
            dessiner();
        });
        bouton('Capturer toute la fenêtre', '', () => terminer({ mode: 'fenetre' }));
        bouton('Annuler', '', () => terminer(null));
        function point(ev) {
            const r = canvas.getBoundingClientRect();
            const rx = r.width ? canvas.width / r.width : 1;
            const ry = r.height ? canvas.height / r.height : 1;
            return { x: (ev.clientX - r.left) * rx, y: (ev.clientY - r.top) * ry };
        }
        canvas.addEventListener('pointerdown', (ev) => {
            debut = point(ev);
            zone = null;
            btnValider.disabled = true;
        });
        canvas.addEventListener('pointermove', (ev) => {
            if (!debut)
                return;
            zone = normaliserZone(debut, point(ev));
            dessiner();
        });
        canvas.addEventListener('pointerup', (ev) => {
            if (!debut)
                return;
            const candidate = normaliserZone(debut, point(ev));
            debut = null;
            if (candidate.largeur < TAILLE_MIN_ZONE || candidate.hauteur < TAILLE_MIN_ZONE) {
                zone = null;
                dessiner();
                return;
            }
            zone = candidate;
            btnValider.disabled = false;
            dessiner();
        });
        doc.addEventListener('keydown', surTouche, true);
        hote.appendChild(canvas);
        hote.appendChild(barre);
        dessiner();
    });
}

function stockageDefaut() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    }
    catch {
        return null;
    }
}
function creerPanneauIncident(port, options = {}) {
    let ouvert = false;
    let detruit = false;
    let overlay = null;
    let majBadge = () => undefined;
    const nettoyeurs = [];
    const fermeursMenus = [];
    const hote = options.hote ?? (typeof document !== 'undefined' ? document.body : null);
    const stockage = options.stockage === undefined ? stockageDefaut() : options.stockage;
    const cleBrouillon = `ik-brouillon:${options.portee ?? 'defaut'}`;
    function fermer() {
        const etait = ouvert;
        ouvert = false;
        for (const fn of fermeursMenus)
            fn();
        if (overlay)
            overlay.hidden = true;
        if (etait)
            options.surEtat?.(false);
    }
    function construire() {
        if (!hote)
            return null;
        const doc = hote.ownerDocument;
        const fond = doc.createElement('div');
        fond.className = 'ik-overlay';
        fond.hidden = true;
        fond.addEventListener('click', (ev) => {
            if (ev.target === fond)
                fermer();
        });
        fond.addEventListener('keydown', (ev) => {
            if (ev.key === 'Escape' && !ev.defaultPrevented)
                fermer();
        });
        const modale = doc.createElement('div');
        modale.className = 'ik-modal';
        modale.setAttribute('role', 'dialog');
        modale.setAttribute('aria-modal', 'true');
        modale.setAttribute('aria-label', options.titre ?? 'Signaler un incident');
        // En-tête : titre, « Mes incidents » (si prévu) et croix de fermeture.
        const head = doc.createElement('div');
        head.className = 'ik-head';
        const txt = doc.createElement('div');
        const h2 = doc.createElement('h2');
        h2.className = 'ik-head-title';
        h2.textContent = options.titre ?? 'Signaler un incident';
        const sub = doc.createElement('p');
        sub.className = 'ik-head-sub';
        sub.textContent = options.sousTitre ?? 'Contexte technique masqué automatiquement (mots de passe et jetons exclus).';
        txt.appendChild(h2);
        txt.appendChild(sub);
        const actionsHead = doc.createElement('div');
        actionsHead.className = 'ik-actions';
        if (port.ouvrirSuivi) {
            const suivi = doc.createElement('button');
            suivi.type = 'button';
            suivi.className = 'ik-btn ik-btn-ico';
            suivi.appendChild(doc.createTextNode('Mes incidents'));
            const compteur = doc.createElement('span');
            compteur.className = 'ik-badge';
            compteur.hidden = true;
            suivi.appendChild(compteur);
            suivi.addEventListener('click', () => {
                fermer();
                port.ouvrirSuivi?.();
            });
            majBadge = () => {
                const n = port.compterActionsRequises?.() ?? 0;
                compteur.hidden = !(n > 0);
                compteur.textContent = n > 0 ? String(n) : '';
                suivi.setAttribute('aria-label', n > 0 ? `Mes incidents, ${n} en attente` : 'Mes incidents');
            };
            actionsHead.appendChild(suivi);
        }
        const btnFermer = doc.createElement('button');
        btnFermer.type = 'button';
        btnFermer.className = 'ik-btn ik-btn-mini';
        btnFermer.setAttribute('aria-label', 'Fermer');
        btnFermer.appendChild(creerIconeIncident(doc, 'fermer'));
        btnFermer.addEventListener('click', fermer);
        actionsHead.appendChild(btnFermer);
        head.appendChild(txt);
        head.appendChild(actionsHead);
        const body = doc.createElement('div');
        body.className = 'ik-body';
        const msg = doc.createElement('div');
        msg.className = 'ik-msg';
        msg.setAttribute('role', 'status');
        msg.setAttribute('aria-live', 'polite');
        msg.hidden = true;
        body.appendChild(msg);
        const annoncer = (texte, erreur) => {
            msg.hidden = false;
            msg.className = erreur ? 'ik-msg is-err' : 'ik-msg';
            msg.textContent = texte;
        };
        const form = doc.createElement('form');
        form.className = 'ik-grid';
        // Trois tuiles visuelles (une quatrième, Sécurité, seulement sur demande).
        const lDesc = doc.createElement('span');
        lDesc.className = 'ik-label';
        const inDesc = doc.createElement('textarea');
        inDesc.className = 'ik-textarea';
        const tuiles = creerTuilesCategorie(doc, Boolean(options.inclureSecurite), () => {
            majLibelleDescription();
            sauverBrouillon();
        });
        function majLibelleDescription() {
            const propose = tuiles.valeur() === 'amelioration';
            lDesc.textContent = propose ? 'Ce que vous proposez' : "Ce qui s'est passé";
            inDesc.placeholder = propose ? 'Décrivez votre idée et son intérêt.' : 'Écran concerné, ce que vous avez vu...';
        }
        const fTitre = doc.createElement('label');
        fTitre.className = 'ik-field is-full';
        const lTitre = doc.createElement('span');
        lTitre.className = 'ik-label';
        lTitre.textContent = 'Titre';
        const inTitre = doc.createElement('input');
        inTitre.className = 'ik-input';
        inTitre.required = true;
        inTitre.placeholder = 'Ex. Le filtre par date ne se réinitialise pas';
        fTitre.appendChild(lTitre);
        fTitre.appendChild(inTitre);
        const fPrio = doc.createElement('div');
        fPrio.className = 'ik-field is-full';
        const lPrio = doc.createElement('span');
        lPrio.className = 'ik-label';
        lPrio.textContent = 'Gravité';
        const menuPrio = creerMenuChoixIncident(doc, {
            options: OPTIONS_PRIORITE_IK,
            valeurInitiale: 'normale',
            ariaLabel: 'Gravité du signalement',
            surChangement: () => sauverBrouillon(),
        });
        nettoyeurs.push(() => menuPrio.detruire());
        fermeursMenus.push(() => menuPrio.fermer());
        fPrio.appendChild(lPrio);
        fPrio.appendChild(menuPrio.element);
        const fDesc = doc.createElement('label');
        fDesc.className = 'ik-field is-full';
        inDesc.required = true;
        fDesc.appendChild(lDesc);
        fDesc.appendChild(inDesc);
        // Champs facultatifs derrière des puces « + ».
        const facultatifs = doc.createElement('div');
        facultatifs.className = 'ik-field is-full';
        const puces = doc.createElement('div');
        puces.className = 'ik-actions';
        function champFacultatif(libellePuce, libelleChamp) {
            const puce = doc.createElement('button');
            puce.type = 'button';
            puce.className = 'ik-puce';
            puce.appendChild(creerIconeIncident(doc, 'plus'));
            puce.appendChild(doc.createTextNode(libellePuce));
            const champ = doc.createElement('label');
            champ.className = 'ik-field';
            champ.hidden = true;
            const l = doc.createElement('span');
            l.className = 'ik-label';
            l.textContent = libelleChamp;
            const zone = doc.createElement('textarea');
            zone.className = 'ik-textarea';
            champ.appendChild(l);
            champ.appendChild(zone);
            puce.addEventListener('click', () => {
                champ.hidden = false;
                puce.hidden = true;
                zone.focus();
            });
            puces.appendChild(puce);
            facultatifs.appendChild(champ);
            return zone;
        }
        const inEtapes = champFacultatif('Étapes pour reproduire', 'Étapes pour reproduire');
        const inAttendu = champFacultatif('Ce que vous attendiez', 'Ce que vous attendiez');
        facultatifs.insertBefore(puces, facultatifs.firstChild);
        const pieces = creerZonePiecesJointes(doc, {
            maxPieces: port.reglages?.().maxPiecesParTicket,
            tailleMaxMo: port.reglages?.().tailleMaxPieceMo,
            surErreur: (m) => annoncer(m, true),
        });
        fond.addEventListener('paste', pieces.gererPresse);
        const fCtx = doc.createElement('label');
        fCtx.className = 'ik-check is-full';
        const chkCtx = doc.createElement('input');
        chkCtx.type = 'checkbox';
        chkCtx.checked = port.reglages?.().collecteContexteAuto ?? true;
        fCtx.appendChild(chkCtx);
        fCtx.appendChild(doc.createTextNode('Joindre le contexte technique masqué (erreurs console et appels réseau)'));
        // Capture directe : fenêtre entière ou zone, retour automatique dans l'overlay.
        const capture = creerZoneCaptureIncident(doc, hote, port, {
            masquerOverlay(masque) {
                fond.hidden = masque ? true : !ouvert;
                options.surMasquage?.(masque);
            },
            annoncerErreur: (m) => annoncer(m, true),
            effacerMessage: () => {
                msg.hidden = true;
            },
            estDetruit: () => detruit,
        });
        const annotateur = capture.annotateur;
        const zoneCapture = capture.element;
        const actions = doc.createElement('div');
        actions.className = 'ik-actions is-full';
        const btnSubmit = doc.createElement('button');
        btnSubmit.type = 'submit';
        btnSubmit.className = 'ik-btn is-primary';
        btnSubmit.textContent = 'Envoyer le signalement';
        actions.appendChild(btnSubmit);
        form.appendChild(tuiles.element);
        form.appendChild(fTitre);
        form.appendChild(fPrio);
        form.appendChild(fDesc);
        form.appendChild(facultatifs);
        form.appendChild(pieces.element);
        form.appendChild(fCtx);
        if (port.reglages?.().captureEcranActive !== false)
            form.appendChild(zoneCapture);
        form.appendChild(actions);
        // Brouillon automatique par portée : titre, textes, type et gravité (jamais les images).
        function sauverBrouillon() {
            try {
                stockage?.setItem(cleBrouillon, JSON.stringify({
                    titre: inTitre.value,
                    description: inDesc.value,
                    etapes: inEtapes.value,
                    attendu: inAttendu.value,
                    categorie: tuiles.valeur(),
                    priorite: menuPrio.valeur(),
                }));
            }
            catch {
                /* stockage plein ou refusé : le brouillon est un confort, pas une garantie */
            }
        }
        function restaurerBrouillon() {
            let b = {};
            try {
                b = JSON.parse(stockage?.getItem(cleBrouillon) ?? '{}');
            }
            catch {
                b = {};
            }
            inTitre.value = b.titre ?? '';
            inDesc.value = b.description ?? '';
            inEtapes.value = b.etapes ?? '';
            inAttendu.value = b.attendu ?? '';
            if (b.priorite && OPTIONS_PRIORITE_IK.some((o) => o.valeur === b.priorite)) {
                menuPrio.definirValeur(b.priorite);
            }
            tuiles.definir(tuiles.accepte(b.categorie) ? b.categorie : 'bug');
            majLibelleDescription();
        }
        restaurerBrouillon();
        form.addEventListener('input', sauverBrouillon);
        form.addEventListener('submit', (ev) => {
            ev.preventDefault();
            const rapport = {
                titre: inTitre.value.trim(),
                description: inDesc.value.trim(),
                categorie: tuiles.valeur(),
                priorite: menuPrio.valeur(),
                contexte: chkCtx.checked ? port.lireContexte?.() : undefined,
                capturePngDataUrl: annotateur.exporterPng() ?? undefined,
                etapes: inEtapes.value.trim() || undefined,
                attendu: inAttendu.value.trim() || undefined,
                piecesJointes: pieces.lire().length > 0 ? pieces.lire() : undefined,
            };
            if (rapport.titre.length < 3 || rapport.description.length < 5) {
                annoncer('Renseignez un titre (3 car. min.) et une description (5 car. min.).', true);
                return;
            }
            btnSubmit.disabled = true;
            void Promise.resolve(port.envoyer(rapport))
                .then(() => {
                if (detruit)
                    return;
                form.reset();
                menuPrio.definirValeur('normale');
                annotateur.effacerTout();
                annotateur.element.hidden = true;
                pieces.vider();
                try {
                    stockage?.removeItem(cleBrouillon);
                }
                catch {
                    /* sans effet */
                }
                tuiles.definir('bug');
                majLibelleDescription();
                annoncer('Signalement envoyé avec succès.', false);
                options.surSucces?.('Signalement envoyé.');
                majBadge();
            })
                .catch((err) => {
                if (detruit)
                    return;
                annoncer(err instanceof Error ? err.message : 'Envoi refusé.', true);
            })
                .finally(() => {
                if (!detruit)
                    btnSubmit.disabled = false;
            });
        });
        body.appendChild(form);
        modale.appendChild(head);
        modale.appendChild(body);
        fond.appendChild(modale);
        hote.appendChild(fond);
        return fond;
    }
    return {
        ouvrir() {
            if (detruit)
                return;
            if (!overlay)
                overlay = construire();
            const etait = ouvert;
            ouvert = true;
            majBadge();
            if (overlay) {
                overlay.hidden = false;
                overlay.querySelector('.ik-input')?.focus();
            }
            if (!etait)
                options.surEtat?.(true);
        },
        fermer,
        estOuvert: () => ouvert,
        rafraichir: () => majBadge(),
        detruire() {
            detruit = true;
            fermer();
            for (const fn of nettoyeurs)
                fn();
            nettoyeurs.length = 0;
            fermeursMenus.length = 0;
            overlay?.remove();
            overlay = null;
        },
    };
}

/**
 * Pastille ronde 52 px en bas à droite : un seul clic ouvre l'overlay complet (aucun menu intermédiaire).
 * Le badge n'existe que si `port.compterActionsRequises()` dépasse 0 : jamais de « 0 » affiché.
 */
function creerPastilleIncident(port, options = {}) {
    const hote = options.hote ?? document.body;
    const doc = hote.ownerDocument;
    const panneau = creerPanneauIncident(port, {
        ...options,
        hote,
        surMasquage(masque) {
            bouton.hidden = masque;
            options.surMasquage?.(masque);
        },
        surEtat(ouvert) {
            majEtat();
            options.surEtat?.(ouvert);
        },
    });
    const bouton = doc.createElement('button');
    bouton.type = 'button';
    bouton.className = `ik-pastille${options.classe ? ` ${options.classe}` : ''}`;
    bouton.setAttribute('aria-haspopup', 'dialog');
    const raccourci = options.raccourci ?? 'i';
    const badge = doc.createElement('span');
    badge.className = 'ik-badge ik-pastille-badge';
    badge.hidden = true;
    function majEtat() {
        const ouvert = panneau.estOuvert();
        const n = port.compterActionsRequises?.() ?? 0;
        bouton.replaceChildren(creerIconeIncident(doc, ouvert ? 'fermer' : 'pastille'));
        bouton.classList.toggle('is-ouverte', ouvert);
        bouton.setAttribute('aria-expanded', ouvert ? 'true' : 'false');
        const base = ouvert ? 'Fermer le signalement' : 'Signaler un incident';
        const suffixe = raccourci ? ` (Alt+${raccourci.toUpperCase()})` : '';
        bouton.setAttribute('aria-label', !ouvert && n > 0 ? `${base}${suffixe}, ${n} en attente` : `${base}${suffixe}`);
        badge.hidden = ouvert || !(n > 0);
        badge.textContent = n > 0 ? String(n) : '';
        if (!ouvert)
            bouton.appendChild(badge);
    }
    function basculer() {
        if (panneau.estOuvert())
            panneau.fermer();
        else
            panneau.ouvrir();
    }
    bouton.addEventListener('click', basculer);
    const surTouche = (ev) => {
        if (!raccourci || !ev.altKey || ev.ctrlKey || ev.metaKey)
            return;
        if (ev.key.toLowerCase() !== raccourci.toLowerCase() && ev.code !== `Key${raccourci.toUpperCase()}`)
            return;
        ev.preventDefault();
        basculer();
    };
    doc.addEventListener('keydown', surTouche);
    hote.appendChild(bouton);
    majEtat();
    return {
        element: bouton,
        basculer,
        ouvrir: () => panneau.ouvrir(),
        fermer: () => panneau.fermer(),
        estOuvert: () => panneau.estOuvert(),
        rafraichir() {
            panneau.rafraichir();
            majEtat();
        },
        detruire() {
            doc.removeEventListener('keydown', surTouche);
            panneau.detruire();
            bouton.remove();
        },
    };
}

const TYPES_ACCEPTES = /^(image\/(png|jpeg|webp|gif)|application\/pdf|text\/plain)$/;
function lireFichier(f) {
    return new Promise((ok, ko) => {
        const lecteur = new FileReader();
        lecteur.addEventListener('load', () => ok(String(lecteur.result)));
        lecteur.addEventListener('error', () => ko(new Error(`Lecture impossible : ${f.name}`)));
        lecteur.readAsDataURL(f);
    });
}
/** Zone de pièces jointes : glisser-déposer, coller (Ctrl/Cmd+V), parcourir, retrait. */
function creerZonePiecesJointes(doc, options = {}) {
    const maxPieces = options.maxPieces ?? 4;
    const maxOctets = (options.tailleMaxMo ?? 5) * 1024 * 1024;
    const pieces = [];
    const zone = doc.createElement('div');
    zone.className = 'ik-drop';
    zone.tabIndex = 0;
    zone.setAttribute('role', 'group');
    zone.setAttribute('aria-label', 'Pièces jointes');
    const invite = doc.createElement('div');
    invite.className = 'ik-drop-invite';
    invite.appendChild(creerIconeIncident(doc, 'piece'));
    const texte = doc.createElement('span');
    texte.className = 'ik-muted';
    texte.textContent = 'Glissez des fichiers ici, collez une image (Ctrl/Cmd+V) ou ';
    const parcourir = doc.createElement('button');
    parcourir.type = 'button';
    parcourir.className = 'ik-lien ik-lien-btn';
    parcourir.textContent = 'parcourez';
    texte.appendChild(parcourir);
    invite.appendChild(texte);
    const entree = doc.createElement('input');
    entree.type = 'file';
    entree.multiple = true;
    entree.accept = 'image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain';
    entree.hidden = true;
    const liste = doc.createElement('ul');
    liste.className = 'ik-drop-liste';
    zone.appendChild(invite);
    zone.appendChild(entree);
    zone.appendChild(liste);
    function rendre() {
        liste.replaceChildren();
        pieces.forEach((p, i) => {
            const li = doc.createElement('li');
            li.className = 'ik-drop-item';
            const nom = doc.createElement('span');
            nom.textContent = p.nom;
            const retirer = doc.createElement('button');
            retirer.type = 'button';
            retirer.className = 'ik-btn ik-btn-mini';
            retirer.setAttribute('aria-label', `Retirer ${p.nom}`);
            retirer.appendChild(creerIconeIncident(doc, 'fermer'));
            retirer.addEventListener('click', () => {
                pieces.splice(i, 1);
                rendre();
                options.surChangement?.();
            });
            li.appendChild(nom);
            li.appendChild(retirer);
            liste.appendChild(li);
        });
    }
    async function ajouterFichiers(fichiers) {
        for (const f of Array.from(fichiers)) {
            if (pieces.length >= maxPieces) {
                options.surErreur?.(`Au plus ${maxPieces} pièces jointes.`);
                break;
            }
            if (!TYPES_ACCEPTES.test(f.type)) {
                options.surErreur?.(`Type de fichier non accepté : ${f.name}.`);
                continue;
            }
            if (f.size > maxOctets) {
                options.surErreur?.(`${f.name} dépasse ${options.tailleMaxMo ?? 5} Mo.`);
                continue;
            }
            try {
                pieces.push({ nom: f.name || 'capture.png', typeMime: f.type, dataUrl: await lireFichier(f) });
            }
            catch (err) {
                options.surErreur?.(err instanceof Error ? err.message : 'Lecture impossible.');
            }
        }
        rendre();
        options.surChangement?.();
    }
    function gererPresse(ev) {
        if (ev.defaultPrevented)
            return;
        const fichiers = Array.from(ev.clipboardData?.files ?? []);
        if (fichiers.length === 0)
            return;
        ev.preventDefault();
        void ajouterFichiers(fichiers);
    }
    parcourir.addEventListener('click', () => entree.click());
    entree.addEventListener('change', () => {
        void ajouterFichiers(entree.files ?? []);
        entree.value = '';
    });
    zone.addEventListener('dragover', (ev) => {
        ev.preventDefault();
        zone.classList.add('is-survol');
    });
    zone.addEventListener('dragleave', () => zone.classList.remove('is-survol'));
    zone.addEventListener('drop', (ev) => {
        ev.preventDefault();
        zone.classList.remove('is-survol');
        void ajouterFichiers(ev.dataTransfer?.files ?? []);
    });
    zone.addEventListener('paste', gererPresse);
    return {
        element: zone,
        lire: () => pieces.slice(),
        vider() {
            pieces.length = 0;
            rendre();
        },
        ajouterFichiers,
        gererPresse,
    };
}

/**
 * Deux boutons (fenêtre, zone) et l'annotateur. L'overlay se masque, la capture se fait sur l'écran propre,
 * puis l'overlay revient avec l'image prête à annoter.
 */
function creerZoneCaptureIncident(doc, hote, port, hooks) {
    const annotateur = creerAnnotateurCapture(doc, {
        surRecapturer: () => void capturer('fenetre'),
        surRetirer: () => undefined,
    });
    annotateur.element.hidden = true;
    const racine = doc.createElement('div');
    racine.className = 'ik-field is-full';
    const barre = doc.createElement('div');
    barre.className = 'ik-actions';
    const boutons = [];
    function bouton(libelle, icone, mode) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'ik-btn ik-btn-ico';
        b.dataset.capture = mode;
        b.appendChild(creerIconeIncident(doc, icone));
        b.appendChild(doc.createTextNode(libelle));
        b.addEventListener('click', () => void capturer(mode));
        boutons.push(b);
        barre.appendChild(b);
    }
    bouton('Capturer la fenêtre', 'capture-fenetre', 'fenetre');
    bouton('Capturer une zone', 'capture-zone', 'zone');
    async function capturer(mode) {
        for (const b of boutons)
            b.disabled = true;
        hooks.masquerOverlay(true);
        let image = null;
        let erreur = '';
        try {
            let choix = { mode: 'fenetre' };
            if (mode === 'zone')
                choix = await choisirZoneCapture(doc, hote);
            if (choix) {
                await attendreRetraitInterface(80);
                const brute = port.capturerEcran ? await port.capturerEcran() : await capturerEcranNavigateur(doc);
                if (!brute)
                    erreur = 'Capture indisponible dans ce navigateur.';
                else if (choix.mode === 'zone') {
                    const vue = doc.defaultView;
                    image = await decouperCapture(doc, brute, choix.zone, { largeur: vue?.innerWidth || 1, hauteur: vue?.innerHeight || 1 });
                }
                else
                    image = brute;
            }
        }
        catch (err) {
            erreur = err instanceof Error ? err.message : 'Capture annulée ou refusée.';
        }
        hooks.masquerOverlay(false);
        if (hooks.estDetruit())
            return;
        for (const b of boutons)
            b.disabled = false;
        if (image) {
            annotateur.chargerImage(image);
            annotateur.element.hidden = false;
            hooks.effacerMessage();
        }
        else if (erreur)
            hooks.annoncerErreur(erreur);
    }
    racine.appendChild(barre);
    racine.appendChild(annotateur.element);
    return { element: racine, annotateur };
}

const TUILES = [
    { valeur: 'bug', libelle: 'Bug', icone: 'cat-bug', teinte: 'err' },
    { valeur: 'amelioration', libelle: 'Amélioration', icone: 'cat-amelioration', teinte: 'accent' },
    { valeur: 'question', libelle: 'Question', icone: 'cat-question', teinte: 'ok' },
];
const TUILE_SECURITE = { valeur: 'securite', libelle: 'Sécurité', icone: 'cat-securite', teinte: 'warn' };
/** Tuiles visuelles Bug, Amélioration, Question (et Sécurité sur demande), exposées comme un groupe radio. */
function creerTuilesCategorie(doc, inclureSecurite, surChoix) {
    const liste = inclureSecurite ? [...TUILES, TUILE_SECURITE] : TUILES;
    let courante = 'bug';
    const groupe = doc.createElement('div');
    groupe.className = 'ik-tuiles is-full';
    groupe.setAttribute('role', 'radiogroup');
    groupe.setAttribute('aria-label', 'Type de signalement');
    const boutons = new Map();
    function maj() {
        for (const [cle, b] of boutons) {
            b.className = `ik-tuile${cle === courante ? ' is-active' : ''}`;
            b.setAttribute('aria-checked', cle === courante ? 'true' : 'false');
        }
    }
    for (const t of liste) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.dataset.categorie = t.valeur;
        b.appendChild(creerIconeIncident(doc, t.icone, t.teinte));
        const l = doc.createElement('span');
        l.textContent = t.libelle;
        b.appendChild(l);
        b.addEventListener('click', () => {
            courante = t.valeur;
            maj();
            surChoix(courante);
        });
        boutons.set(t.valeur, b);
        groupe.appendChild(b);
    }
    maj();
    return {
        element: groupe,
        valeur: () => courante,
        definir(c) {
            courante = c;
            maj();
        },
        accepte: (c) => liste.some((t) => t.valeur === c),
    };
}

function estAdminActif(opt) {
    if (typeof opt === 'function')
        return Boolean(opt());
    return Boolean(opt);
}
/**
 * Section Paramètres pure (1.5.0) : vue unique pour l'administrateur, sans onglet Tickets ni bouton « Signaler ».
 * Contenu : carte Liaison Kairn en tête, paramètres de déclaration, de purge et de ton, puis « Enregistrer les réglages ».
 */
function creerSectionReglagesIncidents(port, options = {}) {
    return creerSectionIncidents(port, {
        titre: 'Incidents & Support',
        description: 'Liaison Kairn, collecte technique masquée, purge des pièces et ton des réponses.',
        ...options,
        modeReglagesUniquement: true,
    });
}
function creerSectionIncidents(port, options = {}) {
    const reglagesSeuls = Boolean(options.modeReglagesUniquement);
    return {
        id: options.id ?? 'incidents',
        titre: options.titre ?? 'Incidents & Support',
        description: options.description ?? 'Collecte technique masquée, purge automatique des pièces et suivi des tickets.',
        groupe: options.groupe ?? 'Administration',
        icone: 'bug',
        ordre: options.ordre ?? 38,
        motsCles: ['incident', 'bug', 'ticket', 'signalement', 'capture', 'support', 'purge', 'masquage'],
        visible: port.visible ? () => Boolean(port.visible?.()) : undefined,
        badge: () => {
            if (reglagesSeuls)
                return undefined;
            const ouverts = port.lister().filter((x) => x.statut === 'nouveau' || x.statut === 'en_cours').length;
            return ouverts > 0 ? String(ouverts) : undefined;
        },
        monter(conteneur, contexte) {
            let detruit = false;
            let onglet = reglagesSeuls ? 'reglages' : 'tickets';
            let msgTxt = '';
            let msgErr = false;
            const nettoyeurs = [];
            const textesBrouillons = new Map();
            const etatPont = { manuelOuvert: false, code: '' };
            function nettoyerMenus() {
                for (const fn of nettoyeurs)
                    fn();
                nettoyeurs.length = 0;
            }
            function annoncer(texte, erreur) {
                msgTxt = texte;
                msgErr = erreur;
                options.surNotification?.(texte, erreur);
                rendre();
            }
            async function agir(action, succes, echec) {
                try {
                    await action();
                    if (detruit)
                        return;
                    annoncer(typeof succes === 'function' ? succes() : succes, false);
                    contexte.rafraichirNavigation();
                }
                catch (err) {
                    if (!detruit)
                        annoncer(err instanceof Error ? err.message : echec, true);
                }
            }
            function rendre() {
                if (detruit)
                    return;
                nettoyerMenus();
                const doc = conteneur.ownerDocument;
                const pile = doc.createElement('div');
                pile.className = 'ik-stack';
                const top = doc.createElement('div');
                top.className = 'ik-row';
                const tabs = doc.createElement('div');
                tabs.className = 'ik-tabs';
                const admin = estAdminActif(options.estAdmin);
                if (reglagesSeuls) {
                    onglet = 'reglages';
                    if (!admin) {
                        const refus = doc.createElement('div');
                        refus.className = 'ik-muted';
                        refus.textContent = 'Ces réglages sont réservés aux administrateurs.';
                        conteneur.replaceChildren(refus);
                        return;
                    }
                }
                else if (!admin && onglet === 'reglages')
                    onglet = 'tickets';
                const defs = admin
                    ? [
                        ['tickets', 'Tickets'],
                        ['reglages', 'Paramètres de collecte'],
                    ]
                    : [['tickets', 'Tickets']];
                for (const [idTab, lib] of defs) {
                    const b = doc.createElement('button');
                    b.type = 'button';
                    b.className = `ik-tab${onglet === idTab ? ' is-active' : ''}`;
                    b.textContent = lib;
                    b.addEventListener('click', () => {
                        onglet = idTab;
                        rendre();
                    });
                    tabs.appendChild(b);
                }
                if (!reglagesSeuls)
                    top.appendChild(tabs);
                if (port.ouvrirDeclaration && !reglagesSeuls) {
                    const btnNew = doc.createElement('button');
                    btnNew.type = 'button';
                    btnNew.className = 'ik-btn is-primary';
                    btnNew.textContent = 'Signaler un incident';
                    btnNew.addEventListener('click', () => port.ouvrirDeclaration?.());
                    top.appendChild(btnNew);
                }
                if (!reglagesSeuls)
                    pile.appendChild(top);
                if (msgTxt) {
                    const m = doc.createElement('div');
                    m.className = `ik-msg${msgErr ? ' is-err' : ''}`;
                    m.setAttribute('role', 'status');
                    m.textContent = msgTxt;
                    pile.appendChild(m);
                }
                if (onglet === 'tickets') {
                    const carte = doc.createElement('div');
                    carte.className = 'ik-card';
                    const head = doc.createElement('div');
                    head.className = 'ik-row';
                    const t = doc.createElement('span');
                    t.className = 'ik-title';
                    t.textContent = 'Tickets récents';
                    const liste = port.lister();
                    const c = doc.createElement('span');
                    c.className = 'ik-pill';
                    c.textContent = `${liste.length}`;
                    head.appendChild(t);
                    head.appendChild(c);
                    carte.appendChild(head);
                    const zone = doc.createElement('div');
                    zone.className = 'ik-list';
                    if (liste.length === 0) {
                        const vide = doc.createElement('div');
                        vide.className = 'ik-muted';
                        vide.textContent = 'Aucun incident déclaré.';
                        zone.appendChild(vide);
                    }
                    for (const inc of liste) {
                        const item = doc.createElement('div');
                        item.className = 'ik-item';
                        const g = doc.createElement('div');
                        const titre = doc.createElement('div');
                        titre.className = 'ik-title';
                        titre.textContent = `${inc.numero} · ${inc.titre}`;
                        const metaRow = doc.createElement('div');
                        metaRow.className = 'ik-meta-row';
                        metaRow.appendChild(creerBadgeMetaIncident(doc, OPTIONS_CATEGORIE_IK, inc.categorie));
                        metaRow.appendChild(creerBadgeMetaIncident(doc, OPTIONS_PRIORITE_IK, inc.priorite));
                        const sub = doc.createElement('span');
                        sub.className = 'ik-muted';
                        sub.textContent = `${inc.auteurNom} · ${inc.creeLe.slice(0, 10)}`;
                        metaRow.appendChild(sub);
                        if (inc.liaisonRoadmap)
                            metaRow.appendChild(creerBadgeLiaisonRoadmap(doc, inc.liaisonRoadmap));
                        g.appendChild(titre);
                        g.appendChild(metaRow);
                        const d = doc.createElement('div');
                        d.className = 'ik-actions';
                        if (admin && port.changerStatut) {
                            const menuSt = creerMenuChoixIncident(doc, {
                                options: OPTIONS_STATUT_IK,
                                valeurInitiale: inc.statut,
                                ariaLabel: `Statut de ${inc.numero}`,
                                compact: true,
                                alignerDroite: true,
                                surChangement(suivant, precedent) {
                                    menuSt.definirDesactive(true);
                                    void Promise.resolve(port.changerStatut?.(inc.id, suivant))
                                        .then(() => {
                                        if (detruit)
                                            return;
                                        msgTxt = `Statut de ${inc.numero} mis à jour.`;
                                        msgErr = false;
                                        options.surNotification?.(msgTxt, false);
                                        rendre();
                                        contexte.rafraichirNavigation();
                                    })
                                        .catch((err) => {
                                        if (detruit)
                                            return;
                                        menuSt.definirValeur(precedent);
                                        msgTxt = err instanceof Error ? err.message : 'Changement de statut refusé.';
                                        msgErr = true;
                                        options.surNotification?.(msgTxt, true);
                                        rendre();
                                    })
                                        .finally(() => {
                                        if (!detruit)
                                            menuSt.definirDesactive(false);
                                    });
                                },
                            });
                            nettoyeurs.push(() => menuSt.detruire());
                            d.appendChild(menuSt.element);
                        }
                        else {
                            d.appendChild(creerBadgeMetaIncident(doc, OPTIONS_STATUT_IK, inc.statut));
                        }
                        item.appendChild(g);
                        item.appendChild(d);
                        zone.appendChild(item);
                        const brouillon = inc.brouillonReponse;
                        if (admin && brouillon?.statut === 'brouillon' && port.validerBrouillon) {
                            zone.appendChild(creerBandeauBrouillon(doc, inc.numero, brouillon, {
                                valider: (message) => agir(async () => {
                                    await port.validerBrouillon?.(inc.id, message);
                                    textesBrouillons.delete(inc.id);
                                }, `Réponse publiée sur ${inc.numero}.`, 'Publication refusée.'),
                                rejeter: () => agir(() => port.rejeterBrouillon?.(inc.id), `Brouillon de ${inc.numero} ignoré.`, 'Action refusée.'),
                                texteEnCours: textesBrouillons.get(inc.id),
                                surSaisie: (texte) => textesBrouillons.set(inc.id, texte),
                            }));
                        }
                    }
                    carte.appendChild(zone);
                    pile.appendChild(carte);
                }
                else {
                    const r = port.lireReglages();
                    const carte = doc.createElement('div');
                    carte.className = 'ik-card';
                    const t = doc.createElement('span');
                    t.className = 'ik-title';
                    t.textContent = 'Paramètres de déclaration et de purge';
                    carte.appendChild(t);
                    const form = doc.createElement('form');
                    form.className = 'ik-grid';
                    const collecte = creerChampsReglagesCollecte(doc, r);
                    const ton = creerChampTonReponse(doc, r);
                    const appairage = port.appairerKairn
                        ? {
                            etat: etatPont,
                            actions: {
                                connecter: (code) => agir(async () => {
                                    await port.appairerKairn?.(code);
                                    etatPont.code = '';
                                }, () => messageConnexionKairn(port.lireReglages()), 'Appairage refusé.'),
                                deconnecter: () => agir(() => port.deconnecterKairn?.(), 'Pont Kairn déconnecté.', 'Déconnexion refusée.'),
                            },
                        }
                        : undefined;
                    // Liaison Kairn en tête d'onglet : l'état connecté et « Déconnecter » restent visibles sans défiler.
                    const pont = creerCarteLiaisonKairn(doc, r, appairage, (bouton) => enregistrer(bouton));
                    pile.appendChild(pont.carte);
                    const acts = doc.createElement('div');
                    acts.className = 'ik-actions is-full';
                    const btnSave = doc.createElement('button');
                    btnSave.type = 'submit';
                    btnSave.className = 'ik-btn is-primary';
                    btnSave.textContent = 'Enregistrer les réglages';
                    acts.appendChild(btnSave);
                    for (const champ of collecte.champs)
                        form.appendChild(champ);
                    form.appendChild(ton.champ);
                    form.appendChild(acts);
                    // Les deux boutons enregistrent l'ensemble : réglages de collecte et liaison Kairn.
                    function enregistrer(bouton) {
                        const suivants = {
                            ...collecte.lire(),
                            maxPiecesParTicket: r.maxPiecesParTicket,
                            tonReponse: ton.lire(),
                            ...pont.lire(),
                        };
                        bouton.disabled = true;
                        void Promise.resolve(port.enregistrerReglages?.(suivants))
                            .then(() => {
                            if (detruit)
                                return;
                            msgTxt = 'Réglages de déclaration enregistrés.';
                            msgErr = false;
                            options.surNotification?.(msgTxt, false);
                            rendre();
                        })
                            .catch((err) => {
                            if (detruit)
                                return;
                            msgTxt = err instanceof Error ? err.message : 'Enregistrement refusé.';
                            msgErr = true;
                            rendre();
                        })
                            .finally(() => {
                            if (!detruit)
                                bouton.disabled = false;
                        });
                    }
                    form.addEventListener('submit', (ev) => {
                        ev.preventDefault();
                        enregistrer(btnSave);
                    });
                    carte.appendChild(form);
                    pile.appendChild(carte);
                }
                conteneur.replaceChildren(pile);
            }
            rendre();
            return {
                rafraichir: rendre,
                detruire() {
                    detruit = true;
                    nettoyerMenus();
                    conteneur.replaceChildren();
                },
            };
        },
    };
}

/** Lien http(s) absolu seulement : jamais javascript:, data: ni chemin relatif. */
function lienSur(brut) {
    if (!brut)
        return '';
    try {
        const u = new URL(brut);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
    }
    catch {
        return '';
    }
}
function lienExterne(doc, url, texte, classe) {
    const a = doc.createElement('a');
    a.className = classe;
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = texte;
    return a;
}
/** Pastille « Lot Kairn RM-33A · en prod », cliquable vers le lot si son adresse est sûre. */
function creerBadgeLiaisonRoadmap(doc, liaison) {
    const statut = liaison.lotStatut ? ` · ${liaison.lotStatut.replace(/_/g, ' ')}` : '';
    const texte = liaison.lotId ? `Lot Kairn ${liaison.lotId}${statut}` : 'Suivi dans Kairn';
    const url = lienSur(liaison.lotUrl);
    const el = url ? lienExterne(doc, url, texte, 'ik-pill is-tone-accent ik-liaison') : doc.createElement('span');
    if (!url) {
        el.className = 'ik-pill is-tone-accent ik-liaison';
        el.textContent = texte;
    }
    else {
        el.setAttribute('aria-label', `Ouvrir ${liaison.lotId ? `le lot ${liaison.lotId}` : 'le suivi'} dans Kairn`);
    }
    return el;
}
/** Bandeau privé « Brouillon prêt à valider » : rien n'est publié sans clic humain. */
function creerBandeauBrouillon(doc, numero, brouillon, actions) {
    const bloc = doc.createElement('div');
    bloc.className = 'ik-brouillon';
    bloc.setAttribute('role', 'group');
    bloc.setAttribute('aria-label', `Brouillon de réponse pour ${numero}`);
    const tete = doc.createElement('div');
    tete.className = 'ik-row';
    const titre = doc.createElement('span');
    titre.className = 'ik-title';
    titre.textContent = 'Brouillon prêt à valider';
    tete.appendChild(titre);
    const origine = doc.createElement('span');
    origine.className = 'ik-muted';
    const lot = brouillon.lotId ? ` depuis le lot ${brouillon.lotId}${brouillon.lotTitre ? ` (${brouillon.lotTitre})` : ''}` : '';
    origine.textContent = brouillon.source === 'kairn_en_prod' ? `Préparé par Kairn${lot}` : `Préparé manuellement${lot}`;
    tete.appendChild(origine);
    bloc.appendChild(tete);
    const liens = doc.createElement('div');
    liens.className = 'ik-actions';
    const ecran = lienSur(brouillon.ecranUrl);
    const preuve = lienSur(brouillon.preuveUrl);
    if (ecran)
        liens.appendChild(lienExterne(doc, ecran, "Ouvrir l'écran concerné", 'ik-lien'));
    if (preuve)
        liens.appendChild(lienExterne(doc, preuve, 'Voir la preuve', 'ik-lien'));
    if (liens.childElementCount > 0)
        bloc.appendChild(liens);
    const zone = doc.createElement('textarea');
    zone.className = 'ik-textarea';
    zone.value = actions.texteEnCours ?? brouillon.message;
    zone.addEventListener('input', () => actions.surSaisie?.(zone.value));
    zone.setAttribute('aria-label', `Texte de la réponse pour ${numero}`);
    bloc.appendChild(zone);
    const boutons = doc.createElement('div');
    boutons.className = 'ik-actions';
    const valider = doc.createElement('button');
    valider.type = 'button';
    valider.className = 'ik-btn is-primary';
    valider.textContent = 'Valider et publier';
    const ignorer = doc.createElement('button');
    ignorer.type = 'button';
    ignorer.className = 'ik-btn';
    ignorer.textContent = 'Ignorer';
    boutons.appendChild(valider);
    boutons.appendChild(ignorer);
    bloc.appendChild(boutons);
    function verrouiller(etat) {
        valider.disabled = etat;
        ignorer.disabled = etat;
        zone.disabled = etat;
    }
    function lancer(action) {
        verrouiller(true);
        void action().finally(() => {
            if (bloc.isConnected)
                verrouiller(false);
        });
    }
    valider.addEventListener('click', () => {
        if (!zone.value.trim()) {
            zone.focus();
            return;
        }
        lancer(() => actions.valider(zone.value.trim()));
    });
    ignorer.addEventListener('click', () => lancer(() => actions.rejeter()));
    return bloc;
}
function champTexte(doc, libelle, valeur, type = 'text') {
    const champ = doc.createElement('label');
    champ.className = 'ik-field';
    const l = doc.createElement('span');
    l.className = 'ik-label';
    l.textContent = libelle;
    const saisie = doc.createElement('input');
    saisie.type = type;
    saisie.className = 'ik-input';
    saisie.value = valeur;
    champ.appendChild(l);
    champ.appendChild(saisie);
    return { champ, saisie };
}
let numeroBlocManuel = 0;
function bouton(doc, texte, classe) {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = classe;
    b.textContent = texte;
    return b;
}
function verrouillerPendant(boutons, action) {
    for (const b of boutons)
        b.disabled = true;
    void action().finally(() => {
        for (const b of boutons)
            if (b.isConnected)
                b.disabled = false;
    });
}
function creerBlocAppairage(doc, r, actions, etat) {
    const bloc = doc.createElement('div');
    bloc.className = 'ik-pont';
    // Connecté dès que Kairn peut appeler l'application, même si l'envoi des tickets a été suspendu à la main.
    if (r.pontKairnJetonEntrantConfigure || (r.pontKairnActif && r.pontKairnJetonConfigure)) {
        const ligne = doc.createElement('div');
        ligne.className = 'ik-row';
        const etiquette = doc.createElement('span');
        etiquette.className = 'ik-pill is-tone-ok';
        etiquette.textContent = `Connecté à Kairn · ${r.pontKairnProjetId || 'projet'}`;
        const adresse = doc.createElement('span');
        adresse.className = 'ik-muted';
        adresse.textContent = (r.pontKairnUrl ?? '').replace(/\/+$/, '');
        const etatConnexion = doc.createElement('div');
        etatConnexion.className = 'ik-pont-etat';
        etatConnexion.append(etiquette, adresse);
        const deconnecter = bouton(doc, 'Déconnecter', 'ik-btn');
        deconnecter.addEventListener('click', () => verrouillerPendant([deconnecter], () => actions.deconnecter()));
        ligne.append(etatConnexion, deconnecter);
        bloc.appendChild(ligne);
        if (!r.pontKairnActif) {
            const pause = doc.createElement('span');
            pause.className = 'ik-muted';
            pause.textContent = "Envoi des tickets vers Kairn suspendu (réglages manuels). Kairn garde l'accès aux captures.";
            bloc.appendChild(pause);
        }
        return bloc;
    }
    const champ = champTexte(doc, "Code d'appairage Kairn", etat.code);
    champ.saisie.autocomplete = 'off';
    champ.saisie.spellcheck = false;
    champ.saisie.placeholder = 'kairn_pair_v1...';
    const aide = doc.createElement('span');
    aide.className = 'ik-muted';
    aide.textContent = 'Créez un code dans Kairn > Paramètres > Projets (puis choisissez le projet).';
    const connecter = bouton(doc, 'Connecter à Kairn', 'ik-btn is-primary');
    const lancer = () => {
        const code = champ.saisie.value.trim();
        if (!code) {
            champ.saisie.focus();
            return;
        }
        verrouillerPendant([connecter], () => actions.connecter(code));
    };
    champ.saisie.addEventListener('input', () => {
        etat.code = champ.saisie.value;
    });
    champ.saisie.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter')
            return;
        ev.preventDefault(); // la touche Entrée ne doit pas enregistrer tout le formulaire
        lancer();
    });
    connecter.addEventListener('click', lancer);
    const actionsLigne = doc.createElement('div');
    actionsLigne.className = 'ik-actions';
    actionsLigne.appendChild(connecter);
    bloc.append(champ.champ, aide, actionsLigne);
    return bloc;
}
/**
 * Champs « Pont vers Kairn » du formulaire de réglages. Le jeton actuel n'est jamais affiché.
 * Avec `appairage`, le code d'appairage passe en premier et les champs manuels vont dans un bloc repliable.
 */
function creerChampsPontKairn(doc, r, appairage, piedManuel) {
    const manuel = creerChampsManuels(doc, r);
    if (piedManuel)
        manuel.elements.push(piedManuel);
    if (!appairage)
        return manuel;
    const blocManuel = doc.createElement('div');
    blocManuel.className = 'ik-grid ik-pont-manuel';
    blocManuel.id = `ik-pont-manuel-${++numeroBlocManuel}`;
    blocManuel.hidden = !appairage.etat.manuelOuvert;
    for (const el of manuel.elements)
        blocManuel.appendChild(el);
    const bascule = bouton(doc, 'Réglages manuels (avancé)', 'ik-btn ik-bascule');
    bascule.setAttribute('aria-controls', blocManuel.id);
    bascule.setAttribute('aria-expanded', String(appairage.etat.manuelOuvert));
    bascule.addEventListener('click', () => {
        appairage.etat.manuelOuvert = !appairage.etat.manuelOuvert;
        blocManuel.hidden = !appairage.etat.manuelOuvert;
        bascule.setAttribute('aria-expanded', String(appairage.etat.manuelOuvert));
    });
    const ligneBascule = doc.createElement('div');
    ligneBascule.className = 'ik-actions is-full';
    ligneBascule.appendChild(bascule);
    return {
        elements: [creerBlocAppairage(doc, r, appairage.actions, appairage.etat), ligneBascule, blocManuel],
        lire: manuel.lire,
    };
}
function creerChampsManuels(doc, r) {
    const actif = doc.createElement('label');
    actif.className = 'ik-check is-full';
    const caseActif = doc.createElement('input');
    caseActif.type = 'checkbox';
    caseActif.checked = Boolean(r.pontKairnActif);
    actif.appendChild(caseActif);
    actif.appendChild(doc.createTextNode('Transmettre les tickets à la roadmap Kairn (sans les captures)'));
    const url = champTexte(doc, 'Adresse du serveur Kairn', r.pontKairnUrl ?? '', 'url');
    url.saisie.placeholder = 'https://roadmap.exemple.fr';
    const projet = champTexte(doc, 'Identifiant du projet Kairn', r.pontKairnProjetId ?? '');
    const jeton = champTexte(doc, 'Jeton du pont Kairn', '', 'password');
    jeton.champ.classList.add('is-full');
    jeton.saisie.autocomplete = 'new-password';
    jeton.saisie.placeholder = r.pontKairnJetonConfigure ? 'Jeton enregistré : laisser vide pour le conserver' : 'Coller le jeton fourni par Kairn';
    const effacer = doc.createElement('label');
    effacer.className = 'ik-check is-full';
    const caseEffacer = doc.createElement('input');
    caseEffacer.type = 'checkbox';
    effacer.appendChild(caseEffacer);
    effacer.appendChild(doc.createTextNode('Supprimer le jeton enregistré'));
    return {
        elements: r.pontKairnJetonConfigure ? [actif, url.champ, projet.champ, jeton.champ, effacer] : [actif, url.champ, projet.champ, jeton.champ],
        lire() {
            const suivants = {
                pontKairnActif: caseActif.checked,
                pontKairnUrl: url.saisie.value.trim(),
                pontKairnProjetId: projet.saisie.value.trim(),
            };
            const nouveauJeton = jeton.saisie.value.trim();
            if (nouveauJeton)
                suivants.pontKairnJeton = nouveauJeton;
            else if (caseEffacer.checked)
                suivants.pontKairnJeton = null;
            return suivants;
        },
    };
}
/** Message de confirmation après appairage, lu dans les réglages mis à jour. */
function messageConnexionKairn(r) {
    const adresse = (r.pontKairnUrl ?? '').replace(/\/+$/, '');
    return adresse ? `Connecté à Kairn : ${adresse} (${r.pontKairnProjetId || 'projet'}).` : 'Connecté à Kairn.';
}
/** Carte « Liaison Kairn », placée en tête de l'onglet des réglages. Son bouton enregistre aussi les champs manuels. */
function creerCarteLiaisonKairn(doc, r, appairage, surEnregistrer) {
    const carte = doc.createElement('div');
    carte.className = 'ik-card';
    const titre = doc.createElement('span');
    titre.className = 'ik-title';
    titre.textContent = 'Liaison Kairn';
    const enregistrer = bouton(doc, 'Enregistrer la liaison', 'ik-btn');
    enregistrer.addEventListener('click', () => surEnregistrer(enregistrer));
    const pied = doc.createElement('div');
    pied.className = 'ik-actions is-full';
    pied.appendChild(enregistrer);
    const champs = creerChampsPontKairn(doc, r, appairage, pied);
    const grille = doc.createElement('div');
    grille.className = 'ik-grid';
    for (const el of champs.elements)
        grille.appendChild(el);
    carte.append(titre, grille);
    return { carte, lire: champs.lire };
}
const TONS_REPONSE_UI = [
    ['vouvoiement', 'Vouvoiement'],
    ['tutoiement', 'Tutoiement'],
    ['neutre', 'Neutre'],
];
/** Sélecteur « Ton des réponses aux utilisateurs », transmis à Kairn pour la rédaction des brouillons. */
function creerChampTonReponse(doc, r) {
    const champ = doc.createElement('label');
    champ.className = 'ik-field';
    const libelle = doc.createElement('span');
    libelle.className = 'ik-label';
    libelle.textContent = 'Ton des réponses aux utilisateurs';
    const choix = doc.createElement('select');
    choix.className = 'ik-select';
    for (const [valeur, texte] of TONS_REPONSE_UI) {
        const option = doc.createElement('option');
        option.value = valeur;
        option.textContent = texte;
        choix.appendChild(option);
    }
    choix.value = TONS_REPONSE_UI.some(([v]) => v === r.tonReponse) ? String(r.tonReponse) : 'vouvoiement';
    champ.append(libelle, choix);
    return { champ, lire: () => choix.value };
}

/** Champs de collecte, de purge et de masquage du formulaire de réglages. */
function creerChampsReglagesCollecte(doc, r) {
    const fAuto = doc.createElement('label');
    fAuto.className = 'ik-check is-full';
    const inAuto = doc.createElement('input');
    inAuto.type = 'checkbox';
    inAuto.checked = r.collecteContexteAuto;
    fAuto.appendChild(inAuto);
    fAuto.appendChild(doc.createTextNode('Collecter automatiquement les erreurs console et appels réseau'));
    const fCap = doc.createElement('label');
    fCap.className = 'ik-check is-full';
    const inCap = doc.createElement('input');
    inCap.type = 'checkbox';
    inCap.checked = r.captureEcranActive;
    fCap.appendChild(inCap);
    fCap.appendChild(doc.createTextNode("Autoriser les captures d'écran annotables"));
    const fRet = doc.createElement('label');
    fRet.className = 'ik-field';
    const lRet = doc.createElement('span');
    lRet.className = 'ik-label';
    lRet.textContent = 'Purge des pièces closes (jours)';
    const inRet = doc.createElement('input');
    inRet.type = 'number';
    inRet.min = '7';
    inRet.max = '3650';
    inRet.className = 'ik-input';
    inRet.value = String(r.retentionPiecesJours);
    fRet.appendChild(lRet);
    fRet.appendChild(inRet);
    const fMo = doc.createElement('label');
    fMo.className = 'ik-field';
    const lMo = doc.createElement('span');
    lMo.className = 'ik-label';
    lMo.textContent = 'Poids maximal par pièce (Mo)';
    const inMo = doc.createElement('input');
    inMo.type = 'number';
    inMo.min = '1';
    inMo.max = '25';
    inMo.className = 'ik-input';
    inMo.value = String(r.tailleMaxPieceMo);
    fMo.appendChild(lMo);
    fMo.appendChild(inMo);
    const fMots = doc.createElement('label');
    fMots.className = 'ik-field is-full';
    const lMots = doc.createElement('span');
    lMots.className = 'ik-label';
    lMots.textContent = 'Mots-clés métier supplémentaires à masquer (virgules ; socle sécurité toujours actif)';
    const inMots = doc.createElement('input');
    inMots.className = 'ik-input';
    inMots.placeholder = 'ex. siren, nir, dossier_client';
    inMots.value = r.motsClesMasquesSup.join(', ');
    fMots.appendChild(lMots);
    fMots.appendChild(inMots);
    const fHook = doc.createElement('label');
    fHook.className = 'ik-field is-full';
    const lHook = doc.createElement('span');
    lHook.className = 'ik-label';
    lHook.textContent = "Webhook ou e-mail d'alerte nouveaux tickets (optionnel)";
    const inHook = doc.createElement('input');
    inHook.className = 'ik-input';
    inHook.placeholder = 'https://... ou support@domaine.fr';
    inHook.value = r.webhookAlerte;
    fHook.appendChild(lHook);
    fHook.appendChild(inHook);
    return {
        champs: [fAuto, fCap, fRet, fMo, fMots, fHook],
        lire: () => ({
            collecteContexteAuto: inAuto.checked,
            captureEcranActive: inCap.checked,
            retentionPiecesJours: Math.max(7, Number(inRet.value) || 90),
            tailleMaxPieceMo: Math.max(1, Number(inMo.value) || 5),
            motsClesMasquesSup: inMots.value
                .split(',')
                .map((x) => x.trim().toLowerCase())
                .filter((x) => x.length >= 2),
            webhookAlerte: inHook.value.trim(),
        }),
    };
}

const JOUR_MS = 86_400_000;
function dateReferenceIk(r) {
    return r.dernierEchangeLe ?? r.creeLe;
}
function estNonLuIk(r) {
    return r.lu === false;
}
function estAFaireIk(r) {
    return r.statutMetier === 'a_tester' || r.statutMetier === 'a_repondre';
}
/** Récent : non lu, ou dernier échange dans la fenêtre (7 jours par défaut). */
function estMisAJourRecemmentIk(r, maintenant, jours = 7) {
    if (estNonLuIk(r))
        return true;
    const t = Date.parse(dateReferenceIk(r));
    return Number.isFinite(t) && maintenant - t <= jours * JOUR_MS && r.dernierEchangeLe !== undefined;
}
function libelleStatutIk(r) {
    if (r.statutMetier === 'a_tester')
        return 'À tester';
    if (r.statutMetier === 'a_repondre')
        return 'À vous de répondre';
    return OPTIONS_STATUT_IK.find((o) => o.valeur === r.statut)?.libelle ?? r.statut;
}
function initialesIk(nom) {
    const mots = nom.trim().split(/\s+/).filter(Boolean);
    if (mots.length === 0)
        return '?';
    const lettres = mots.length === 1 ? mots[0].slice(0, 2) : mots[0][0] + mots[mots.length - 1][0];
    return lettres.toUpperCase();
}
function dateCourteIk(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: 'short' });
}
/** Un compteur à 0 n'est jamais affiché : « Mises à jour » et non « Mises à jour (0) ». */
function libelleAvecCompteurIk(libelle, n) {
    return n > 0 ? `${libelle} (${n})` : libelle;
}
function compterBoiteIk(liste, maintenant, jours = 7) {
    return {
        maj: liste.filter((r) => estMisAJourRecemmentIk(r, maintenant, jours)).length,
        a_faire: liste.filter(estAFaireIk).length,
        non_lus: liste.filter(estNonLuIk).length,
        tous: liste.length,
        epingles: liste.filter((r) => r.epingle).length,
    };
}
function filtreParDefautIk(c) {
    return c.maj > 0 ? 'maj' : c.a_faire > 0 ? 'a_faire' : 'tous';
}
function correspondRecherche(r, q) {
    const champs = [r.numero, r.titre, r.auteurNom, r.dernierAuteurNom, r.dernierExtrait, libelleStatutIk(r)];
    return champs.some((c) => (c ?? '').toLowerCase().includes(q));
}
function filtrerEtTrierIk(liste, filtre, tri, recherche, maintenant, jours = 7) {
    const q = recherche.trim().toLowerCase();
    const gardes = liste.filter((r) => {
        if (q)
            return correspondRecherche(r, q);
        if (filtre === 'maj')
            return estMisAJourRecemmentIk(r, maintenant, jours);
        if (filtre === 'a_faire')
            return estAFaireIk(r);
        if (filtre === 'non_lus')
            return estNonLuIk(r);
        if (filtre === 'epingles')
            return Boolean(r.epingle);
        return true;
    });
    const sens = tri === 'ancien' ? 1 : -1;
    return gardes.sort((a, b) => Number(Boolean(b.epingle)) - Number(Boolean(a.epingle)) ||
        (tri === 'titre' ? a.titre.localeCompare(b.titre, 'fr') : sens * dateReferenceIk(a).localeCompare(dateReferenceIk(b))) ||
        a.id.localeCompare(b.id));
}
/** URL d'image ou de lien acceptée dans l'interface : http(s), chemin absolu du site, data:image ou blob. */
function urlSureIk(brut, imageSeule = false) {
    if (!brut)
        return '';
    if (/^data:image\/(png|jpeg|webp|gif);base64,/i.test(brut) || /^blob:/i.test(brut))
        return brut;
    if (imageSeule && /^data:/i.test(brut))
        return '';
    if (/^\/(?!\/)/.test(brut))
        return brut;
    try {
        const u = new URL(brut);
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : '';
    }
    catch {
        return '';
    }
}

/** Boîte de restitution façon Outlook : liste à gauche, accueil ou ticket ouvert à droite. */
function creerBoiteIncidents(port, options = {}) {
    const hote = options.hote ?? (typeof document !== 'undefined' ? document.body : null);
    const doc = hote?.ownerDocument ?? document;
    const maintenant = () => (options.maintenant ? options.maintenant() : Date.now());
    const jours = options.joursRecent ?? 7;
    const etat = { filtre: null, tri: 'recent', vue: 'compacte', recherche: '', selection: null };
    const nettoyages = [];
    let detruit = false;
    let jeton = 0;
    let detailCourant = null;
    let messageTxt = '';
    let messageErreur = false;
    const racine = doc.createElement('div');
    racine.className = 'ik-bt';
    const alerte = doc.createElement('div');
    alerte.className = 'ik-msg';
    alerte.setAttribute('role', 'status');
    alerte.setAttribute('aria-live', 'polite');
    alerte.hidden = true;
    const split = doc.createElement('div');
    split.className = 'ik-bt-split';
    const detailZone = doc.createElement('section');
    detailZone.className = 'ik-bt-detail';
    detailZone.setAttribute('aria-label', 'Détail du signalement');
    const estAdmin = () => (typeof options.estAdmin === 'function' ? Boolean(options.estAdmin()) : Boolean(options.estAdmin));
    function annoncer(texte, erreur) {
        messageTxt = texte;
        messageErreur = erreur;
        options.surNotification?.(texte, erreur);
        majMessage();
    }
    function majMessage() {
        alerte.hidden = messageTxt === '';
        alerte.className = messageErreur ? 'ik-msg is-err' : 'ik-msg';
        alerte.textContent = messageTxt;
    }
    const colonne = creerColonneListeBoite(doc, port, etat, {
        choisir: (id) => void ouvrirTicket(id),
        rafraichir: () => rafraichir(),
        erreur: (m) => annoncer(m, true),
        surEtat: () => rendreListe(),
    });
    function rendreListe() {
        if (!detruit)
            colonne.rendre(maintenant(), jours);
    }
    function nettoyerDetail() {
        for (const fn of nettoyages)
            fn();
        nettoyages.length = 0;
    }
    function rendreDetail() {
        if (detruit)
            return;
        nettoyerDetail();
        if (etat.selection && detailCourant) {
            detailZone.replaceChildren(creerTicketOuvertBoite(doc, port, detailCourant, {
                retour: () => revenirAccueil(),
                rafraichir: () => rafraichir(),
                erreur: (m) => annoncer(m, true),
                succes: (m) => annoncer(m, false),
                estAdmin,
                enregistrerNettoyage: (fn) => nettoyages.push(fn),
            }));
            return;
        }
        detailZone.replaceChildren(creerAccueilBoite(doc, port.lister(), maintenant(), jours, {
            ouvrir: (id) => void ouvrirTicket(id),
            nouveau: port.ouvrirDeclaration ? () => port.ouvrirDeclaration?.() : undefined,
        }));
    }
    async function ouvrirTicket(id) {
        const moi = ++jeton;
        etat.selection = id;
        try {
            const detail = await port.lireDetail(id);
            if (detruit || moi !== jeton)
                return;
            if (!detail) {
                etat.selection = null;
                detailCourant = null;
                annoncer('Ce ticket est introuvable.', true);
            }
            else {
                detailCourant = detail;
                if (detail.lu === false && port.marquerLu)
                    await Promise.resolve(port.marquerLu(id, true)).catch(() => undefined);
            }
        }
        catch (err) {
            if (detruit || moi !== jeton)
                return;
            etat.selection = null;
            detailCourant = null;
            annoncer(err instanceof Error ? err.message : 'Lecture du ticket impossible.', true);
        }
        rendreListe();
        rendreDetail();
    }
    function revenirAccueil() {
        jeton++;
        etat.selection = null;
        detailCourant = null;
        rendreListe();
        rendreDetail();
    }
    function rafraichir() {
        if (detruit)
            return;
        if (etat.selection)
            void ouvrirTicket(etat.selection);
        else {
            rendreListe();
            rendreDetail();
        }
    }
    split.append(colonne.element, detailZone);
    racine.append(alerte, split);
    hote?.appendChild(racine);
    rendreListe();
    rendreDetail();
    return {
        element: racine,
        rafraichir,
        ouvrirTicket,
        revenirAccueil,
        detruire() {
            detruit = true;
            nettoyerDetail();
            racine.remove();
        },
    };
}

/**
 * Comparateur Avant / Après interactif, sans style inline : un <canvas> dessine l'image « Après » en entier
 * et l'image « Avant » découpée à gauche du curseur (<input type="range">). Sans canvas, les deux images se suivent.
 */
function creerComparateurAvantApres(doc, donnees) {
    const racine = doc.createElement('figure');
    racine.className = 'ik-comparateur';
    const avantUrl = urlSureIk(donnees.avantUrl, true);
    const apresUrl = urlSureIk(donnees.apresUrl, true);
    const entete = doc.createElement('div');
    entete.className = 'ik-comparateur-entete';
    for (const [classe, texte] of [['is-avant', 'Avant'], ['is-apres', 'Après']]) {
        const e = doc.createElement('span');
        e.className = `ik-pill ${classe}`;
        e.textContent = texte;
        entete.appendChild(e);
    }
    racine.appendChild(entete);
    if (!avantUrl || !apresUrl) {
        const vide = doc.createElement('p');
        vide.className = 'ik-muted';
        vide.textContent = 'Comparaison indisponible : une des deux images est absente.';
        racine.appendChild(vide);
        return racine;
    }
    const avant = doc.createElement('img');
    const apres = doc.createElement('img');
    avant.alt = 'Avant';
    apres.alt = 'Après';
    const canvas = doc.createElement('canvas');
    canvas.className = 'ik-comparateur-canvas';
    canvas.width = 640;
    canvas.height = 360;
    const curseur = doc.createElement('input');
    curseur.type = 'range';
    curseur.min = '0';
    curseur.max = '100';
    curseur.value = '50';
    curseur.className = 'ik-comparateur-curseur';
    curseur.setAttribute('aria-label', 'Curseur de comparaison Avant / Après');
    const aCanvas = (() => {
        try {
            return canvas.getContext('2d') !== null;
        }
        catch {
            return false;
        }
    })();
    function dessiner() {
        const ctx = canvas.getContext('2d');
        if (!ctx || !avant.naturalWidth || !apres.naturalWidth)
            return;
        canvas.height = Math.round((canvas.width * apres.naturalHeight) / apres.naturalWidth);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(apres, 0, 0, canvas.width, canvas.height);
        const coupe = Math.round((canvas.width * Number(curseur.value)) / 100);
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, coupe, canvas.height);
        ctx.clip();
        ctx.drawImage(avant, 0, 0, canvas.width, canvas.height);
        ctx.restore();
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(coupe - 1, 0, 2, canvas.height);
    }
    if (aCanvas) {
        avant.addEventListener('load', dessiner);
        apres.addEventListener('load', dessiner);
        curseur.addEventListener('input', dessiner);
        racine.appendChild(canvas);
        racine.appendChild(curseur);
    }
    else {
        const paire = doc.createElement('div');
        paire.className = 'ik-comparateur-paire';
        paire.append(avant, apres);
        racine.appendChild(paire);
    }
    avant.src = avantUrl;
    apres.src = apresUrl;
    if (donnees.legende) {
        const l = doc.createElement('figcaption');
        l.className = 'ik-muted';
        l.textContent = donnees.legende;
        racine.appendChild(l);
    }
    return racine;
}

function selecteur(doc, libelle, options, valeur, surChoix) {
    const s = doc.createElement('select');
    s.className = 'ik-select';
    s.setAttribute('aria-label', libelle);
    for (const [v, l] of options) {
        const o = doc.createElement('option');
        o.value = v;
        o.textContent = l;
        s.appendChild(o);
    }
    s.value = valeur;
    s.addEventListener('change', () => surChoix(s.value));
    return s;
}
function ligneTicket(doc, port, r, etat, a, recent) {
    const li = doc.createElement('li');
    li.className = `ik-bt-ligne${etat.selection === r.id ? ' is-selectionnee' : ''}${estNonLuIk(r) ? ' is-non-lue' : ''}`;
    const choisir = doc.createElement('button');
    choisir.type = 'button';
    choisir.className = 'ik-bt-choisir';
    choisir.dataset.ticket = r.id;
    if (etat.selection === r.id)
        choisir.setAttribute('aria-current', 'true');
    choisir.setAttribute('aria-label', `${r.titre}, ${r.numero}, ${libelleStatutIk(r)}${estNonLuIk(r) ? ', non lu' : ''}`);
    choisir.addEventListener('click', () => a.choisir(r.id));
    const point = doc.createElement('span');
    point.className = 'ik-bt-point';
    const avatar = doc.createElement('span');
    avatar.className = 'ik-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = initialesIk(r.dernierAuteurNom ?? r.auteurNom);
    const texte = doc.createElement('span');
    texte.className = 'ik-bt-texte';
    const l1 = doc.createElement('span');
    l1.className = 'ik-bt-l1';
    const nom = doc.createElement('span');
    nom.textContent = r.dernierAuteurNom ?? r.auteurNom;
    l1.appendChild(nom);
    if (r.nbMessages) {
        const n = doc.createElement('span');
        n.className = 'ik-bt-nb';
        n.textContent = String(r.nbMessages);
        l1.appendChild(n);
    }
    const date = doc.createElement('time');
    date.textContent = dateCourteIk(dateReferenceIk(r));
    l1.appendChild(date);
    const l2 = doc.createElement('span');
    l2.className = 'ik-bt-l2';
    const titre = doc.createElement('strong');
    titre.textContent = r.titre;
    l2.appendChild(titre);
    if (r.epingle) {
        const ep = creerIconeIncident(doc, 'epingle', 'accent');
        ep.setAttribute('aria-label', 'Ticket épinglé');
        l2.appendChild(ep);
    }
    const l3 = doc.createElement('span');
    l3.className = 'ik-bt-l3';
    if (recent) {
        const tag = doc.createElement('span');
        tag.className = 'ik-pill is-tone-accent';
        tag.textContent = estNonLuIk(r) ? 'Nouveau' : 'Récent';
        l3.appendChild(tag);
    }
    const st = doc.createElement('span');
    st.className = `ik-pill is-statut-${r.statutMetier ?? r.statut}`;
    st.textContent = libelleStatutIk(r);
    l3.appendChild(st);
    if (r.liaisonRoadmap)
        l3.appendChild(creerBadgeLiaisonRoadmap(doc, r.liaisonRoadmap));
    if (r.nbPieces) {
        const p = doc.createElement('span');
        p.className = 'ik-pill';
        p.appendChild(creerIconeIncident(doc, 'piece'));
        p.appendChild(doc.createTextNode(String(r.nbPieces)));
        p.title = `${r.nbPieces} pièce${r.nbPieces > 1 ? 's' : ''} jointe${r.nbPieces > 1 ? 's' : ''}`;
        l3.appendChild(p);
    }
    if (r.dernierExtrait) {
        const ex = doc.createElement('span');
        ex.className = 'ik-bt-extrait';
        ex.textContent = r.dernierExtrait;
        l3.appendChild(ex);
    }
    texte.append(l1, l2, l3);
    choisir.append(point, avatar, texte);
    li.appendChild(choisir);
    const cmds = doc.createElement('div');
    cmds.className = 'ik-bt-cmds';
    const cmd = (libelle, aria, action) => {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'ik-btn ik-btn-mini';
        b.textContent = libelle;
        b.setAttribute('aria-label', `${aria} : ${r.titre}`);
        b.addEventListener('click', () => {
            b.disabled = true;
            void Promise.resolve(action())
                .then(() => a.rafraichir())
                .catch((err) => a.erreur(err instanceof Error ? err.message : 'Action refusée.'))
                .finally(() => {
                b.disabled = false;
            });
        });
        cmds.appendChild(b);
    };
    const lu = !estNonLuIk(r);
    if (port.marquerLu)
        cmd(lu ? 'Non lu' : 'Lu', lu ? 'Marquer non lu' : 'Marquer lu', () => port.marquerLu?.(r.id, !lu));
    if (port.epingler)
        cmd(r.epingle ? 'Désépingler' : 'Épingler', r.epingle ? 'Désépingler' : 'Épingler', () => port.epingler?.(r.id, !r.epingle));
    if (cmds.childElementCount > 0)
        li.appendChild(cmds);
    return li;
}
/** Colonne gauche : recherche, présentation, tri, pilules à compteurs et lignes de tickets. */
function creerColonneListeBoite(doc, port, etat, actions) {
    const aside = doc.createElement('aside');
    aside.className = 'ik-bt-colonne';
    aside.setAttribute('aria-label', 'Liste de vos signalements');
    const outils = doc.createElement('div');
    outils.className = 'ik-bt-outils';
    const recherche = doc.createElement('input');
    recherche.type = 'search';
    recherche.className = 'ik-input';
    recherche.placeholder = 'Rechercher un ticket ou une réponse...';
    recherche.setAttribute('aria-label', 'Rechercher un signalement');
    recherche.addEventListener('input', () => {
        etat.recherche = recherche.value;
        actions.surEtat();
    });
    const vue = selecteur(doc, 'Présentation des tickets', [['compacte', 'Vue compacte'], ['conversation', 'Vue conversation']], etat.vue, (v) => {
        etat.vue = v === 'conversation' ? 'conversation' : 'compacte';
        actions.surEtat();
    });
    const tri = selecteur(doc, 'Trier les tickets', [['recent', 'Plus récents'], ['ancien', 'Plus anciens'], ['titre', 'Par titre']], etat.tri, (v) => {
        etat.tri = v === 'ancien' || v === 'titre' ? v : 'recent';
        actions.surEtat();
    });
    outils.append(recherche, vue, tri);
    const pilules = doc.createElement('div');
    pilules.className = 'ik-bt-filtres';
    pilules.setAttribute('role', 'tablist');
    pilules.setAttribute('aria-label', 'Filtrer vos signalements');
    const liste = doc.createElement('ul');
    liste.className = 'ik-bt-liste';
    aside.append(outils, pilules, liste);
    function filtreEffectif(maintenant, jours) {
        const c = compterBoiteIk(port.lister(), maintenant, jours);
        const f = etat.filtre ?? filtreParDefautIk(c);
        return f === 'partages' && !port.listerPartages ? 'tous' : f;
    }
    return {
        element: aside,
        filtreEffectif,
        rendre(maintenant, jours) {
            const tous = port.lister();
            const c = compterBoiteIk(tous, maintenant, jours);
            const nbPartages = port.listerPartages?.().length ?? 0;
            const filtre = filtreEffectif(maintenant, jours);
            aside.className = `ik-bt-colonne is-vue-${etat.vue}`;
            pilules.replaceChildren();
            const defs = [
                ['maj', libelleAvecCompteurIk('Mises à jour', c.maj)],
                ['a_faire', libelleAvecCompteurIk('À faire', c.a_faire)],
                ['non_lus', libelleAvecCompteurIk('Non lus', c.non_lus)],
                ['tous', libelleAvecCompteurIk('Tous', c.tous)],
            ];
            if (port.listerPartages)
                defs.push(['partages', libelleAvecCompteurIk('Partagés', nbPartages)]);
            defs.push(['epingles', 'Épinglés']);
            for (const [cle, lib] of defs) {
                const b = doc.createElement('button');
                b.type = 'button';
                b.setAttribute('role', 'tab');
                b.dataset.filtre = cle;
                b.setAttribute('aria-selected', filtre === cle ? 'true' : 'false');
                b.className = `ik-pilule${filtre === cle ? ' is-active' : ''}`;
                b.textContent = lib;
                b.addEventListener('click', () => {
                    etat.filtre = cle;
                    actions.surEtat();
                });
                pilules.appendChild(b);
            }
            const source = filtre === 'partages' ? (port.listerPartages?.() ?? []) : tous;
            const visibles = filtrerEtTrierIk(source, filtre, etat.tri, etat.recherche, maintenant, jours);
            liste.replaceChildren();
            for (const r of visibles) {
                liste.appendChild(ligneTicket(doc, port, r, etat, actions, estMisAJourRecemmentIk(r, maintenant, jours)));
            }
            if (visibles.length === 0) {
                const vide = doc.createElement('li');
                vide.className = 'ik-muted ik-bt-vide';
                vide.textContent = etat.recherche.trim() ? 'Aucun ticket ne correspond à cette recherche.' : 'Aucun ticket pour ce filtre.';
                liste.appendChild(vide);
            }
        },
    };
}

const NB_CARTES_RICHES = 4;
const NB_MINI = 10;
function parDateDesc(a, b) {
    return dateReferenceIk(b).localeCompare(dateReferenceIk(a)) || Number(estNonLuIk(b)) - Number(estNonLuIk(a)) || b.numero.localeCompare(a.numero);
}
function carte(doc, r, actions) {
    const art = doc.createElement('article');
    art.className = `ik-maj-carte${estNonLuIk(r) ? ' is-non-lue' : ''}`;
    const corps = doc.createElement('div');
    corps.className = 'ik-maj-corps';
    const meta = doc.createElement('div');
    meta.className = 'ik-meta-row';
    const date = dateCourteIk(dateReferenceIk(r));
    const badge = doc.createElement('span');
    badge.className = `ik-pill${estNonLuIk(r) ? ' is-tone-accent' : ''}`;
    badge.textContent = estNonLuIk(r) ? `Nouvelle réponse${date ? ` · ${date}` : ''}` : `Mis à jour${date ? ` · ${date}` : ''}`;
    const num = doc.createElement('span');
    num.className = 'ik-muted';
    num.textContent = r.numero;
    meta.append(badge, num);
    if (r.comparateur) {
        const ba = doc.createElement('span');
        ba.className = 'ik-pill is-tone-ok';
        ba.appendChild(creerIconeIncident(doc, 'avant-apres', 'ok'));
        ba.appendChild(doc.createTextNode('Avant / Après'));
        meta.appendChild(ba);
    }
    const st = doc.createElement('span');
    st.className = `ik-pill is-statut-${r.statutMetier ?? r.statut}`;
    st.textContent = libelleStatutIk(r);
    meta.appendChild(st);
    if (r.nbPieces) {
        const p = doc.createElement('span');
        p.className = 'ik-pill';
        p.appendChild(creerIconeIncident(doc, 'piece'));
        p.appendChild(doc.createTextNode(String(r.nbPieces)));
        meta.appendChild(p);
    }
    const h3 = doc.createElement('h3');
    h3.className = 'ik-maj-titre';
    h3.textContent = r.titre;
    corps.append(meta, h3);
    if (r.dernierExtrait) {
        const ex = doc.createElement('p');
        ex.className = 'ik-maj-extrait';
        ex.textContent = r.dernierExtrait;
        corps.appendChild(ex);
    }
    const acts = doc.createElement('div');
    acts.className = 'ik-actions';
    const lire = doc.createElement('button');
    lire.type = 'button';
    lire.className = 'ik-btn is-primary';
    lire.textContent = 'Lire la réponse';
    lire.addEventListener('click', () => actions.ouvrir(r.id));
    acts.appendChild(lire);
    const url = urlSureIk(r.lienEcran?.url);
    if (r.lienEcran && url) {
        const a = doc.createElement('a');
        a.className = 'ik-lien';
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = r.lienEcran.libelle || "Ouvrir l'écran concerné";
        acts.appendChild(a);
    }
    corps.appendChild(acts);
    art.appendChild(corps);
    if (r.comparateur) {
        const visuel = doc.createElement('div');
        visuel.className = 'ik-maj-visuel';
        visuel.appendChild(creerComparateurAvantApres(doc, r.comparateur));
        art.appendChild(visuel);
    }
    return art;
}
/** Colonne droite sans ticket ouvert : « Ce qui a changé récemment pour vous ». */
function creerAccueilBoite(doc, liste, maintenant, jours, actions) {
    const sec = doc.createElement('section');
    sec.className = 'ik-maj';
    sec.setAttribute('aria-label', 'Mises à jour récentes de vos tickets');
    const nouveau = () => {
        if (!actions.nouveau)
            return;
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'ik-btn is-primary';
        b.appendChild(creerIconeIncident(doc, 'plus'));
        b.appendChild(doc.createTextNode('Nouveau signalement'));
        b.addEventListener('click', () => actions.nouveau?.());
        sec.appendChild(b);
    };
    if (liste.length === 0) {
        const h2 = doc.createElement('h2');
        h2.className = 'ik-maj-h2';
        h2.textContent = 'Aucun signalement pour le moment';
        const p = doc.createElement('p');
        p.className = 'ik-muted';
        p.textContent = 'Signalez une anomalie ou proposez une évolution : vous retrouverez ici nos réponses et livraisons.';
        sec.append(h2, p);
        nouveau();
        return sec;
    }
    const recents = liste.filter((r) => estMisAJourRecemmentIk(r, maintenant, jours)).sort(parDateDesc);
    const mises = (recents.length > 0 ? recents : liste.filter(estAFaireIk).sort(parDateDesc)).slice(0, NB_CARTES_RICHES);
    const ids = new Set(mises.map((r) => r.id));
    const attente = liste.filter((r) => !ids.has(r.id) && (estNonLuIk(r) || estAFaireIk(r))).sort(parDateDesc).slice(0, NB_MINI);
    const nonLus = liste.filter(estNonLuIk).length;
    const suffixeNonLus = nonLus > 0 ? ` (dont ${nonLus} non lu${nonLus > 1 ? 's' : ''})` : '';
    const entete = doc.createElement('header');
    const sur = doc.createElement('p');
    sur.className = 'ik-muted';
    sur.textContent = 'Mises à jour de vos tickets';
    const h2 = doc.createElement('h2');
    h2.className = 'ik-maj-h2';
    h2.textContent = 'Ce qui a changé récemment pour vous';
    const intro = doc.createElement('p');
    intro.className = 'ik-muted';
    intro.textContent =
        recents.length > 0
            ? `${recents.length} ticket${recents.length > 1 ? 's ont' : ' a'} reçu une réponse ou une livraison récente${suffixeNonLus}.`
            : 'Voici vos tickets en attente de vérification ou de retour.';
    entete.append(sur, h2, intro);
    sec.appendChild(entete);
    if (mises.length === 0) {
        const rien = doc.createElement('p');
        rien.className = 'ik-muted';
        rien.textContent = 'Rien de nouveau pour le moment. Choisissez un ticket dans la liste.';
        sec.appendChild(rien);
    }
    const cartes = doc.createElement('div');
    cartes.className = 'ik-maj-cartes';
    for (const r of mises)
        cartes.appendChild(carte(doc, r, actions));
    sec.appendChild(cartes);
    if (attente.length > 0) {
        const h3 = doc.createElement('h3');
        h3.className = 'ik-maj-titre';
        h3.textContent = 'Également en attente de votre retour';
        const ul = doc.createElement('ul');
        ul.className = 'ik-maj-mini';
        for (const r of attente) {
            const li = doc.createElement('li');
            const b = doc.createElement('button');
            b.type = 'button';
            b.className = 'ik-maj-mini-ligne';
            b.textContent = `${r.numero} · ${r.titre}${estNonLuIk(r) ? ' · Non lu' : ''}`;
            b.addEventListener('click', () => actions.ouvrir(r.id));
            li.appendChild(b);
            ul.appendChild(li);
        }
        sec.append(h3, ul);
    }
    nouveau();
    return sec;
}

function estImage(p) {
    return p.typeMime.startsWith('image/') && urlSureIk(p.url, false) !== '';
}
function ouvrirLightbox(doc, racine, p) {
    const fond = doc.createElement('div');
    fond.className = 'ik-lightbox';
    fond.setAttribute('role', 'dialog');
    fond.setAttribute('aria-modal', 'true');
    fond.setAttribute('aria-label', `Aperçu de ${p.nom}`);
    fond.tabIndex = -1;
    const img = doc.createElement('img');
    img.className = 'ik-lightbox-img';
    img.alt = p.nom;
    img.src = urlSureIk(p.url);
    const fermer = doc.createElement('button');
    fermer.type = 'button';
    fermer.className = 'ik-btn ik-btn-mini ik-lightbox-fermer';
    fermer.setAttribute('aria-label', "Fermer l'aperçu");
    fermer.appendChild(creerIconeIncident(doc, 'fermer'));
    const clore = () => fond.remove();
    fermer.addEventListener('click', clore);
    fond.addEventListener('click', (ev) => {
        if (ev.target === fond)
            clore();
    });
    fond.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape')
            return;
        ev.stopPropagation();
        ev.preventDefault();
        clore();
    });
    fond.append(img, fermer);
    racine.appendChild(fond);
    fond.focus();
}
function vignettes(doc, racine, pieces) {
    const images = pieces.filter(estImage);
    if (images.length === 0)
        return null;
    const bloc = doc.createElement('div');
    bloc.className = 'ik-pieces';
    for (const p of images) {
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = 'ik-piece';
        b.setAttribute('aria-label', `Agrandir ${p.nom}`);
        const img = doc.createElement('img');
        img.alt = p.nom;
        img.src = urlSureIk(p.url);
        b.appendChild(img);
        b.addEventListener('click', () => ouvrirLightbox(doc, racine, p));
        bloc.appendChild(b);
    }
    return bloc;
}
function message(doc, racine, m, ouvert) {
    const d = doc.createElement('details');
    d.className = `ik-fil-msg${m.estEquipe ? ' is-equipe' : ''}`;
    d.open = ouvert;
    const sum = doc.createElement('summary');
    const av = doc.createElement('span');
    av.className = 'ik-avatar';
    av.setAttribute('aria-hidden', 'true');
    av.textContent = initialesIk(m.auteurNom);
    const nom = doc.createElement('strong');
    nom.textContent = m.auteurNom;
    sum.append(av, nom);
    if (m.estEquipe) {
        const e = doc.createElement('span');
        e.className = 'ik-pill is-tone-accent';
        e.textContent = 'Équipe';
        sum.appendChild(e);
    }
    const t = doc.createElement('time');
    t.className = 'ik-muted';
    t.textContent = dateCourteIk(m.creeLe);
    sum.appendChild(t);
    d.appendChild(sum);
    const corps = doc.createElement('div');
    corps.className = 'ik-fil-corps';
    const p = doc.createElement('p');
    p.className = 'ik-fil-texte';
    p.textContent = m.texte;
    corps.appendChild(p);
    const url = urlSureIk(m.lienEcran?.url);
    if (m.lienEcran && url) {
        const a = doc.createElement('a');
        a.className = 'ik-lien';
        a.href = url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = m.lienEcran.libelle || "Ouvrir l'écran concerné";
        corps.appendChild(a);
    }
    if (m.comparateur)
        corps.appendChild(creerComparateurAvantApres(doc, m.comparateur));
    const v = vignettes(doc, racine, m.pieces ?? []);
    if (v)
        corps.appendChild(v);
    d.appendChild(corps);
    return d;
}
function blocContexte(doc, detail) {
    const c = detail.contexte;
    if (!c)
        return null;
    const d = doc.createElement('details');
    d.className = 'ik-contexte';
    const s = doc.createElement('summary');
    s.textContent = 'Contexte technique masqué';
    d.appendChild(s);
    const ul = doc.createElement('ul');
    ul.className = 'ik-contexte-liste';
    const lignes = [
        `Adresse : ${c.url}`,
        `Navigateur : ${c.navigateur} (${c.resolution})`,
        ...c.erreurs.map((e) => `Erreur : ${e.message}`),
        ...c.reseau.map((r) => `Appel : ${r.methode} ${r.chemin} (${r.statut}, ${r.ms} ms)`),
    ];
    for (const l of lignes) {
        const li = doc.createElement('li');
        li.textContent = l;
        ul.appendChild(li);
    }
    d.appendChild(ul);
    return d;
}
function composer(doc, port, detail, a) {
    const f = doc.createElement('form');
    f.className = 'ik-composer';
    const zone = doc.createElement('textarea');
    zone.className = 'ik-textarea';
    zone.placeholder = 'Votre réponse...';
    zone.setAttribute('aria-label', `Répondre à ${detail.numero}`);
    const pieces = creerZonePiecesJointes(doc, { surErreur: (m) => a.erreur(m) });
    const envoyer = doc.createElement('button');
    envoyer.type = 'submit';
    envoyer.className = 'ik-btn is-primary';
    envoyer.textContent = 'Envoyer la réponse';
    f.append(zone, pieces.element, envoyer);
    f.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const texte = zone.value.trim();
        if (texte.length < 2) {
            zone.focus();
            return;
        }
        envoyer.disabled = true;
        void Promise.resolve(port.repondre?.(detail.id, texte, pieces.lire()))
            .then(() => {
            zone.value = '';
            pieces.vider();
            a.succes(`Réponse envoyée sur ${detail.numero}.`);
            a.rafraichir();
        })
            .catch((err) => a.erreur(err instanceof Error ? err.message : 'Envoi refusé.'))
            .finally(() => {
            envoyer.disabled = false;
        });
    });
    return f;
}
/** Colonne droite avec un ticket ouvert : barre haute, fil, pièces, contexte, brouillon Kairn et réponse. */
function creerTicketOuvertBoite(doc, port, detail, a) {
    const racine = doc.createElement('section');
    racine.className = 'ik-tk';
    racine.setAttribute('aria-label', `Ticket ${detail.numero}`);
    const admin = a.estAdmin();
    let ordreAncien = true;
    const barre = doc.createElement('div');
    barre.className = 'ik-tk-barre';
    const retour = doc.createElement('button');
    retour.type = 'button';
    retour.className = 'ik-btn ik-btn-ico';
    retour.appendChild(creerIconeIncident(doc, 'retour'));
    retour.appendChild(doc.createTextNode('Mises à jour'));
    retour.addEventListener('click', () => a.retour());
    const num = doc.createElement('span');
    num.className = 'ik-title';
    num.textContent = detail.numero;
    barre.append(retour, num);
    if (admin && port.changerStatut) {
        const menu = creerMenuChoixIncident(doc, {
            options: OPTIONS_STATUT_IK,
            valeurInitiale: detail.statut,
            ariaLabel: `Statut de ${detail.numero}`,
            compact: true,
            surChangement(suivant, precedent) {
                menu.definirDesactive(true);
                void Promise.resolve(port.changerStatut?.(detail.id, suivant))
                    .then(() => {
                    a.succes(`Statut de ${detail.numero} mis à jour.`);
                    a.rafraichir();
                })
                    .catch((err) => {
                    menu.definirValeur(precedent);
                    a.erreur(err instanceof Error ? err.message : 'Changement de statut refusé.');
                })
                    .finally(() => menu.definirDesactive(false));
            },
        });
        a.enregistrerNettoyage(() => menu.detruire());
        barre.appendChild(menu.element);
    }
    else {
        const st = doc.createElement('span');
        st.className = `ik-pill is-statut-${detail.statutMetier ?? detail.statut}`;
        st.textContent = libelleStatutIk(detail);
        barre.appendChild(st);
    }
    if (detail.liaisonRoadmap)
        barre.appendChild(creerBadgeLiaisonRoadmap(doc, detail.liaisonRoadmap));
    if (port.telechargerPieces && (detail.pieces?.length ?? 0) > 0) {
        const dl = doc.createElement('button');
        dl.type = 'button';
        dl.className = 'ik-btn';
        dl.textContent = 'Télécharger les pièces';
        dl.addEventListener('click', () => {
            void Promise.resolve(port.telechargerPieces?.(detail.id)).catch((err) => a.erreur(err instanceof Error ? err.message : 'Téléchargement refusé.'));
        });
        barre.appendChild(dl);
    }
    const tri = doc.createElement('select');
    tri.className = 'ik-select ik-tk-tri';
    tri.setAttribute('aria-label', 'Ordre des messages');
    for (const [v, l] of [['ancien', 'Plus ancien d’abord'], ['recent', 'Plus récent d’abord']]) {
        const o = doc.createElement('option');
        o.value = v;
        o.textContent = l;
        tri.appendChild(o);
    }
    barre.appendChild(tri);
    racine.appendChild(barre);
    const titre = doc.createElement('h2');
    titre.className = 'ik-maj-h2';
    titre.textContent = detail.titre;
    racine.appendChild(titre);
    const fil = doc.createElement('div');
    fil.className = 'ik-fil';
    const initial = {
        id: `${detail.id}-origine`,
        auteurNom: detail.auteurNom,
        estEquipe: false,
        creeLe: detail.creeLe,
        texte: detail.description,
        pieces: detail.pieces,
    };
    const tous = [initial, ...detail.messages].sort((x, y) => x.creeLe.localeCompare(y.creeLe));
    const dernier = tous[tous.length - 1];
    function rendreFil() {
        const ordre = ordreAncien ? tous : tous.slice().reverse();
        fil.replaceChildren(...ordre.map((m) => message(doc, racine, m, m === dernier)));
    }
    tri.addEventListener('change', () => {
        ordreAncien = tri.value !== 'recent';
        rendreFil();
    });
    rendreFil();
    racine.appendChild(fil);
    const ctx = blocContexte(doc, detail);
    if (ctx)
        racine.appendChild(ctx);
    const brouillon = detail.brouillonReponse;
    if (admin && brouillon?.statut === 'brouillon' && port.validerBrouillon) {
        racine.appendChild(creerBandeauBrouillon(doc, detail.numero, brouillon, {
            valider: (texte) => Promise.resolve(port.validerBrouillon?.(detail.id, texte))
                .then(() => {
                a.succes(`Réponse publiée sur ${detail.numero}.`);
                a.rafraichir();
            })
                .catch((err) => a.erreur(err instanceof Error ? err.message : 'Publication refusée.')),
            rejeter: () => Promise.resolve(port.rejeterBrouillon?.(detail.id))
                .then(() => {
                a.succes(`Brouillon de ${detail.numero} ignoré.`);
                a.rafraichir();
            })
                .catch((err) => a.erreur(err instanceof Error ? err.message : 'Action refusée.')),
        }));
    }
    if (port.repondre)
        racine.appendChild(composer(doc, port, detail, a));
    return racine;
}

  globalObj.IncidentKit = { MASQUE_SECRET, masquerSecrets, masquerTexteSecrets, serialiserBorneSecrets, tronquerTexteIncident, creerCollecteurContexte, ICONES_EXTRA_IK, OPTIONS_CATEGORIE_IK, OPTIONS_PRIORITE_IK, OPTIONS_STATUT_IK, creerIconeIncident, creerBadgeMetaIncident, creerMenuChoixIncident, genererCssIncidents, genererCssPastilleIk, genererCssBoiteIk, pixeliserBlocs, creerAnnotateurCapture, normaliserZone, attendreRetraitInterface, capturerEcranNavigateur, decouperCapture, choisirZoneCapture, creerPanneauIncident, creerPastilleIncident, creerZonePiecesJointes, creerZoneCaptureIncident, creerTuilesCategorie, creerSectionReglagesIncidents, creerSectionIncidents, creerBadgeLiaisonRoadmap, creerBandeauBrouillon, creerChampsPontKairn, messageConnexionKairn, creerCarteLiaisonKairn, creerChampTonReponse, creerChampsReglagesCollecte, dateReferenceIk, estNonLuIk, estAFaireIk, estMisAJourRecemmentIk, libelleStatutIk, initialesIk, dateCourteIk, libelleAvecCompteurIk, compterBoiteIk, filtreParDefautIk, filtrerEtTrierIk, urlSureIk, creerBoiteIncidents, creerComparateurAvantApres, creerColonneListeBoite, creerAccueilBoite, creerTicketOuvertBoite };
})(typeof globalThis !== "undefined" ? globalThis : window);
