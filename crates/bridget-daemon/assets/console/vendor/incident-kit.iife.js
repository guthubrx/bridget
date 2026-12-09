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

const NS_SVG_IK = 'http://www.w3.org/2000/svg';
let seqMenuIk = 0;
const ICONES_IK = {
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
`;
}

function dessinerForme(ctx, f) {
    const x = Math.min(f.x1, f.x2);
    const y = Math.min(f.y1, f.y2);
    const w = Math.abs(f.x2 - f.x1);
    const h = Math.abs(f.y2 - f.y1);
    if (f.outil === 'masquer') {
        ctx.save();
        ctx.fillStyle = '#18181b';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = '#52525b';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
        return;
    }
    ctx.save();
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
        const l = 12;
        ctx.beginPath();
        ctx.moveTo(f.x2, f.y2);
        ctx.lineTo(f.x2 - l * Math.cos(angle - Math.PI / 6), f.y2 - l * Math.sin(angle - Math.PI / 6));
        ctx.lineTo(f.x2 - l * Math.cos(angle + Math.PI / 6), f.y2 - l * Math.sin(angle + Math.PI / 6));
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
}
function creerAnnotateurCapture(doc) {
    const racine = doc.createElement('div');
    racine.className = 'ik-stack';
    const barre = doc.createElement('div');
    barre.className = 'ik-annot-bar';
    const canvas = doc.createElement('canvas');
    canvas.className = 'ik-canvas';
    canvas.width = 640;
    canvas.height = 360;
    let outilActif = 'cadre';
    const formes = [];
    let imageBase = null;
    let enCours = null;
    const boutonsOutil = new Map();
    const definitions = [
        ['cadre', 'Encadrer'],
        ['fleche', 'Flèche'],
        ['masquer', 'Masquer zone sensible'],
    ];
    function majOutils() {
        for (const [cle, btn] of boutonsOutil.entries()) {
            btn.className = `ik-btn${cle === outilActif ? ' is-active' : ''}`;
        }
    }
    for (const [cle, lib] of definitions) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.textContent = lib;
        btn.addEventListener('click', () => {
            outilActif = cle;
            majOutils();
        });
        boutonsOutil.set(cle, btn);
        barre.appendChild(btn);
    }
    majOutils();
    const btnUndo = doc.createElement('button');
    btnUndo.type = 'button';
    btnUndo.className = 'ik-btn';
    btnUndo.textContent = 'Annuler';
    btnUndo.addEventListener('click', () => {
        formes.pop();
        redessiner();
    });
    barre.appendChild(btnUndo);
    function redessiner() {
        const ctx = canvas.getContext('2d');
        if (!ctx)
            return;
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        if (imageBase) {
            ctx.drawImage(imageBase, 0, 0, canvas.width, canvas.height);
        }
        for (const f of formes)
            dessinerForme(ctx, f);
        if (enCours)
            dessinerForme(ctx, enCours);
    }
    function coord(ev) {
        const rect = canvas.getBoundingClientRect();
        const rx = rect.width ? canvas.width / rect.width : 1;
        const ry = rect.height ? canvas.height / rect.height : 1;
        return { x: (ev.clientX - rect.left) * rx, y: (ev.clientY - rect.top) * ry };
    }
    canvas.addEventListener('pointerdown', (ev) => {
        const pt = coord(ev);
        enCours = { outil: outilActif, x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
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
    return {
        element: racine,
        chargerImage(dataUrl) {
            const img = new Image();
            img.addEventListener('load', () => {
                imageBase = img;
                canvas.width = Math.min(960, img.naturalWidth || 640);
                canvas.height = Math.round((canvas.width * (img.naturalHeight || 360)) / (img.naturalWidth || 640));
                redessiner();
            });
            img.src = dataUrl;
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
        effacerTout() {
            formes.length = 0;
            imageBase = null;
            redessiner();
        },
    };
}

function creerPanneauIncident(port, options = {}) {
    let ouvert = false;
    let detruit = false;
    let overlay = null;
    const nettoyeurs = [];
    const fermeursMenus = [];
    const hote = options.hote ?? (typeof document !== 'undefined' ? document.body : null);
    function fermer() {
        ouvert = false;
        for (const fn of fermeursMenus)
            fn();
        if (overlay)
            overlay.hidden = true;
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
        const modale = doc.createElement('div');
        modale.className = 'ik-modal';
        modale.setAttribute('role', 'dialog');
        modale.setAttribute('aria-modal', 'true');
        const head = doc.createElement('div');
        head.className = 'ik-head';
        const txt = doc.createElement('div');
        const h2 = doc.createElement('h2');
        h2.className = 'ik-head-title';
        h2.textContent = options.titre ?? 'Signaler un incident';
        const sub = doc.createElement('p');
        sub.className = 'ik-head-sub';
        sub.textContent =
            options.sousTitre ?? 'Contexte technique masqué automatiquement (mots de passe et jetons exclus).';
        txt.appendChild(h2);
        txt.appendChild(sub);
        const btnFermer = doc.createElement('button');
        btnFermer.type = 'button';
        btnFermer.className = 'ik-btn';
        btnFermer.textContent = 'Fermer';
        btnFermer.addEventListener('click', fermer);
        head.appendChild(txt);
        head.appendChild(btnFermer);
        const body = doc.createElement('div');
        body.className = 'ik-body';
        const msg = doc.createElement('div');
        msg.className = 'ik-msg';
        msg.setAttribute('role', 'status');
        msg.setAttribute('aria-live', 'polite');
        msg.hidden = true;
        body.appendChild(msg);
        const form = doc.createElement('form');
        form.className = 'ik-grid';
        const fTitre = doc.createElement('label');
        fTitre.className = 'ik-field is-full';
        const lTitre = doc.createElement('span');
        lTitre.className = 'ik-label';
        lTitre.textContent = 'Résumé du problème';
        const inTitre = doc.createElement('input');
        inTitre.className = 'ik-input';
        inTitre.required = true;
        inTitre.placeholder = 'Ex. Le filtre par date ne se réinitialise pas';
        fTitre.appendChild(lTitre);
        fTitre.appendChild(inTitre);
        const fCat = doc.createElement('div');
        fCat.className = 'ik-field';
        const lCat = doc.createElement('span');
        lCat.className = 'ik-label';
        lCat.textContent = 'Catégorie';
        const menuCat = creerMenuChoixIncident(doc, {
            options: OPTIONS_CATEGORIE_IK,
            valeurInitiale: 'bug',
            ariaLabel: "Catégorie de l'incident",
        });
        nettoyeurs.push(() => menuCat.detruire());
        fermeursMenus.push(() => menuCat.fermer());
        fCat.appendChild(lCat);
        fCat.appendChild(menuCat.element);
        const fPrio = doc.createElement('div');
        fPrio.className = 'ik-field';
        const lPrio = doc.createElement('span');
        lPrio.className = 'ik-label';
        lPrio.textContent = 'Priorité';
        const menuPrio = creerMenuChoixIncident(doc, {
            options: OPTIONS_PRIORITE_IK,
            valeurInitiale: 'normale',
            ariaLabel: "Priorité de l'incident",
        });
        nettoyeurs.push(() => menuPrio.detruire());
        fermeursMenus.push(() => menuPrio.fermer());
        fPrio.appendChild(lPrio);
        fPrio.appendChild(menuPrio.element);
        const fDesc = doc.createElement('label');
        fDesc.className = 'ik-field is-full';
        const lDesc = doc.createElement('span');
        lDesc.className = 'ik-label';
        lDesc.textContent = "Ce qui s'est passé et résultat attendu";
        const inDesc = doc.createElement('textarea');
        inDesc.className = 'ik-textarea';
        inDesc.required = true;
        inDesc.placeholder = 'Étapes pour reproduire, écran concerné...';
        fDesc.appendChild(lDesc);
        fDesc.appendChild(inDesc);
        const fCtx = doc.createElement('label');
        fCtx.className = 'ik-check is-full';
        const chkCtx = doc.createElement('input');
        chkCtx.type = 'checkbox';
        chkCtx.checked = port.reglages?.().collecteContexteAuto ?? true;
        fCtx.appendChild(chkCtx);
        fCtx.appendChild(doc.createTextNode('Joindre le contexte technique masqué (erreurs console et appels réseau)'));
        const zoneCapture = doc.createElement('div');
        zoneCapture.className = 'ik-field is-full';
        const annotateur = creerAnnotateurCapture(doc);
        annotateur.element.hidden = true;
        const barreCap = doc.createElement('div');
        barreCap.className = 'ik-actions';
        const btnCap = doc.createElement('button');
        btnCap.type = 'button';
        btnCap.className = 'ik-btn';
        btnCap.textContent = 'Joindre une capture annotable';
        btnCap.addEventListener('click', () => {
            if (!port.capturerEcran) {
                annotateur.element.hidden = false;
                return;
            }
            btnCap.disabled = true;
            void Promise.resolve(port.capturerEcran())
                .then((dataUrl) => {
                if (detruit)
                    return;
                if (dataUrl) {
                    annotateur.chargerImage(dataUrl);
                    annotateur.element.hidden = false;
                }
            })
                .catch((err) => {
                if (detruit)
                    return;
                msg.hidden = false;
                msg.className = 'ik-msg is-err';
                msg.textContent = err instanceof Error ? err.message : 'Capture annulée ou refusée.';
            })
                .finally(() => {
                if (!detruit)
                    btnCap.disabled = false;
            });
        });
        barreCap.appendChild(btnCap);
        zoneCapture.appendChild(barreCap);
        zoneCapture.appendChild(annotateur.element);
        const actions = doc.createElement('div');
        actions.className = 'ik-actions is-full';
        const btnSubmit = doc.createElement('button');
        btnSubmit.type = 'submit';
        btnSubmit.className = 'ik-btn is-primary';
        btnSubmit.textContent = 'Envoyer le signalement';
        actions.appendChild(btnSubmit);
        form.appendChild(fTitre);
        form.appendChild(fCat);
        form.appendChild(fPrio);
        form.appendChild(fDesc);
        form.appendChild(fCtx);
        if (port.reglages?.().captureEcranActive !== false)
            form.appendChild(zoneCapture);
        form.appendChild(actions);
        form.addEventListener('submit', (ev) => {
            ev.preventDefault();
            const rapport = {
                titre: inTitre.value.trim(),
                description: inDesc.value.trim(),
                categorie: menuCat.valeur(),
                priorite: menuPrio.valeur(),
                contexte: chkCtx.checked ? port.lireContexte?.() : undefined,
                capturePngDataUrl: annotateur.exporterPng() ?? undefined,
            };
            if (rapport.titre.length < 3 || rapport.description.length < 5) {
                msg.hidden = false;
                msg.className = 'ik-msg is-err';
                msg.textContent = 'Renseignez un résumé (3 car. min.) et une description (5 car. min.).';
                return;
            }
            btnSubmit.disabled = true;
            void Promise.resolve(port.envoyer(rapport))
                .then(() => {
                if (detruit)
                    return;
                form.reset();
                menuCat.definirValeur('bug');
                menuPrio.definirValeur('normale');
                annotateur.effacerTout();
                annotateur.element.hidden = true;
                msg.hidden = false;
                msg.className = 'ik-msg';
                msg.textContent = 'Signalement envoyé avec succès.';
                options.surSucces?.('Signalement envoyé.');
            })
                .catch((err) => {
                if (detruit)
                    return;
                msg.hidden = false;
                msg.className = 'ik-msg is-err';
                msg.textContent = err instanceof Error ? err.message : 'Envoi refusé.';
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
            ouvert = true;
            if (overlay)
                overlay.hidden = false;
        },
        fermer,
        estOuvert: () => ouvert,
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

function estAdminActif(opt) {
    if (typeof opt === 'function')
        return Boolean(opt());
    return Boolean(opt);
}
function creerSectionIncidents(port, options = {}) {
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
            const ouverts = port.lister().filter((x) => x.statut === 'nouveau' || x.statut === 'en_cours').length;
            return ouverts > 0 ? String(ouverts) : undefined;
        },
        monter(conteneur, contexte) {
            let detruit = false;
            let onglet = 'tickets';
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
                if (!admin && onglet === 'reglages')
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
                top.appendChild(tabs);
                if (port.ouvrirDeclaration) {
                    const btnNew = doc.createElement('button');
                    btnNew.type = 'button';
                    btnNew.className = 'ik-btn is-primary';
                    btnNew.textContent = 'Signaler un incident';
                    btnNew.addEventListener('click', () => port.ouvrirDeclaration?.());
                    top.appendChild(btnNew);
                }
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
                    form.appendChild(fAuto);
                    form.appendChild(fCap);
                    form.appendChild(fRet);
                    form.appendChild(fMo);
                    form.appendChild(fMots);
                    form.appendChild(fHook);
                    form.appendChild(ton.champ);
                    form.appendChild(acts);
                    // Les deux boutons enregistrent l'ensemble : réglages de collecte et liaison Kairn.
                    function enregistrer(bouton) {
                        const suivants = {
                            collecteContexteAuto: inAuto.checked,
                            captureEcranActive: inCap.checked,
                            retentionPiecesJours: Math.max(7, Number(inRet.value) || 90),
                            tailleMaxPieceMo: Math.max(1, Number(inMo.value) || 5),
                            maxPiecesParTicket: r.maxPiecesParTicket,
                            motsClesMasquesSup: inMots.value
                                .split(',')
                                .map((x) => x.trim().toLowerCase())
                                .filter((x) => x.length >= 2),
                            webhookAlerte: inHook.value.trim(),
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

  globalObj.IncidentKit = { MASQUE_SECRET, masquerSecrets, masquerTexteSecrets, serialiserBorneSecrets, tronquerTexteIncident, creerCollecteurContexte, OPTIONS_CATEGORIE_IK, OPTIONS_PRIORITE_IK, OPTIONS_STATUT_IK, creerIconeIncident, creerBadgeMetaIncident, creerMenuChoixIncident, genererCssIncidents, creerAnnotateurCapture, creerPanneauIncident, creerSectionIncidents, creerBadgeLiaisonRoadmap, creerBandeauBrouillon, creerChampsPontKairn, messageConnexionKairn, creerCarteLiaisonKairn, creerChampTonReponse };
})(typeof globalThis !== "undefined" ? globalThis : window);
