/* @guthubrx/settings-kit - bundle navigateur IIFE (zero style inline, CSP strict) */
(function (globalObj) {
  'use strict';

const NS_SVG = 'http://www.w3.org/2000/svg';
const CHEMIN_ENGRENAGE = 'M6.8 1.5h2.4l.4 1.6c.45.14.88.33 1.28.57l1.42-.84 1.7 1.7-.84 1.42'
    + 'c.24.4.43.83.57 1.28l1.6.4v2.4l-1.6.4c-.14.45-.33.88-.57 1.28'
    + 'l.84 1.42-1.7 1.7-1.42-.84c-.4.24-.83.43-1.28.57l-.4 1.6H6.8'
    + 'l-.4-1.6a5.1 5.1 0 0 1-1.28-.57l-1.42.84-1.7-1.7.84-1.42'
    + 'a5.1 5.1 0 0 1-.57-1.28l-1.6-.4V6.8l1.6-.4c.14-.45.33-.88.57-1.28'
    + 'l-.84-1.42 1.7-1.7 1.42.84c.4-.24.83-.43 1.28-.57l.4-1.6Z';
const FORMES_ICONES = {
    gear: [
        {
            balise: 'path',
            attrs: {
                d: CHEMIN_ENGRENAGE,
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': '1.35',
                'stroke-linejoin': 'round',
            },
        },
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '2.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.35' } },
    ],
    palette: [
        { balise: 'circle', attrs: { cx: '6.2', cy: '8', r: '4.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.55' } },
        {
            balise: 'circle',
            attrs: {
                cx: '10',
                cy: '8',
                r: '4.2',
                fill: 'currentColor',
                'fill-opacity': '0.26',
                stroke: 'currentColor',
                'stroke-width': '1.55',
            },
        },
    ],
    sliders: [
        { balise: 'line', attrs: { x1: '2', y1: '4', x2: '14', y2: '4', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'rect', attrs: { x: '4.5', y: '2.4', width: '3.2', height: '3.2', fill: 'currentColor' } },
        { balise: 'line', attrs: { x1: '2', y1: '8', x2: '14', y2: '8', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'rect', attrs: { x: '8.8', y: '6.4', width: '3.2', height: '3.2', fill: 'currentColor' } },
        { balise: 'line', attrs: { x1: '2', y1: '12', x2: '14', y2: '12', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'rect', attrs: { x: '3.5', y: '10.4', width: '3.2', height: '3.2', fill: 'currentColor' } },
    ],
    shield: [
        {
            balise: 'polygon',
            attrs: {
                points: '5.2,1.8 10.8,1.8 14.2,5.2 14.2,10.8 10.8,14.2 5.2,14.2 1.8,10.8 1.8,5.2',
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': '1.6',
            },
        },
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '2', fill: 'currentColor' } },
    ],
    user: [
        { balise: 'circle', attrs: { cx: '8', cy: '5.2', r: '2.6', fill: 'currentColor' } },
        { balise: 'path', attrs: { d: 'M3 13.6v-1.2A3.6 3.6 0 0 1 6.6 8.8h2.8A3.6 3.6 0 0 1 13 12.4v1.2Z', fill: 'currentColor' } },
    ],
    users: [
        { balise: 'circle', attrs: { cx: '5.8', cy: '5.3', r: '2.2', fill: 'currentColor' } },
        { balise: 'path', attrs: { d: 'M1.8 13.4v-1A3.1 3.1 0 0 1 4.9 9.3h1.8a3.1 3.1 0 0 1 3.1 3.1v1Z', fill: 'currentColor' } },
        { balise: 'circle', attrs: { cx: '11.2', cy: '5.8', r: '1.8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' } },
        {
            balise: 'path',
            attrs: {
                d: 'M10.4 9.5h1.5a2.4 2.4 0 0 1 2.4 2.4v1.5',
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': '1.4',
                'stroke-linecap': 'round',
            },
        },
    ],
    key: [
        { balise: 'circle', attrs: { cx: '5.4', cy: '10.4', r: '3.1', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.55' } },
        { balise: 'line', attrs: { x1: '7.8', y1: '8', x2: '13.8', y2: '2', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'line', attrs: { x1: '11.2', y1: '4.6', x2: '13.4', y2: '6.8', stroke: 'currentColor', 'stroke-width': '1.6' } },
    ],
    terminal: [
        { balise: 'polyline', attrs: { points: '2.8,11.4 6.8,7.6 2.8,3.8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7' } },
        { balise: 'line', attrs: { x1: '8.2', y1: '12.2', x2: '13.4', y2: '12.2', stroke: 'currentColor', 'stroke-width': '1.7' } },
    ],
    compass: [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.55' } },
        { balise: 'polygon', attrs: { points: '10.6,5.4 9,9 5.4,10.6 7,7', fill: 'currentColor' } },
    ],
    lock: [
        { balise: 'rect', attrs: { x: '3', y: '7.2', width: '10', height: '6.4', rx: '1', fill: 'currentColor' } },
        { balise: 'path', attrs: { d: 'M5.4 7.2V4.8a2.6 2.6 0 0 1 5.2 0v2.4', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.65' } },
    ],
    info: [
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.8', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.55' } },
        { balise: 'line', attrs: { x1: '8', y1: '7.2', x2: '8', y2: '11.4', stroke: 'currentColor', 'stroke-width': '1.7' } },
        { balise: 'circle', attrs: { cx: '8', cy: '4.9', r: '0.95', fill: 'currentColor' } },
    ],
    bug: [
        { balise: 'rect', attrs: { x: '5', y: '5.2', width: '6', height: '7.4', rx: '3', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M6.2 5.2V4a1.8 1.8 0 0 1 3.6 0v1.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '2.4', y1: '7.2', x2: '4.8', y2: '7.8', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '13.6', y1: '7.2', x2: '11.2', y2: '7.8', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '2.4', y1: '10.6', x2: '4.8', y2: '10', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '13.6', y1: '10.6', x2: '11.2', y2: '10', stroke: 'currentColor', 'stroke-width': '1.4' } },
    ],
    sparkles: [
        { balise: 'polygon', attrs: { points: '8,1.8 9.6,6.4 14.2,8 9.6,9.6 8,14.2 6.4,9.6 1.8,8 6.4,6.4', fill: 'currentColor' } },
    ],
    mail: [
        { balise: 'rect', attrs: { x: '2.2', y: '3.8', width: '11.6', height: '8.4', rx: '1.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'polyline', attrs: { points: '2.6,4.6 8,8.8 13.4,4.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
    ],
    bell: [
        { balise: 'path', attrs: { d: 'M4.4 9.8V6.8a3.6 3.6 0 1 1 7.2 0v3l1.2 1.6H3.2l1.2-1.6Z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M6.6 12.6a1.4 1.4 0 0 0 2.8 0', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
    ],
    database: [
        { balise: 'ellipse', attrs: { cx: '8', cy: '4.2', rx: '5.2', ry: '2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M2.8 4.2v7.6c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2V4.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'path', attrs: { d: 'M2.8 8c0 1.1 2.3 2 5.2 2s5.2-.9 5.2-2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.4' } },
    ],
    file: [
        { balise: 'path', attrs: { d: 'M4 2.2h5.4l2.8 2.8v8.8H4V2.2Z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'line', attrs: { x1: '5.8', y1: '7.6', x2: '10.2', y2: '7.6', stroke: 'currentColor', 'stroke-width': '1.4' } },
        { balise: 'line', attrs: { x1: '5.8', y1: '10.4', x2: '9.4', y2: '10.4', stroke: 'currentColor', 'stroke-width': '1.4' } },
    ],
    book: [
        {
            balise: 'path',
            attrs: {
                d: 'M2.4 3.4h4.4a1.6 1.6 0 0 1 1.2.6v9a1.4 1.4 0 0 0-1.2-.6H2.4V3.4Z',
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': '1.45',
            },
        },
        {
            balise: 'path',
            attrs: {
                d: 'M13.6 3.4H9.2a1.6 1.6 0 0 0-1.2.6v9a1.4 1.4 0 0 1 1.2-.6h4.4V3.4Z',
                fill: 'none',
                stroke: 'currentColor',
                'stroke-width': '1.45',
            },
        },
    ],
    eye: [
        { balise: 'path', attrs: { d: 'M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
        { balise: 'circle', attrs: { cx: '8', cy: '8', r: '1.8', fill: 'currentColor' } },
    ],
    search: [
        { balise: 'circle', attrs: { cx: '7.2', cy: '7.2', r: '4.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
        { balise: 'line', attrs: { x1: '10.6', y1: '10.6', x2: '14', y2: '14', stroke: 'currentColor', 'stroke-width': '1.75' } },
    ],
    close: [
        { balise: 'line', attrs: { x1: '12.2', y1: '3.8', x2: '3.8', y2: '12.2', stroke: 'currentColor', 'stroke-width': '1.75' } },
        { balise: 'line', attrs: { x1: '3.8', y1: '3.8', x2: '12.2', y2: '12.2', stroke: 'currentColor', 'stroke-width': '1.75' } },
    ],
};
function creerIconeParametres(doc, nom, classe = 'sk-ico') {
    const svg = doc.createElementNS(NS_SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', classe);
    svg.setAttribute('aria-hidden', 'true');
    const formes = FORMES_ICONES[nom] ?? FORMES_ICONES.gear;
    for (const forme of formes) {
        const noeud = doc.createElementNS(NS_SVG, forme.balise);
        for (const [cle, valeur] of Object.entries(forme.attrs)) {
            noeud.setAttribute(cle, valeur);
        }
        svg.appendChild(noeud);
    }
    return svg;
}

const CSS_UTILISATEURS = `
.sk-users-stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.sk-users-card {
  background: var(--panel, #1a1a1a);
  border: 1px solid var(--border, #2c2c2c);
  border-radius: 5px;
  padding: 13px 15px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sk-users-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.sk-users-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--text, #f2f2f2);
}
.sk-users-count {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 3px;
  background: var(--sub, #262626);
  border: 1px solid var(--border, #2c2c2c);
  color: var(--muted, #8f8f8f);
}
.sk-users-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sk-users-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 4px;
  background: var(--sub, #262626);
  border: 1px solid var(--border, #2c2c2c);
  flex-wrap: wrap;
}
.sk-users-id {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.sk-users-name {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--text, #f2f2f2);
}
.sk-users-login {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  color: var(--muted, #8f8f8f);
}
.sk-users-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sk-users-pill {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 3px;
  background: var(--panel, #1a1a1a);
  border: 1px solid var(--border-strong, #414141);
  color: var(--text-2, #c9c9c9);
}
.sk-users-pill.is-admin {
  background: var(--accent-soft, rgba(37, 125, 225, 0.16));
  border-color: var(--accent-border, rgba(37, 125, 225, 0.44));
  color: var(--accent, #1f72d4);
}
.sk-users-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.sk-users-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sk-users-field.is-full,
.sk-users-check.is-full {
  grid-column: 1 / -1;
}
.sk-users-actions {
  grid-column: 1 / -1;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  padding-top: 2px;
}
.sk-users-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-2, #c9c9c9);
}
.sk-users-input {
  height: 30px;
  padding: 0 9px;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-size: 12.5px;
  outline: none;
}
.sk-users-input:focus {
  border-color: var(--accent, #1f72d4);
}
.sk-users-check {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-2, #c9c9c9);
  cursor: pointer;
}
.sk-users-btn {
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
.sk-users-btn.is-primary {
  background: var(--accent, #1f72d4);
  border-color: var(--accent, #1f72d4);
  color: var(--accent-ink, #ffffff);
}
.sk-users-btn.is-primary:hover {
  background: var(--accent-hover, #2d82e6);
}
.sk-users-btn.is-danger {
  border-color: var(--err-border, rgba(224, 108, 117, 0.4));
  color: var(--err, #e06c75);
}
.sk-users-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sk-users-btn:focus-visible {
  outline: 2px solid var(--accent, #1f72d4);
  outline-offset: 1px;
}
@media (max-width: 720px) {
  .sk-users-form {
    grid-template-columns: 1fr;
  }
}
.sk-users-msg {
  font-size: 12px;
  padding: 7px 10px;
  border-radius: 4px;
  background: var(--ok-soft, rgba(69, 183, 135, 0.14));
  border: 1px solid var(--ok-border, rgba(69, 183, 135, 0.36));
  color: var(--ok, #45b787);
}
.sk-users-msg[hidden] {
  display: none;
}
.sk-users-msg.is-err {
  background: var(--err-soft, rgba(224, 108, 117, 0.15));
  border-color: var(--err-border, rgba(224, 108, 117, 0.36));
  color: var(--err, #e06c75);
}
.sk-users-extra {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
`.trim();

const CSS_PARAMETRES = `
/* Feuille generee par @guthubrx/settings-kit : zero style inline, CSP strict, angles sobres 4-6 px. */
.sk-overlay {
  position: fixed;
  inset: 0;
  z-index: 90;
  background: rgba(8, 10, 14, 0.56);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}
.sk-modal {
  width: min(960px, 95vw);
  height: min(680px, calc(100vh - 56px));
  background: var(--panel, #1a1a1a);
  color: var(--text, #f2f2f2);
  border: 1px solid var(--border-strong, #414141);
  border-radius: 6px;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  overflow: hidden;
  font-family: var(--font-sans, system-ui, sans-serif);
}
.sk-nav {
  background: var(--sidebar, var(--sub, #141414));
  border-right: 1px solid var(--border, #2c2c2c);
  padding: 14px 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  overflow-y: auto;
}
.sk-nav-title {
  font-size: 14px;
  font-weight: 750;
  color: var(--text, #f2f2f2);
  padding: 2px 8px 4px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.sk-kbd {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 3px;
  background: var(--sub, #262626);
  border: 1px solid var(--border, #2c2c2c);
  color: var(--muted, #8f8f8f);
}
.sk-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}
.sk-search-ico {
  position: absolute;
  left: 9px;
  width: 13px;
  height: 13px;
  color: var(--muted, #8f8f8f);
  pointer-events: none;
}
.sk-search-input {
  width: 100%;
  height: 30px;
  padding: 0 26px 0 28px;
  border-radius: 4px;
  border: 1px solid var(--border, #2c2c2c);
  background: var(--panel, #1a1a1a);
  color: var(--text, #f2f2f2);
  font-size: 12px;
  outline: none;
}
.sk-search-input::placeholder {
  color: var(--muted, #8f8f8f);
}
.sk-search-input:focus {
  border-color: var(--accent, #1f72d4);
}
.sk-search-clear {
  position: absolute;
  right: 4px;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 3px;
  background: transparent;
  color: var(--muted, #8f8f8f);
  display: inline-grid;
  place-items: center;
  cursor: pointer;
}
.sk-search-clear[hidden] {
  display: none;
}
.sk-search-clear:hover {
  background: var(--sub-hover, #363636);
  color: var(--text, #f2f2f2);
}
.sk-nav-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-height: 0;
}
.sk-group-lbl {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--muted, #8f8f8f);
  padding: 10px 8px 4px;
}
.sk-group-lbl:first-child {
  padding-top: 2px;
}
.sk-nav-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 4px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-2, #c9c9c9);
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
  text-align: left;
}
.sk-nav-btn:hover {
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
}
.sk-nav-btn.is-active {
  background: var(--sub-hover, #363636);
  border-color: var(--border-strong, #414141);
  color: var(--text, #f2f2f2);
  font-weight: 650;
}
.sk-nav-btn-l {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
}
.sk-nav-btn-txt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sk-ico {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.sk-nav-badge {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 3px;
  background: var(--panel, #1a1a1a);
  border: 1px solid var(--border, #2c2c2c);
  color: var(--muted, #8f8f8f);
  max-width: 76px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex-shrink: 0;
}
.sk-nav-btn.is-active .sk-nav-badge {
  color: var(--accent, #1f72d4);
  border-color: var(--accent-border, rgba(37, 125, 225, 0.44));
  background: var(--accent-soft, rgba(37, 125, 225, 0.16));
}
.sk-nav-empty {
  padding: 12px 8px;
  font-size: 12px;
  color: var(--muted, #8f8f8f);
}
.sk-main {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--panel-2, var(--panel, #1f1f1f));
}
.sk-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 15px 20px 13px;
  border-bottom: 1px solid var(--border, #2c2c2c);
  background: var(--panel, #1a1a1a);
  flex-shrink: 0;
}
.sk-head-txt {
  min-width: 0;
}
.sk-head-title {
  font-size: 15.5px;
  font-weight: 750;
  color: var(--text, #f2f2f2);
  line-height: 1.25;
}
.sk-head-desc {
  font-size: 12px;
  color: var(--muted, #8f8f8f);
  margin-top: 3px;
  line-height: 1.4;
}
.sk-close-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 9px;
  border-radius: 4px;
  border: 1px solid var(--border-strong, #414141);
  background: var(--sub, #262626);
  color: var(--text, #f2f2f2);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
}
.sk-close-btn:hover {
  background: var(--sub-hover, #363636);
}
.sk-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 16px 20px 20px;
}
.sk-empty-pane {
  padding: 24px 8px;
  font-size: 13px;
  color: var(--muted, #8f8f8f);
}

@media (max-width: 720px) {
  .sk-overlay {
    padding: 8px;
  }
  .sk-modal {
    width: 100%;
    height: calc(100vh - 16px);
    grid-template-columns: 1fr;
    grid-template-rows: auto minmax(0, 1fr);
  }
  .sk-nav {
    border-right: none;
    border-bottom: 1px solid var(--border, #2c2c2c);
    max-height: 185px;
  }
  .sk-nav-list {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 4px;
  }
  .sk-group-lbl {
    width: 100%;
    padding: 4px 4px 2px;
  }
  .sk-nav-btn {
    width: auto;
  }
}
`.trim();
/** Génère la feuille CSS autonome de la fenêtre Paramètres (zéro style inline, CSP strict). */
function genererCssParametres() {
    return `${CSS_PARAMETRES}\n\n${CSS_UTILISATEURS}\n`;
}

function construireChampRecherche(doc, placeholder, valeurInitiale, surSaisie, surEffacer) {
    const conteneur = doc.createElement('div');
    conteneur.className = 'sk-search-wrap';
    conteneur.appendChild(creerIconeParametres(doc, 'search', 'sk-search-ico'));
    const champ = doc.createElement('input');
    champ.type = 'text';
    champ.className = 'sk-search-input';
    champ.placeholder = placeholder;
    champ.value = valeurInitiale;
    champ.setAttribute('aria-label', 'Rechercher dans les paramètres');
    champ.addEventListener('input', () => surSaisie(champ.value));
    conteneur.appendChild(champ);
    const effacer = doc.createElement('button');
    effacer.type = 'button';
    effacer.className = 'sk-search-clear';
    effacer.setAttribute('aria-label', 'Effacer la recherche');
    effacer.hidden = valeurInitiale.length === 0;
    effacer.appendChild(creerIconeParametres(doc, 'close', 'sk-ico'));
    effacer.addEventListener('click', () => {
        champ.value = '';
        surEffacer();
        champ.focus();
    });
    conteneur.appendChild(effacer);
    return { conteneur, champ, effacer };
}
function normaliserTexte(texte) {
    return texte
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}
function estSectionVisible(section) {
    if (section.visible === undefined)
        return true;
    return typeof section.visible === 'function' ? Boolean(section.visible()) : Boolean(section.visible);
}
function lireBadgeSection(section) {
    if (section.badge === undefined)
        return undefined;
    const val = typeof section.badge === 'function' ? section.badge() : section.badge;
    return val ? String(val) : undefined;
}
function sectionCorrespondRecherche(section, requeteNorm) {
    if (!requeteNorm)
        return true;
    const morceaux = [
        section.titre,
        section.description ?? '',
        section.groupe ?? '',
        ...(section.motsCles ?? []),
    ];
    const botte = normaliserTexte(morceaux.join(' '));
    return requeteNorm.split(/\s+/).every((mot) => botte.includes(mot));
}
function trierSections(liste) {
    const resultat = [];
    for (const section of liste) {
        const ordre = section.ordre ?? 100;
        let idx = resultat.length;
        while (idx > 0 && (resultat[idx - 1].ordre ?? 100) > ordre) {
            idx -= 1;
        }
        resultat.splice(idx, 0, section);
    }
    return resultat;
}

/** Crée et pilote une fenêtre modale Paramètres à deux colonnes, extensible par contrat SectionParametres. */
function creerModaleParametres(options) {
    const titreModale = options.titre ?? 'Paramètres';
    const afficherRecherche = options.afficherRecherche !== false;
    const placeholderRecherche = options.placeholderRecherche ?? 'Rechercher...';
    const raccourciClavier = options.raccourciClavier !== false;
    let toutesSections = trierSections(options.sections);
    let ouvert = false;
    let idActive = options.sectionInitiale ?? null;
    let requete = '';
    let detruit = false;
    let overlayEl = null;
    let navListEl = null;
    let searchInputEl = null;
    let searchClearEl = null;
    let headTitleEl = null;
    let headDescEl = null;
    let bodyEl = null;
    let closeBtnEl = null;
    let elementPrecedent = null;
    let instanceActive = null;
    const obtenirVisibles = () => toutesSections.filter(estSectionVisible);
    const obtenirFiltrees = () => {
        const norm = normaliserTexte(requete);
        return obtenirVisibles().filter((s) => sectionCorrespondRecherche(s, norm));
    };
    function demonterContenuActif() {
        if (instanceActive && typeof instanceActive.detruire === 'function') {
            instanceActive.detruire();
        }
        instanceActive = null;
        if (bodyEl)
            bodyEl.replaceChildren();
    }
    const contexteSection = {
        fermer: () => fermer(),
        selectionner: (idSection) => selectionner(idSection),
        rafraichirNavigation: () => rendreNavigation(),
    };
    function rendreNavigation() {
        if (!ouvert || !navListEl || !overlayEl)
            return;
        const doc = overlayEl.ownerDocument;
        const filtrees = obtenirFiltrees();
        navListEl.replaceChildren();
        if (searchClearEl)
            searchClearEl.hidden = requete.length === 0;
        if (filtrees.length === 0) {
            const vide = doc.createElement('div');
            vide.className = 'sk-nav-empty';
            vide.textContent = 'Aucun réglage correspondant.';
            navListEl.appendChild(vide);
            return;
        }
        let dernierGroupe;
        for (const section of filtrees) {
            if (section.groupe && section.groupe !== dernierGroupe) {
                dernierGroupe = section.groupe;
                const grp = doc.createElement('div');
                grp.className = 'sk-group-lbl';
                grp.textContent = section.groupe;
                navListEl.appendChild(grp);
            }
            const actif = section.id === idActive;
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = `sk-nav-btn${actif ? ' is-active' : ''}`;
            btn.setAttribute('data-settings-tab', section.id);
            btn.setAttribute('aria-current', actif ? 'page' : 'false');
            const gauche = doc.createElement('span');
            gauche.className = 'sk-nav-btn-l';
            gauche.appendChild(creerIconeParametres(doc, section.icone ?? 'gear', 'sk-ico'));
            const txt = doc.createElement('span');
            txt.className = 'sk-nav-btn-txt';
            txt.textContent = section.titre;
            gauche.appendChild(txt);
            btn.appendChild(gauche);
            const badge = lireBadgeSection(section);
            if (badge) {
                const bEl = doc.createElement('span');
                bEl.className = 'sk-nav-badge';
                bEl.textContent = badge;
                bEl.title = badge;
                btn.appendChild(bEl);
            }
            btn.addEventListener('click', () => selectionner(section.id));
            navListEl.appendChild(btn);
        }
    }
    function monterSectionActive() {
        if (!ouvert || !bodyEl || !headTitleEl || !headDescEl || !overlayEl)
            return;
        const doc = overlayEl.ownerDocument;
        demonterContenuActif();
        const filtrees = obtenirFiltrees();
        const cible = filtrees.find((s) => s.id === idActive) ?? filtrees[0] ?? null;
        if (!cible) {
            idActive = null;
            headTitleEl.textContent = titreModale;
            headDescEl.textContent = '';
            headDescEl.hidden = true;
            const vide = doc.createElement('div');
            vide.className = 'sk-empty-pane';
            vide.textContent = 'Aucune section disponible pour cette recherche.';
            bodyEl.appendChild(vide);
            return;
        }
        idActive = cible.id;
        headTitleEl.textContent = cible.titre;
        headDescEl.textContent = cible.description ?? '';
        headDescEl.hidden = !cible.description;
        bodyEl.scrollTop = 0;
        const res = cible.monter(bodyEl, contexteSection);
        if (res)
            instanceActive = res;
    }
    function construireRecherche(doc) {
        const res = construireChampRecherche(doc, placeholderRecherche, requete, (val) => {
            requete = val;
            const precedent = idActive;
            rendreNavigation();
            if (!obtenirFiltrees().some((s) => s.id === idActive)) {
                monterSectionActive();
                rendreNavigation();
                if (idActive && idActive !== precedent)
                    options.surChangementSection?.(idActive);
            }
        }, () => {
            const precedent = idActive;
            requete = '';
            if (!idActive)
                monterSectionActive();
            rendreNavigation();
            if (idActive && idActive !== precedent)
                options.surChangementSection?.(idActive);
        });
        searchInputEl = res.champ;
        searchClearEl = res.effacer;
        return res.conteneur;
    }
    function construireDom() {
        if (overlayEl || typeof document === 'undefined')
            return;
        const hote = options.hote !== undefined ? options.hote : document.body;
        if (!hote)
            return;
        const doc = hote.ownerDocument;
        const overlay = doc.createElement('div');
        overlay.className = 'sk-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-label', titreModale);
        overlay.addEventListener('click', (ev) => {
            if (ev.target === overlay)
                fermer();
        });
        const modal = doc.createElement('div');
        modal.className = 'sk-modal';
        const nav = doc.createElement('aside');
        nav.className = 'sk-nav';
        const navTitle = doc.createElement('div');
        navTitle.className = 'sk-nav-title';
        const titleSpan = doc.createElement('span');
        titleSpan.textContent = titreModale;
        navTitle.appendChild(titleSpan);
        if (raccourciClavier) {
            const kbd = doc.createElement('span');
            kbd.className = 'sk-kbd';
            kbd.textContent = '⌘,';
            navTitle.appendChild(kbd);
        }
        nav.appendChild(navTitle);
        if (afficherRecherche)
            nav.appendChild(construireRecherche(doc));
        const list = doc.createElement('div');
        list.className = 'sk-nav-list';
        nav.appendChild(list);
        navListEl = list;
        const main = doc.createElement('section');
        main.className = 'sk-main';
        const head = doc.createElement('div');
        head.className = 'sk-head';
        const headTxt = doc.createElement('div');
        headTxt.className = 'sk-head-txt';
        const hTitle = doc.createElement('div');
        hTitle.className = 'sk-head-title';
        const hDesc = doc.createElement('div');
        hDesc.className = 'sk-head-desc';
        headTxt.appendChild(hTitle);
        headTxt.appendChild(hDesc);
        head.appendChild(headTxt);
        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'sk-close-btn';
        closeBtn.setAttribute('aria-label', 'Fermer les paramètres');
        closeBtn.appendChild(creerIconeParametres(doc, 'close', 'sk-ico'));
        closeBtn.appendChild(doc.createTextNode('Fermer'));
        closeBtn.addEventListener('click', () => fermer());
        head.appendChild(closeBtn);
        main.appendChild(head);
        const body = doc.createElement('div');
        body.className = 'sk-body';
        main.appendChild(body);
        modal.appendChild(nav);
        modal.appendChild(main);
        overlay.appendChild(modal);
        hote.appendChild(overlay);
        overlayEl = overlay;
        headTitleEl = hTitle;
        headDescEl = hDesc;
        bodyEl = body;
        closeBtnEl = closeBtn;
    }
    function demonterDom() {
        demonterContenuActif();
        if (overlayEl)
            overlayEl.remove();
        overlayEl = null;
        navListEl = null;
        searchInputEl = null;
        searchClearEl = null;
        headTitleEl = null;
        headDescEl = null;
        bodyEl = null;
        closeBtnEl = null;
    }
    function ouvrir(idSection) {
        if (detruit)
            return;
        const visibles = obtenirVisibles();
        if (visibles.length === 0)
            return;
        if (idSection && visibles.some((s) => s.id === idSection)) {
            idActive = idSection;
        }
        else if (!idActive || !visibles.some((s) => s.id === idActive)) {
            idActive = visibles[0].id;
        }
        const dejaOuvert = ouvert;
        if (!dejaOuvert && typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
            elementPrecedent = document.activeElement;
        }
        ouvert = true;
        requete = '';
        if (!overlayEl)
            construireDom();
        else if (searchInputEl)
            searchInputEl.value = '';
        monterSectionActive();
        rendreNavigation();
        if (!dejaOuvert) {
            if (searchInputEl)
                searchInputEl.focus();
            else
                closeBtnEl?.focus();
            if (idActive)
                options.surOuverture?.(idActive);
        }
    }
    function fermer() {
        if (!ouvert)
            return;
        ouvert = false;
        requete = '';
        demonterDom();
        const retour = elementPrecedent;
        elementPrecedent = null;
        if (retour && retour.isConnected)
            retour.focus();
        options.surFermeture?.();
    }
    function basculer(idSection) {
        if (ouvert && (!idSection || idSection === idActive))
            fermer();
        else
            ouvrir(idSection);
    }
    function selectionner(idSection) {
        const visibles = obtenirVisibles();
        if (!visibles.some((s) => s.id === idSection))
            return;
        if (idSection === idActive)
            return;
        const filtrees = obtenirFiltrees();
        if (ouvert && requete.length > 0 && !filtrees.some((s) => s.id === idSection)) {
            requete = '';
            if (searchInputEl)
                searchInputEl.value = '';
        }
        idActive = idSection;
        if (ouvert) {
            monterSectionActive();
            rendreNavigation();
        }
        options.surChangementSection?.(idSection);
    }
    function definirSections(sections) {
        toutesSections = trierSections(sections);
        if (ouvert) {
            const visibles = obtenirVisibles();
            if (!visibles.some((s) => s.id === idActive))
                idActive = visibles[0]?.id ?? null;
            monterSectionActive();
            rendreNavigation();
        }
    }
    function rafraichir() {
        if (!ouvert)
            return;
        const visibles = obtenirVisibles();
        const filtrees = obtenirFiltrees();
        if (!idActive || !visibles.some((s) => s.id === idActive) || !filtrees.some((s) => s.id === idActive)) {
            monterSectionActive();
            rendreNavigation();
            return;
        }
        rendreNavigation();
        if (instanceActive && typeof instanceActive.rafraichir === 'function') {
            instanceActive.rafraichir();
        }
        else {
            monterSectionActive();
        }
    }
    const surTouche = (ev) => {
        if (detruit)
            return;
        if (raccourciClavier && (ev.metaKey || ev.ctrlKey) && !ev.altKey && ev.key === ',') {
            ev.preventDefault();
            basculer();
            return;
        }
        if (!ouvert || ev.key !== 'Escape')
            return;
        ev.preventDefault();
        ev.stopPropagation();
        const docActif = overlayEl?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
        if (searchInputEl && requete.length > 0 && docActif?.activeElement === searchInputEl) {
            const precedent = idActive;
            requete = '';
            searchInputEl.value = '';
            if (!idActive)
                monterSectionActive();
            rendreNavigation();
            if (idActive && idActive !== precedent)
                options.surChangementSection?.(idActive);
            return;
        }
        fermer();
    };
    if (typeof globalThis.addEventListener === 'function') {
        globalThis.addEventListener('keydown', surTouche, true);
    }
    return {
        ouvrir,
        fermer,
        basculer,
        selectionner,
        definirSections,
        rafraichir,
        rafraichirNavigation: rendreNavigation,
        estOuvert: () => ouvert,
        sectionActive: () => idActive,
        sectionsVisibles: obtenirVisibles,
        detruire() {
            detruit = true;
            fermer();
            if (typeof globalThis.removeEventListener === 'function') {
                globalThis.removeEventListener('keydown', surTouche, true);
            }
        },
    };
}

function el(doc, balise, classe, texte) {
    const noeud = doc.createElement(balise);
    if (classe)
        noeud.className = classe;
    if (texte !== undefined)
        noeud.textContent = texte;
    return noeud;
}
/** Crée une section générique « Utilisateurs » réutilisable dans n'importe quelle application via un port dédié. */
function creerSectionUtilisateurs(port, options = {}) {
    return {
        id: options.id ?? 'utilisateurs',
        groupe: options.groupe ?? 'Administration',
        titre: options.titre ?? 'Utilisateurs',
        description: options.description
            ?? 'Liste des comptes, création de nouveaux utilisateurs et droits associés.',
        icone: 'users',
        ordre: options.ordre ?? 35,
        motsCles: ['utilisateurs', 'comptes', 'membres', 'acces', 'droits', 'admin', 'creer'],
        visible: port.visible,
        badge() {
            const nb = port.lister().length;
            return nb > 0 ? String(nb) : undefined;
        },
        monter(conteneur, contexte) {
            let detruit = false;
            let statutMessage = '';
            let statutErreur = false;
            let instanceComplement = null;
            let complementHost = null;
            let enChargement = Boolean(port.charger);
            function demonterComplement() {
                if (instanceComplement && typeof instanceComplement.detruire === 'function') {
                    instanceComplement.detruire();
                }
                instanceComplement = null;
                if (complementHost)
                    complementHost.replaceChildren();
            }
            function rendreListe(zoneListe, compteur) {
                const doc = conteneur.ownerDocument;
                const liste = port.lister();
                compteur.textContent = `${liste.length}`;
                zoneListe.replaceChildren();
                if (liste.length === 0) {
                    const msgVide = enChargement ? 'Chargement des utilisateurs...' : 'Aucun utilisateur enregistré.';
                    zoneListe.appendChild(el(doc, 'div', 'sk-users-login', msgVide));
                    return;
                }
                for (const u of liste) {
                    const ligne = el(doc, 'div', 'sk-users-row');
                    const idBloc = el(doc, 'div', 'sk-users-id');
                    idBloc.appendChild(el(doc, 'span', 'sk-users-name', u.nomAffiche || u.identifiant));
                    const sous = u.detail ? `${u.identifiant} · ${u.detail}` : u.identifiant;
                    idBloc.appendChild(el(doc, 'span', 'sk-users-login', sous));
                    ligne.appendChild(idBloc);
                    const meta = el(doc, 'div', 'sk-users-meta');
                    const roleTxt = u.role ?? (u.estAdmin ? 'Administrateur' : 'Membre');
                    meta.appendChild(el(doc, 'span', `sk-users-pill${u.estAdmin ? ' is-admin' : ''}`, roleTxt));
                    if (port.supprimer) {
                        const btnSuppr = el(doc, 'button', 'sk-users-btn is-danger', 'Supprimer');
                        btnSuppr.type = 'button';
                        btnSuppr.setAttribute('aria-label', `Supprimer ${u.nomAffiche || u.identifiant}`);
                        btnSuppr.addEventListener('click', () => {
                            if (btnSuppr.disabled)
                                return;
                            btnSuppr.disabled = true;
                            void Promise.resolve(port.supprimer?.(u.id))
                                .then(() => {
                                if (detruit)
                                    return;
                                statutMessage = `Utilisateur « ${u.nomAffiche || u.identifiant} » supprimé.`;
                                statutErreur = false;
                                options.surNotification?.(statutMessage, false);
                                rafraichir();
                                contexte.rafraichirNavigation();
                            })
                                .catch((err) => {
                                if (detruit)
                                    return;
                                statutMessage = err instanceof Error ? err.message : 'Suppression refusée.';
                                statutErreur = true;
                                options.surNotification?.(statutMessage, true);
                                rafraichir();
                            })
                                .finally(() => {
                                if (!detruit)
                                    btnSuppr.disabled = false;
                            });
                        });
                        meta.appendChild(btnSuppr);
                    }
                    ligne.appendChild(meta);
                    zoneListe.appendChild(ligne);
                }
            }
            let zoneListeRef = null;
            let compteurRef = null;
            let zoneMsgRef = null;
            function majMessage() {
                if (!zoneMsgRef)
                    return;
                zoneMsgRef.hidden = !statutMessage;
                zoneMsgRef.textContent = statutMessage;
                zoneMsgRef.className = `sk-users-msg${statutErreur ? ' is-err' : ''}`;
            }
            function construire() {
                if (detruit)
                    return;
                const doc = conteneur.ownerDocument;
                demonterComplement();
                const pile = el(doc, 'div', 'sk-users-stack');
                const zoneMsg = el(doc, 'div', 'sk-users-msg');
                zoneMsg.setAttribute('role', 'status');
                zoneMsg.setAttribute('aria-live', 'polite');
                zoneMsg.hidden = true;
                pile.appendChild(zoneMsg);
                zoneMsgRef = zoneMsg;
                majMessage();
                // Carte 1 : Liste des utilisateurs
                const carteListe = el(doc, 'div', 'sk-users-card');
                const enteteListe = el(doc, 'div', 'sk-users-head');
                enteteListe.appendChild(el(doc, 'span', 'sk-users-title', 'Comptes existants'));
                const compteur = el(doc, 'span', 'sk-users-count', '0');
                enteteListe.appendChild(compteur);
                carteListe.appendChild(enteteListe);
                const zoneListe = el(doc, 'div', 'sk-users-list');
                carteListe.appendChild(zoneListe);
                pile.appendChild(carteListe);
                zoneListeRef = zoneListe;
                compteurRef = compteur;
                rendreListe(zoneListe, compteur);
                // Carte 2 : Creation d'un utilisateur (si le port le permet)
                if (port.creer) {
                    const carteCreation = el(doc, 'div', 'sk-users-card');
                    carteCreation.appendChild(el(doc, 'span', 'sk-users-title', options.titreCreation ?? 'Créer un utilisateur'));
                    const form = el(doc, 'form', 'sk-users-form');
                    const fLogin = el(doc, 'label', 'sk-users-field');
                    fLogin.appendChild(el(doc, 'span', 'sk-users-label', 'Identifiant'));
                    const inLogin = el(doc, 'input', 'sk-users-input');
                    inLogin.name = 'identifiant';
                    inLogin.placeholder = 'ex. xavier';
                    inLogin.required = true;
                    fLogin.appendChild(inLogin);
                    form.appendChild(fLogin);
                    const fNom = el(doc, 'label', 'sk-users-field');
                    fNom.appendChild(el(doc, 'span', 'sk-users-label', 'Nom affiché'));
                    const inNom = el(doc, 'input', 'sk-users-input');
                    inNom.name = 'nomAffiche';
                    inNom.placeholder = 'ex. Xavier';
                    inNom.required = true;
                    fNom.appendChild(inNom);
                    form.appendChild(fNom);
                    const fPass = el(doc, 'label', 'sk-users-field is-full');
                    fPass.appendChild(el(doc, 'span', 'sk-users-label', 'Mot de passe initial (8 car. min.)'));
                    const inPass = el(doc, 'input', 'sk-users-input');
                    inPass.type = 'password';
                    inPass.name = 'motDePasse';
                    inPass.autocomplete = 'new-password';
                    inPass.minLength = 8;
                    inPass.required = true;
                    fPass.appendChild(inPass);
                    form.appendChild(fPass);
                    const fAdmin = el(doc, 'label', 'sk-users-check is-full');
                    const inAdmin = el(doc, 'input');
                    inAdmin.type = 'checkbox';
                    inAdmin.name = 'estAdmin';
                    fAdmin.appendChild(inAdmin);
                    fAdmin.appendChild(doc.createTextNode(options.libelleAdmin ?? 'Administrateur du serveur'));
                    form.appendChild(fAdmin);
                    const fSubmit = el(doc, 'div', 'sk-users-actions');
                    const btn = el(doc, 'button', 'sk-users-btn is-primary', 'Créer le compte');
                    btn.type = 'submit';
                    fSubmit.appendChild(btn);
                    form.appendChild(fSubmit);
                    form.addEventListener('submit', (ev) => {
                        ev.preventDefault();
                        const donnees = {
                            identifiant: inLogin.value.trim(),
                            nomAffiche: inNom.value.trim(),
                            motDePasse: inPass.value,
                            estAdmin: inAdmin.checked,
                        };
                        if (!donnees.identifiant || !donnees.nomAffiche) {
                            statutMessage = 'Identifiant et nom affiché requis.';
                            statutErreur = true;
                            majMessage();
                            return;
                        }
                        btn.disabled = true;
                        void Promise.resolve(port.creer?.(donnees))
                            .then(() => {
                            if (detruit)
                                return;
                            form.reset();
                            statutMessage = `Utilisateur « ${donnees.nomAffiche} » créé.`;
                            statutErreur = false;
                            options.surNotification?.(statutMessage, false);
                            rafraichir();
                            contexte.rafraichirNavigation();
                        })
                            .catch((err) => {
                            if (detruit)
                                return;
                            statutMessage = err instanceof Error ? err.message : 'Création refusée.';
                            statutErreur = true;
                            options.surNotification?.(statutMessage, true);
                            majMessage();
                        })
                            .finally(() => {
                            if (!detruit)
                                btn.disabled = false;
                        });
                    });
                    carteCreation.appendChild(form);
                    pile.appendChild(carteCreation);
                }
                // Zone d'extension specifique au projet (ex. droits d'acces par projet)
                if (port.monterComplement) {
                    const extra = el(doc, 'div', 'sk-users-extra');
                    pile.appendChild(extra);
                    complementHost = extra;
                    const res = port.monterComplement(extra, contexte);
                    if (res)
                        instanceComplement = res;
                }
                conteneur.replaceChildren(pile);
            }
            function rafraichir() {
                if (detruit)
                    return;
                majMessage();
                if (zoneListeRef && compteurRef) {
                    rendreListe(zoneListeRef, compteurRef);
                }
                if (instanceComplement && typeof instanceComplement.rafraichir === 'function') {
                    instanceComplement.rafraichir();
                }
            }
            construire();
            if (port.charger) {
                void Promise.resolve(port.charger())
                    .then(() => {
                    enChargement = false;
                    if (!detruit) {
                        rafraichir();
                        contexte.rafraichirNavigation();
                    }
                })
                    .catch((err) => {
                    enChargement = false;
                    if (detruit)
                        return;
                    statutMessage = err instanceof Error ? err.message : 'Chargement des utilisateurs impossible.';
                    statutErreur = true;
                    options.surNotification?.(statutMessage, true);
                    rafraichir();
                });
            }
            return {
                rafraichir,
                detruire() {
                    detruit = true;
                    demonterComplement();
                    conteneur.replaceChildren();
                },
            };
        },
    };
}

  globalObj.SettingsKit = { creerIconeParametres, CSS_UTILISATEURS, genererCssParametres, construireChampRecherche, normaliserTexte, estSectionVisible, lireBadgeSection, sectionCorrespondRecherche, trierSections, creerModaleParametres, creerSectionUtilisateurs };
})(typeof globalThis !== "undefined" ? globalThis : window);
