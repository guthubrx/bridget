/* @guthubrx/theme-kit - bundle navigateur IIFE (zero style inline, CSP strict) */
(function (globalObj) {
  'use strict';

function construireJetons(mode, entree) {
    const estSombre = mode === 'dark';
    return {
        bg: entree.bg,
        sidebar: entree.sidebar,
        panel: entree.panel,
        panel2: entree.panel2 ?? entree.panel,
        sub: entree.sub,
        subHover: entree.subHover,
        border: entree.border,
        borderStrong: entree.borderStrong,
        text: entree.text,
        text2: entree.text2,
        muted: entree.muted,
        accent: entree.accent,
        accentHover: entree.accentHover,
        accentInk: entree.accentInk ?? '#ffffff',
        accentSoft: entree.accentSoft,
        accentBorder: entree.accentBorder,
        ok: entree.ok ?? (estSombre ? '#45b787' : '#1f6f50'),
        okSolid: entree.okSolid ?? (estSombre ? '#359b71' : '#2b8361'),
        okSoft: entree.okSoft ?? (estSombre ? 'rgba(69, 183, 135, 0.14)' : '#eaf6f1'),
        okBorder: entree.okBorder ?? (estSombre ? 'rgba(69, 183, 135, 0.36)' : '#b4dccb'),
        warn: entree.warn ?? (estSombre ? '#d9a04d' : '#8f5810'),
        warnSolid: entree.warnSolid ?? (estSombre ? '#c48b38' : '#b8761c'),
        warnSoft: entree.warnSoft ?? (estSombre ? 'rgba(217, 160, 77, 0.14)' : '#fcf5e8'),
        warnBorder: entree.warnBorder ?? (estSombre ? 'rgba(217, 160, 77, 0.36)' : '#e6cca0'),
        err: entree.err ?? (estSombre ? '#e06c75' : '#a33838'),
        errSolid: entree.errSolid ?? (estSombre ? '#c9565f' : '#bf4b4b'),
        errSoft: entree.errSoft ?? (estSombre ? 'rgba(224, 108, 117, 0.15)' : '#fbf0f0'),
        errBorder: entree.errBorder ?? (estSombre ? 'rgba(224, 108, 117, 0.36)' : '#e5bdbd'),
        simHatchA: entree.simHatchA ?? (estSombre ? 'rgba(89, 173, 138, 0.32)' : 'rgba(47, 133, 100, 0.28)'),
        simHatchB: entree.simHatchB ?? (estSombre ? 'rgba(89, 173, 138, 0.10)' : 'rgba(47, 133, 100, 0.08)'),
        svgBg: entree.svgBg,
        svgDot: entree.svgDot,
        termBg: entree.termBg ?? (estSombre ? '#0d1015' : '#171a21'),
        termFg: entree.termFg ?? (estSombre ? '#c8d3e6' : '#d5deec'),
        scrollThumb: entree.scrollThumb ?? (estSombre ? 'rgba(160, 172, 194, 0.22)' : 'rgba(92, 100, 114, 0.24)'),
        scrollThumbHover: entree.scrollThumbHover ?? entree.accent,
    };
}

const THEMES_SIGNATURE = [
    {
        id: 'claude-obsidienne',
        nom: 'Claude Obsidienne',
        description: 'Noir charbon et bleu net',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f4f3ee',
            sidebar: '#eceae3',
            panel: '#fcfbf8',
            panel2: '#ffffff',
            sub: '#ebe8df',
            subHover: '#e1ddd2',
            border: '#ddd8cc',
            borderStrong: '#c5bfb1',
            text: '#1b1a17',
            text2: '#44413a',
            muted: '#6c685e',
            accent: '#1f72d4',
            accentHover: '#185fb3',
            accentInk: '#ffffff',
            accentSoft: '#e8f1fc',
            accentBorder: '#b6d2f5',
            svgBg: '#f0eee8',
            svgDot: '#d1ccc0',
        }),
        sombre: construireJetons('dark', {
            bg: '#0c0c0c',
            sidebar: '#121212',
            panel: '#1a1a1a',
            panel2: '#1f1f1f',
            sub: '#262626',
            subHover: '#363636',
            border: '#2c2c2c',
            borderStrong: '#414141',
            text: '#f2f2f2',
            text2: '#c9c9c9',
            muted: '#8f8f8f',
            accent: '#1f72d4',
            accentHover: '#2d82e6',
            accentInk: '#ffffff',
            accentSoft: 'rgba(37, 125, 225, 0.16)',
            accentBorder: 'rgba(37, 125, 225, 0.44)',
            svgBg: '#0b0b0b',
            svgDot: '#232323',
            termBg: '#090909',
        }),
    },
    {
        id: 'kairn-classique',
        nom: 'Kairn Classique',
        description: 'Ardoise et papier chaud',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f6f6f3',
            sidebar: '#efefe9',
            panel: '#ffffff',
            panel2: '#ffffff',
            sub: '#efefe9',
            subHover: '#e6e6de',
            border: '#e1e2dc',
            borderStrong: '#c9cbc2',
            text: '#181b20',
            text2: '#3d4450',
            muted: '#5c6472',
            accent: '#3655b3',
            accentHover: '#2c4696',
            accentInk: '#ffffff',
            accentSoft: '#eef2fc',
            accentBorder: '#c5d2f2',
            ok: '#216b4e',
            okSolid: '#2f8564',
            okSoft: '#edf7f2',
            okBorder: '#b8dccb',
            svgBg: '#f2f2ee',
            svgDot: '#d6d7d0',
        }),
        sombre: construireJetons('dark', {
            bg: '#111317',
            sidebar: '#14171d',
            panel: '#171a20',
            panel2: '#1c2028',
            sub: '#1c2028',
            subHover: '#232833',
            border: '#272c36',
            borderStrong: '#373f4e',
            text: '#eceff4',
            text2: '#c5ccd8',
            muted: '#8b94a6',
            accent: '#6c88e8',
            accentHover: '#5875db',
            accentInk: '#0e1320',
            accentSoft: '#1d2438',
            accentBorder: '#33426b',
            ok: '#59ad8a',
            okSolid: '#479474',
            okSoft: '#172721',
            okBorder: '#294d3f',
            svgBg: '#13161c',
            svgDot: '#262c37',
        }),
    },
    {
        id: 'atelier-sable',
        nom: 'Atelier Sable',
        description: 'Graphite brun et cuivre',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f6f1e7',
            sidebar: '#eee6d8',
            panel: '#fffdf8',
            panel2: '#fffdf8',
            sub: '#eee6d7',
            subHover: '#e4d9c6',
            border: '#dfd3be',
            borderStrong: '#c8b89d',
            text: '#231d16',
            text2: '#4d4134',
            muted: '#726353',
            accent: '#b85d28',
            accentHover: '#994b1e',
            accentInk: '#ffffff',
            accentSoft: '#fbefe7',
            accentBorder: '#e8c4ad',
            svgBg: '#f2ecdf',
            svgDot: '#d7cab5',
        }),
        sombre: construireJetons('dark', {
            bg: '#141210',
            sidebar: '#191613',
            panel: '#1e1b18',
            panel2: '#24201c',
            sub: '#28231e',
            subHover: '#352e27',
            border: '#322b25',
            borderStrong: '#473d34',
            text: '#f3ede4',
            text2: '#cfc3b4',
            muted: '#988b7b',
            accent: '#d98a42',
            accentHover: '#e69b56',
            accentInk: '#17120c',
            accentSoft: 'rgba(217, 138, 66, 0.16)',
            accentBorder: 'rgba(217, 138, 66, 0.42)',
            svgBg: '#110f0d',
            svgDot: '#2b2520',
        }),
    },
    {
        id: 'foret-minerale',
        nom: 'Forêt Minérale',
        description: 'Schiste et émeraude',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f1f5f3',
            sidebar: '#e7efeb',
            panel: '#ffffff',
            panel2: '#ffffff',
            sub: '#e6eeea',
            subHover: '#dae6e0',
            border: '#d4e0da',
            borderStrong: '#b6c8bf',
            text: '#14211d',
            text2: '#364d45',
            muted: '#587269',
            accent: '#197a5c',
            accentHover: '#136148',
            accentInk: '#ffffff',
            accentSoft: '#e6f5ef',
            accentBorder: '#afd9c8',
            svgBg: '#edf3f0',
            svgDot: '#cad9d2',
        }),
        sombre: construireJetons('dark', {
            bg: '#0d1312',
            sidebar: '#101817',
            panel: '#141e1c',
            panel2: '#192422',
            sub: '#1d2a28',
            subHover: '#263634',
            border: '#253532',
            borderStrong: '#344a46',
            text: '#e8f1ee',
            text2: '#b6cbc4',
            muted: '#7f9990',
            accent: '#2db88f',
            accentHover: '#3cc99f',
            accentInk: '#091813',
            accentSoft: 'rgba(45, 184, 143, 0.15)',
            accentBorder: 'rgba(45, 184, 143, 0.38)',
            svgBg: '#0b100f',
            svgDot: '#1e2c29',
        }),
    },
    {
        id: 'encre-polaire',
        nom: 'Encre Polaire',
        description: 'Nuit marine et azur',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f5f7fb',
            sidebar: '#eef2f8',
            panel: '#ffffff',
            panel2: '#ffffff',
            sub: '#eaeff7',
            subHover: '#dfe7f3',
            border: '#d8e1ee',
            borderStrong: '#bac8dd',
            text: '#0f172a',
            text2: '#334155',
            muted: '#64748b',
            accent: '#2563eb',
            accentHover: '#1d4ed8',
            accentInk: '#ffffff',
            accentSoft: '#eaf1fe',
            accentBorder: '#bdd2fb',
            svgBg: '#f1f5fb',
            svgDot: '#cbd5e1',
        }),
        sombre: construireJetons('dark', {
            bg: '#0b101b',
            sidebar: '#0e1524',
            panel: '#121b2d',
            panel2: '#172136',
            sub: '#1b273e',
            subHover: '#23324f',
            border: '#24334f',
            borderStrong: '#34486e',
            text: '#ebf1fb',
            text2: '#bac9e2',
            muted: '#8195b7',
            accent: '#38bdf8',
            accentHover: '#5ccbfa',
            accentInk: '#081826',
            accentSoft: 'rgba(56, 189, 248, 0.15)',
            accentBorder: 'rgba(56, 189, 248, 0.40)',
            svgBg: '#090e18',
            svgDot: '#1e2b44',
        }),
    },
    {
        id: 'carbone-craie',
        nom: 'Carbone & Craie',
        description: 'Monochrome neutre',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f7f7f7',
            sidebar: '#efefef',
            panel: '#ffffff',
            panel2: '#fafafa',
            sub: '#ebebeb',
            subHover: '#dfdfdf',
            border: '#dadada',
            borderStrong: '#bdbdbd',
            text: '#111111',
            text2: '#3a3a3a',
            muted: '#666666',
            accent: '#27272a',
            accentHover: '#09090b',
            accentInk: '#ffffff',
            accentSoft: '#e9e9ec',
            accentBorder: '#a1a1aa',
            svgBg: '#f1f1f1',
            svgDot: '#d4d4d4',
        }),
        sombre: construireJetons('dark', {
            bg: '#101010',
            sidebar: '#141414',
            panel: '#1b1b1b',
            panel2: '#222222',
            sub: '#2b2b2b',
            subHover: '#383838',
            border: '#2f2f2f',
            borderStrong: '#454545',
            text: '#f5f5f5',
            text2: '#cccccc',
            muted: '#8c8c8c',
            accent: '#e4e4e7',
            accentHover: '#ffffff',
            accentInk: '#111111',
            accentSoft: 'rgba(228, 228, 231, 0.14)',
            accentBorder: 'rgba(228, 228, 231, 0.42)',
            svgBg: '#0d0d0d',
            svgDot: '#232323',
        }),
    },
    {
        id: 'kiosk-boulevard',
        nom: 'Kiosk Boulevard',
        description: 'Pierre de Paris, vert wagon et or vitrine',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f5f2ea',
            sidebar: '#ebe7dc',
            panel: '#fdfcf8',
            panel2: '#ffffff',
            sub: '#e9e4d7',
            subHover: '#dfd8c7',
            border: '#ddd7c9',
            borderStrong: '#c3bba8',
            text: '#161d26',
            text2: '#3b4654',
            muted: '#626c78',
            accent: '#0f6b56',
            accentHover: '#0b5645',
            accentInk: '#ffffff',
            accentSoft: '#e6f4ef',
            accentBorder: '#aad7c7',
            ok: '#1b7858',
            okSolid: '#20a67e',
            okSoft: '#e8f6f0',
            okBorder: '#b1decb',
            warn: '#9a620b',
            warnSolid: '#c9881b',
            warnSoft: '#fdf4df',
            warnBorder: '#ebd096',
            svgBg: '#f0ede4',
            svgDot: '#cfc8b8',
        }),
        sombre: construireJetons('dark', {
            bg: '#0f1417',
            sidebar: '#12191c',
            panel: '#172024',
            panel2: '#1c272c',
            sub: '#212d33',
            subHover: '#2b3a42',
            border: '#253339',
            borderStrong: '#354952',
            text: '#f0eee7',
            text2: '#c4c9c5',
            muted: '#869395',
            accent: '#24b086',
            accentHover: '#2fc498',
            accentInk: '#071914',
            accentSoft: 'rgba(36, 176, 134, 0.16)',
            accentBorder: 'rgba(36, 176, 134, 0.42)',
            ok: '#3cc196',
            okSolid: '#2ea07b',
            okSoft: 'rgba(60, 193, 150, 0.14)',
            okBorder: 'rgba(60, 193, 150, 0.36)',
            warn: '#f0ba47',
            warnSolid: '#d49d2a',
            warnSoft: 'rgba(240, 186, 71, 0.15)',
            warnBorder: 'rgba(240, 186, 71, 0.40)',
            svgBg: '#0c1113',
            svgDot: '#202d32',
        }),
    },
    {
        id: 'kiosk-presse',
        nom: 'Kiosk Presse',
        description: 'Papier crème, bleu nuit parisien et or vitrine',
        categorie: 'signature',
        clair: construireJetons('light', {
            bg: '#f8f5ec',
            sidebar: '#f0ebde',
            panel: '#fffdf7',
            panel2: '#ffffff',
            sub: '#ede6d6',
            subHover: '#e3dac5',
            border: '#e2dac8',
            borderStrong: '#c8bda6',
            text: '#151c33',
            text2: '#384366',
            muted: '#646e88',
            accent: '#1d357a',
            accentHover: '#162961',
            accentInk: '#ffffff',
            accentSoft: '#eaeefa',
            accentBorder: '#bcc7ea',
            ok: '#15755c',
            okSolid: '#20a67e',
            okSoft: '#e7f5f0',
            okBorder: '#add8c9',
            warn: '#9c6508',
            warnSolid: '#c9881b',
            warnSoft: '#fef4d9',
            warnBorder: '#ebd08f',
            svgBg: '#f3efe3',
            svgDot: '#d6cdb9',
        }),
        sombre: construireJetons('dark', {
            bg: '#0e1320',
            sidebar: '#111829',
            panel: '#161f35',
            panel2: '#1c2742',
            sub: '#212e4d',
            subHover: '#2b3b61',
            border: '#263352',
            borderStrong: '#374973',
            text: '#f2efe8',
            text2: '#c5cbe0',
            muted: '#8994b3',
            accent: '#e8b035',
            accentHover: '#f5c14c',
            accentInk: '#141926',
            accentSoft: 'rgba(232, 176, 53, 0.16)',
            accentBorder: 'rgba(232, 176, 53, 0.44)',
            ok: '#29b58b',
            okSolid: '#1f9471',
            okSoft: 'rgba(41, 181, 139, 0.15)',
            okBorder: 'rgba(41, 181, 139, 0.38)',
            warn: '#e8844a',
            warnSolid: '#cf6b32',
            warnSoft: 'rgba(232, 132, 74, 0.16)',
            warnBorder: 'rgba(232, 132, 74, 0.44)',
            svgBg: '#0b101b',
            svgDot: '#202c47',
        }),
    },
];

const THEMES_CLASSIQUES_A = [
    {
        id: 'nord',
        nom: 'Nord',
        description: 'Arctique glacé',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#eceff4',
            sidebar: '#e5e9f0',
            panel: '#f8f9fb',
            panel2: '#ffffff',
            sub: '#e5e9f0',
            subHover: '#d8dee9',
            border: '#d8dee9',
            borderStrong: '#bcc5d6',
            text: '#2e3440',
            text2: '#3b4252',
            muted: '#5e697d',
            accent: '#4c6f9c',
            accentHover: '#3e5c84',
            accentInk: '#ffffff',
            accentSoft: '#e4ecf5',
            accentBorder: '#b2c7df',
            ok: '#4d7c49',
            warn: '#996c1f',
            err: '#a9414a',
            svgBg: '#e8ecf2',
            svgDot: '#c9d2e0',
        }),
        sombre: construireJetons('dark', {
            bg: '#242933',
            sidebar: '#292f3b',
            panel: '#2e3440',
            panel2: '#3b4252',
            sub: '#3b4252',
            subHover: '#434c5e',
            border: '#434c5e',
            borderStrong: '#525d73',
            text: '#eceff4',
            text2: '#d8dee9',
            muted: '#9ba6ba',
            accent: '#88c0d0',
            accentHover: '#9fd0de',
            accentInk: '#1c222b',
            accentSoft: 'rgba(136, 192, 208, 0.16)',
            accentBorder: 'rgba(136, 192, 208, 0.42)',
            ok: '#a3be8c',
            warn: '#ebcb8b',
            err: '#bf616a',
            svgBg: '#222730',
            svgDot: '#3a4252',
        }),
    },
    {
        id: 'dracula',
        nom: 'Dracula',
        description: 'Sombre violet et néon doux',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#f8f8f2',
            sidebar: '#efefe7',
            panel: '#ffffff',
            panel2: '#ffffff',
            sub: '#efefe6',
            subHover: '#e5e4d9',
            border: '#dddcd0',
            borderStrong: '#c5c3b4',
            text: '#1f1f28',
            text2: '#44475a',
            muted: '#626784',
            accent: '#644ac9',
            accentHover: '#533bb0',
            accentInk: '#ffffff',
            accentSoft: '#efeafd',
            accentBorder: '#cab9f6',
            ok: '#187c3a',
            warn: '#945d12',
            err: '#be2a3c',
            svgBg: '#f3f3ec',
            svgDot: '#d4d3c6',
        }),
        sombre: construireJetons('dark', {
            bg: '#21222c',
            sidebar: '#252733',
            panel: '#282a36',
            panel2: '#313444',
            sub: '#343746',
            subHover: '#44475a',
            border: '#3c3f52',
            borderStrong: '#525670',
            text: '#f8f8f2',
            text2: '#d6d8e5',
            muted: '#949dc2',
            accent: '#bd93f9',
            accentHover: '#cda9ff',
            accentInk: '#1c1829',
            accentSoft: 'rgba(189, 147, 249, 0.16)',
            accentBorder: 'rgba(189, 147, 249, 0.42)',
            ok: '#50fa7b',
            warn: '#ffb86c',
            err: '#ff5555',
            svgBg: '#1e1f29',
            svgDot: '#383b4d',
        }),
    },
    {
        id: 'catppuccin',
        nom: 'Catppuccin',
        description: 'Mocha et Latte pastel',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#eff1f5',
            sidebar: '#e6e9ef',
            panel: '#ffffff',
            panel2: '#f9fafc',
            sub: '#e6e9ef',
            subHover: '#dce0e8',
            border: '#ccd0da',
            borderStrong: '#bcc0cc',
            text: '#4c4f69',
            text2: '#5c5f77',
            muted: '#6c6f85',
            accent: '#8839ef',
            accentHover: '#7429d6',
            accentInk: '#ffffff',
            accentSoft: '#f2e8fd',
            accentBorder: '#d2b4f8',
            ok: '#40a02b',
            warn: '#b86b11',
            err: '#d20f39',
            svgBg: '#ebedf2',
            svgDot: '#c9ced9',
        }),
        sombre: construireJetons('dark', {
            bg: '#181825',
            sidebar: '#1b1b29',
            panel: '#1e1e2e',
            panel2: '#27273a',
            sub: '#2a2b3d',
            subHover: '#35374e',
            border: '#313244',
            borderStrong: '#45475a',
            text: '#cdd6f4',
            text2: '#bac2de',
            muted: '#9399b2',
            accent: '#cba6f7',
            accentHover: '#d8b9fb',
            accentInk: '#181825',
            accentSoft: 'rgba(203, 166, 247, 0.16)',
            accentBorder: 'rgba(203, 166, 247, 0.42)',
            ok: '#a6e3a1',
            warn: '#f9e2af',
            err: '#f38ba8',
            svgBg: '#151521',
            svgDot: '#303245',
        }),
    },
    {
        id: 'tokyo-night',
        nom: 'Tokyo Night',
        description: 'Indigo nocturne et jour',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#e6e7ed',
            sidebar: '#dfe1e8',
            panel: '#f4f5f8',
            panel2: '#ffffff',
            sub: '#dcdfe7',
            subHover: '#cfd4e0',
            border: '#c7cddb',
            borderStrong: '#aeb6ca',
            text: '#2c3148',
            text2: '#464d6b',
            muted: '#5f6787',
            accent: '#2e6fe0',
            accentHover: '#235cc2',
            accentInk: '#ffffff',
            accentSoft: '#e4edfd',
            accentBorder: '#b2ccf8',
            ok: '#3d7a47',
            warn: '#8f5e15',
            err: '#b83749',
            svgBg: '#e2e4ec',
            svgDot: '#c4cad9',
        }),
        sombre: construireJetons('dark', {
            bg: '#16161e',
            sidebar: '#181924',
            panel: '#1a1b26',
            panel2: '#24283b',
            sub: '#24283b',
            subHover: '#2f354d',
            border: '#2d334a',
            borderStrong: '#414868',
            text: '#c0caf5',
            text2: '#a9b1d6',
            muted: '#7f89b0',
            accent: '#7aa2f7',
            accentHover: '#92b4fa',
            accentInk: '#121521',
            accentSoft: 'rgba(122, 162, 247, 0.16)',
            accentBorder: 'rgba(122, 162, 247, 0.42)',
            ok: '#9ece6a',
            warn: '#e0af68',
            err: '#f7768e',
            svgBg: '#14151e',
            svgDot: '#2b3047',
        }),
    },
    {
        id: 'gruvbox',
        nom: 'Gruvbox',
        description: 'Rétro chaud ambre',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#fbf1c7',
            sidebar: '#f2e5bc',
            panel: '#fdf6dc',
            panel2: '#fffbeb',
            sub: '#ebdbb2',
            subHover: '#e0cfa3',
            border: '#d5c4a1',
            borderStrong: '#bda984',
            text: '#282828',
            text2: '#4b443c',
            muted: '#665c54',
            accent: '#af3a03',
            accentHover: '#8f2f02',
            accentInk: '#ffffff',
            accentSoft: '#f6e1c8',
            accentBorder: '#dfba91',
            ok: '#68740e',
            warn: '#9d6409',
            err: '#9d0006',
            svgBg: '#f6ecc0',
            svgDot: '#d4c39b',
        }),
        sombre: construireJetons('dark', {
            bg: '#1d2021',
            sidebar: '#242424',
            panel: '#282828',
            panel2: '#32302f',
            sub: '#3c3836',
            subHover: '#504945',
            border: '#3c3836',
            borderStrong: '#5a524c',
            text: '#ebdbb2',
            text2: '#d5c4a1',
            muted: '#a89984',
            accent: '#fabd2f',
            accentHover: '#fccb56',
            accentInk: '#1d1b18',
            accentSoft: 'rgba(250, 189, 47, 0.16)',
            accentBorder: 'rgba(250, 189, 47, 0.42)',
            ok: '#b8bb26',
            warn: '#fe8019',
            err: '#fb4934',
            svgBg: '#1b1d1e',
            svgDot: '#3a3633',
        }),
    },
];

const THEMES_CLASSIQUES_B = [
    {
        id: 'solarized',
        nom: 'Solarized',
        description: 'Pétrole et parchemin',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#fdf6e3',
            sidebar: '#f5eed8',
            panel: '#fffbf0',
            panel2: '#ffffff',
            sub: '#eee8d5',
            subHover: '#e3dcc5',
            border: '#ded7c0',
            borderStrong: '#c7bfa5',
            text: '#073642',
            text2: '#3d5860',
            muted: '#586e75',
            accent: '#1c75b5',
            accentHover: '#155f94',
            accentInk: '#ffffff',
            accentSoft: '#e4f0f8',
            accentBorder: '#a9cde6',
            ok: '#5b7600',
            warn: '#996f00',
            err: '#b82825',
            svgBg: '#f9f2dd',
            svgDot: '#d7cfb8',
        }),
        sombre: construireJetons('dark', {
            bg: '#00212b',
            sidebar: '#002631',
            panel: '#002b36',
            panel2: '#073642',
            sub: '#093c49',
            subHover: '#104c5c',
            border: '#124654',
            borderStrong: '#245e6e',
            text: '#eee8d5',
            text2: '#b6c5c8',
            muted: '#839496',
            accent: '#2aa198',
            accentHover: '#38b5ac',
            accentInk: '#001e26',
            accentSoft: 'rgba(42, 161, 152, 0.18)',
            accentBorder: 'rgba(42, 161, 152, 0.44)',
            ok: '#859900',
            warn: '#b58900',
            err: '#dc322f',
            svgBg: '#001e27',
            svgDot: '#12424f',
        }),
    },
    {
        id: 'rose-pine',
        nom: 'Rosé Pine',
        description: 'Prune velours et aube',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#faf4ed',
            sidebar: '#f2e9e1',
            panel: '#fffaf3',
            panel2: '#ffffff',
            sub: '#f2e9de',
            subHover: '#e8ddd0',
            border: '#dfdad9',
            borderStrong: '#cac0bc',
            text: '#393552',
            text2: '#575279',
            muted: '#797593',
            accent: '#8264a1',
            accentHover: '#6c508a',
            accentInk: '#ffffff',
            accentSoft: '#f2ecf8',
            accentBorder: '#d1c2e3',
            ok: '#286983',
            warn: '#a66d1c',
            err: '#b4637a',
            svgBg: '#f6efe7',
            svgDot: '#d9cfc7',
        }),
        sombre: construireJetons('dark', {
            bg: '#15131f',
            sidebar: '#191724',
            panel: '#1f1d2e',
            panel2: '#26233a',
            sub: '#2a273f',
            subHover: '#363250',
            border: '#312e47',
            borderStrong: '#464163',
            text: '#e0def4',
            text2: '#b8b4d6',
            muted: '#908caa',
            accent: '#c4a7e7',
            accentHover: '#d3bcf0',
            accentInk: '#191724',
            accentSoft: 'rgba(196, 167, 231, 0.16)',
            accentBorder: 'rgba(196, 167, 231, 0.42)',
            ok: '#9ccfd8',
            warn: '#f6c177',
            err: '#eb6f92',
            svgBg: '#13111c',
            svgDot: '#2f2c45',
        }),
    },
    {
        id: 'everforest',
        nom: 'Everforest',
        description: 'Mousse douce et brume',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#fdf6e3',
            sidebar: '#f4f0d9',
            panel: '#fffcf2',
            panel2: '#ffffff',
            sub: '#efebd4',
            subHover: '#e5e0c5',
            border: '#dcd6b8',
            borderStrong: '#c5be9c',
            text: '#3c474d',
            text2: '#56635f',
            muted: '#6f7c73',
            accent: '#58781a',
            accentHover: '#476213',
            accentInk: '#ffffff',
            accentSoft: '#edf2df',
            accentBorder: '#c3d19f',
            ok: '#3a7d5c',
            warn: '#9a6b17',
            err: '#b84245',
            svgBg: '#f8f2dd',
            svgDot: '#d6d0b4',
        }),
        sombre: construireJetons('dark', {
            bg: '#232a2e',
            sidebar: '#283035',
            panel: '#2d353b',
            panel2: '#343f44',
            sub: '#374247',
            subHover: '#424f54',
            border: '#414c50',
            borderStrong: '#536166',
            text: '#d3c6aa',
            text2: '#b9b098',
            muted: '#8f9a92',
            accent: '#a7c080',
            accentHover: '#b8cf95',
            accentInk: '#1e2629',
            accentSoft: 'rgba(167, 192, 128, 0.16)',
            accentBorder: 'rgba(167, 192, 128, 0.42)',
            ok: '#83c092',
            warn: '#dbbc7f',
            err: '#e67e80',
            svgBg: '#20262a',
            svgDot: '#3a454a',
        }),
    },
    {
        id: 'one-dark',
        nom: 'One Dark',
        description: 'Atom Pro équilibré',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#fafafa',
            sidebar: '#f0f1f3',
            panel: '#ffffff',
            panel2: '#ffffff',
            sub: '#eceef1',
            subHover: '#e2e5ea',
            border: '#dbdfe5',
            borderStrong: '#c2c8d1',
            text: '#2c3038',
            text2: '#4b5260',
            muted: '#696c77',
            accent: '#346ce0',
            accentHover: '#2859c4',
            accentInk: '#ffffff',
            accentSoft: '#e8effd',
            accentBorder: '#b7ccf8',
            ok: '#3c803b',
            warn: '#986801',
            err: '#c93c37',
            svgBg: '#f4f5f7',
            svgDot: '#d4d8df',
        }),
        sombre: construireJetons('dark', {
            bg: '#1e2227',
            sidebar: '#21252b',
            panel: '#282c34',
            panel2: '#2f343e',
            sub: '#323842',
            subHover: '#3e4451',
            border: '#3a404d',
            borderStrong: '#4d5566',
            text: '#dce0e8',
            text2: '#abb2bf',
            muted: '#828997',
            accent: '#61afef',
            accentHover: '#78bdf5',
            accentInk: '#182029',
            accentSoft: 'rgba(97, 175, 239, 0.16)',
            accentBorder: 'rgba(97, 175, 239, 0.42)',
            ok: '#98c379',
            warn: '#e5c07b',
            err: '#e06c75',
            svgBg: '#1b1f24',
            svgDot: '#333944',
        }),
    },
    {
        id: 'github',
        nom: 'GitHub',
        description: 'Neutre technique net',
        categorie: 'classique',
        clair: construireJetons('light', {
            bg: '#f6f8fa',
            sidebar: '#eef1f5',
            panel: '#ffffff',
            panel2: '#ffffff',
            sub: '#eef1f5',
            subHover: '#e3e8ee',
            border: '#d0d7de',
            borderStrong: '#b6c0cb',
            text: '#1f2328',
            text2: '#424a53',
            muted: '#59636e',
            accent: '#0969da',
            accentHover: '#0757b8',
            accentInk: '#ffffff',
            accentSoft: '#ddf4ff',
            accentBorder: '#9ecbff',
            ok: '#1a7f37',
            warn: '#9a6700',
            err: '#cf222e',
            svgBg: '#f3f5f8',
            svgDot: '#cfd6de',
        }),
        sombre: construireJetons('dark', {
            bg: '#0d1117',
            sidebar: '#11161d',
            panel: '#161b22',
            panel2: '#1c2128',
            sub: '#21262d',
            subHover: '#2b313a',
            border: '#30363d',
            borderStrong: '#484f58',
            text: '#e6edf3',
            text2: '#b1bac4',
            muted: '#8b949e',
            accent: '#58a6ff',
            accentHover: '#79b8ff',
            accentInk: '#0d1117',
            accentSoft: 'rgba(88, 166, 255, 0.16)',
            accentBorder: 'rgba(88, 166, 255, 0.42)',
            ok: '#3fb950',
            warn: '#d29922',
            err: '#f85149',
            svgBg: '#0b0e14',
            svgDot: '#262c36',
        }),
    },
];

const THEMES_CLASSIQUES = [
    ...THEMES_CLASSIQUES_A,
    ...THEMES_CLASSIQUES_B,
];
const THEMES_DEFAUT = [
    ...THEMES_SIGNATURE,
    ...THEMES_CLASSIQUES,
];
const PREFERENCES_DEFAUT = {
    mode: 'dark',
    themeClair: 'claude-obsidienne',
    themeSombre: 'claude-obsidienne',
    styleIcones: 'equilibre',
};
function trouverTheme(idTheme, themes = THEMES_DEFAUT) {
    const trouve = idTheme ? themes.find((t) => t.id === idTheme) : undefined;
    return trouve ?? themes[0];
}

const CORRESPONDANCES_VARIABLES = [
    ['bg', '--bg'],
    ['sidebar', '--sidebar'],
    ['panel', '--panel'],
    ['panel2', '--panel-2'],
    ['sub', '--sub'],
    ['subHover', '--sub-hover'],
    ['border', '--border'],
    ['borderStrong', '--border-strong'],
    ['text', '--text'],
    ['text2', '--text-2'],
    ['muted', '--muted'],
    ['accent', '--accent'],
    ['accentHover', '--accent-hover'],
    ['accentInk', '--accent-ink'],
    ['accentSoft', '--accent-soft'],
    ['accentBorder', '--accent-border'],
    ['ok', '--ok'],
    ['okSolid', '--ok-solid'],
    ['okSoft', '--ok-soft'],
    ['okBorder', '--ok-border'],
    ['warn', '--warn'],
    ['warnSolid', '--warn-solid'],
    ['warnSoft', '--warn-soft'],
    ['warnBorder', '--warn-border'],
    ['err', '--err'],
    ['errSolid', '--err-solid'],
    ['errSoft', '--err-soft'],
    ['errBorder', '--err-border'],
    ['simHatchA', '--sim-hatch-a'],
    ['simHatchB', '--sim-hatch-b'],
    ['svgBg', '--svg-bg'],
    ['svgDot', '--svg-dot'],
    ['termBg', '--term-bg'],
    ['termFg', '--term-fg'],
    ['scrollThumb', '--scroll-thumb'],
    ['scrollThumbHover', '--scroll-thumb-hover'],
];
function blocVariables(jetons) {
    return CORRESPONDANCES_VARIABLES.map(([cle, nomCss]) => `  ${nomCss}: ${jetons[cle]};`).join('\n');
}
function blocPastille(id, variante, jetons) {
    const pref = `.tk-sw-${id}-${variante}`;
    return [
        `${pref} { background: ${jetons.bg}; }`,
        `${pref} .tk-sw-top { background: ${jetons.bg}; }`,
        `${pref} .tk-sw-bot { background: ${jetons.panel2}; }`,
        `${pref} .tk-sw-acc { background: ${jetons.accent}; }`,
    ].join('\n');
}
const CSS_COMPOSANT_SELECTEUR = `
/* Selecteur compact @guthubrx/theme-kit (zero style inline, CSP strict, angles sobres 4-6 px) */
.tk-picker { display: flex; flex-direction: column; gap: 10px; color: var(--text); }
.tk-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.tk-bar-lbl { display: flex; flex-direction: column; gap: 2px; }
.tk-bar-lbl strong { font-size: 13px; font-weight: 700; color: var(--text); }
.tk-bar-lbl span { font-size: 11.5px; color: var(--muted); }
.tk-seg {
  display: inline-flex; align-items: center; gap: 2px; padding: 2px;
  border-radius: 4px; border: 1px solid var(--border-strong); background: var(--sub);
}
.tk-seg-btn {
  display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 10px;
  border: none; border-radius: 3px; background: transparent; color: var(--text-2);
  font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.tk-seg-btn:hover { color: var(--text); }
.tk-seg-btn.is-active {
  background: var(--panel); color: var(--text);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
}
.tk-seg-btn:focus-visible, .tk-cat-btn:focus-visible, .tk-swatch-btn:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.tk-cats { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.tk-cat-btn {
  height: 26px; padding: 0 10px; border-radius: 4px;
  border: 1px solid var(--border); background: var(--sub); color: var(--text-2);
  font-size: 11.5px; font-weight: 600; cursor: pointer;
}
.tk-cat-btn:hover { border-color: var(--border-strong); color: var(--text); }
.tk-cat-btn.is-active {
  background: var(--accent-soft); border-color: var(--accent-border); color: var(--accent);
}
.tk-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(148px, 1fr)); gap: 7px;
}
.tk-card {
  background: var(--panel); border: 1px solid var(--border); border-radius: 5px;
  padding: 7px 8px 6px; display: flex; flex-direction: column; align-items: center;
  gap: 4px; cursor: pointer; text-align: center;
  transition: border-color 0.14s ease, background-color 0.14s ease;
}
.tk-card:hover { border-color: var(--border-strong); background: var(--sub); }
.tk-card.has-active { border-color: var(--accent-border); }
.tk-swatches { display: flex; align-items: center; justify-content: center; gap: 6px; }
.tk-swatch-btn {
  position: relative; width: 38px; height: 38px; border-radius: 50%;
  border: 2px solid transparent; background: transparent; padding: 0;
  display: inline-grid; place-items: center; cursor: pointer;
  transition: transform 0.12s ease, border-color 0.12s ease;
}
.tk-swatch-btn:hover { transform: scale(1.07); }
.tk-swatch-btn.is-picked { border-color: var(--accent); transform: scale(1); }
.tk-swatch-disc {
  width: 30px; height: 30px; border-radius: 50%; position: relative; overflow: hidden;
  border: 1px solid rgba(128, 128, 128, 0.36); display: flex; flex-direction: column;
}
.tk-sw-top { height: 55%; width: 100%; }
.tk-sw-bot {
  height: 45%; width: 100%; display: flex; align-items: center;
  justify-content: flex-end; padding-right: 4px;
}
.tk-sw-acc { width: 11px; height: 5px; border-radius: 2px; }
.tk-mode-dot {
  position: absolute; right: -1px; bottom: -1px; width: 15px; height: 15px;
  border-radius: 50%; background: var(--panel); border: 1px solid var(--border-strong);
  color: var(--text); font-size: 9px; display: grid; place-items: center; line-height: 1;
}
.tk-name { font-size: 12px; font-weight: 700; color: var(--text); line-height: 1.2; }
.tk-sub { font-size: 10.5px; color: var(--muted); line-height: 1.25; }
.tk-summary {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  flex-wrap: wrap; padding: 6px 10px; border-radius: 4px;
  background: var(--sub); border: 1px solid var(--border);
  font-size: 12px; color: var(--text-2);
}
.tk-summary strong { color: var(--text); }
.tk-summary-badge {
  font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px;
  color: var(--accent); font-weight: 600;
}
.tk-ico-prev {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
}
.tk-ico-prev-lbl { font-size: 11px; color: var(--muted); margin-right: 2px; }
.tk-demo-pill {
  display: inline-flex; align-items: center; gap: 5px;
  font-size: 10.5px; font-weight: 600; padding: 2px 7px; border-radius: 3px;
  border: 1px solid var(--border-strong); background: var(--panel); color: var(--text-2);
}
.tk-demo-pill[data-pill-tone="err"] { border-color: var(--err-border); background: var(--err-soft); color: var(--err); }
.tk-demo-pill[data-pill-tone="warn"] { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.tk-demo-pill[data-pill-tone="ok"] { border-color: var(--ok-border); background: var(--ok-soft); color: var(--ok); }
.tk-demo-pill[data-pill-tone="accent"] { border-color: var(--accent-border); background: var(--accent-soft); color: var(--accent); }
.tk-demo-ico { width: 12px; height: 12px; flex-shrink: 0; display: inline-block; }
.tk-demo-ico[data-icon-tone="err"] { color: var(--err); }
.tk-demo-ico[data-icon-tone="warn"] { color: var(--warn); }
.tk-demo-ico[data-icon-tone="ok"] { color: var(--ok); }
.tk-demo-ico[data-icon-tone="accent"] { color: var(--accent); }
.tk-ico-block { display: flex; flex-direction: column; gap: 6px; }

/* Dosage global des couleurs sur les icones et pastilles (neutre / equilibre / expressif) */
html[data-icon-style="neutre"] [data-icon-tone],
html[data-icon-style="neutre"] .ik-ico[class*="is-tone-"] {
  color: var(--muted);
}
html[data-icon-style="neutre"] [data-pill-tone],
html[data-icon-style="neutre"] .ik-pill[class*="is-tone-"],
html[data-icon-style="neutre"] .ik-pill.is-nouveau,
html[data-icon-style="neutre"] .ik-pill.is-resolu,
html[data-icon-style="neutre"] .ik-pill.is-critique,
html[data-icon-style="neutre"] .ck-pill.is-nouveaute,
html[data-icon-style="neutre"] .ck-pill.is-correction,
html[data-icon-style="neutre"] .hgk-pill,
html[data-icon-style="neutre"] .sk-users-pill.is-admin {
  border-color: var(--border-strong);
  background: var(--panel);
  color: var(--text-2);
}
html[data-icon-style="neutre"] .ik-dd.is-compact:not(.is-open) .ik-dd-trigger[data-tone]:not(:hover) {
  border-color: var(--border-strong);
}

html[data-icon-style="equilibre"] [data-icon-tone="accent"],
html[data-icon-style="equilibre"] .ik-ico.is-tone-accent {
  color: var(--text-2);
}
html[data-icon-style="equilibre"] [data-pill-tone="accent"],
html[data-icon-style="equilibre"] [data-pill-tone="warn"],
html[data-icon-style="equilibre"] [data-pill-tone="ok"],
html[data-icon-style="equilibre"] .ik-pill.is-tone-accent,
html[data-icon-style="equilibre"] .ik-pill.is-nouveau,
html[data-icon-style="equilibre"] .ik-pill.is-tone-warn,
html[data-icon-style="equilibre"] .ik-pill.is-tone-ok,
html[data-icon-style="equilibre"] .ik-pill.is-resolu,
html[data-icon-style="equilibre"] .ck-pill.is-nouveaute,
html[data-icon-style="equilibre"] .ck-pill.is-correction,
html[data-icon-style="equilibre"] .hgk-pill,
html[data-icon-style="equilibre"] .sk-users-pill.is-admin {
  border-color: var(--border-strong);
  background: var(--panel);
  color: var(--text-2);
}
html[data-icon-style="equilibre"] .ik-dd.is-compact:not(.is-open) .ik-dd-trigger[data-tone="accent"]:not(:hover),
html[data-icon-style="equilibre"] .ik-dd.is-compact:not(.is-open) .ik-dd-trigger[data-tone="warn"]:not(:hover),
html[data-icon-style="equilibre"] .ik-dd.is-compact:not(.is-open) .ik-dd-trigger[data-tone="ok"]:not(:hover) {
  border-color: var(--border-strong);
}
html[data-icon-style="neutre"] .ik-dd.is-compact .ik-dd-trigger[data-tone]:hover,
html[data-icon-style="neutre"] .ik-dd.is-compact.is-open .ik-dd-trigger[data-tone],
html[data-icon-style="equilibre"] .ik-dd.is-compact .ik-dd-trigger[data-tone]:hover,
html[data-icon-style="equilibre"] .ik-dd.is-compact.is-open .ik-dd-trigger[data-tone] {
  border-color: var(--accent);
}
`.trim();
/** Génère la feuille CSS complète (variables des thèmes + classes de pastilles + sélecteur compact). */
function genererCssThemes(themes = THEMES_DEFAUT) {
    const sections = [
        '/* Feuille generee par @guthubrx/theme-kit : zero style inline, compatible CSP strict. */',
    ];
    for (const theme of themes) {
        sections.push(`/* Theme : ${theme.nom} (${theme.categorie}) */\n`
            + `html[data-mode="light"][data-light-theme="${theme.id}"],\n`
            + `html[data-mode="light"][data-light-theme="${theme.id}"] body {\n`
            + `${blocVariables(theme.clair)}\n`
            + `}\n`
            + `html[data-mode="dark"][data-dark-theme="${theme.id}"],\n`
            + `html[data-mode="dark"][data-dark-theme="${theme.id}"] body,\n`
            + `html[data-mode="dark"][data-dark-theme="${theme.id}"] body.dark {\n`
            + `${blocVariables(theme.sombre)}\n`
            + `}`);
    }
    const pastilles = ['/* Pastilles de previsualisation (CSS pur sans style inline) */'];
    for (const theme of themes) {
        pastilles.push(blocPastille(theme.id, 'light', theme.clair));
        pastilles.push(blocPastille(theme.id, 'dark', theme.sombre));
    }
    sections.push(pastilles.join('\n'));
    sections.push(CSS_COMPOSANT_SELECTEUR);
    return `${sections.join('\n\n')}\n`;
}

const MODES_VALIDES = new Set(['light', 'dark', 'system']);
const STYLES_ICONES_VALIDES = new Set(['neutre', 'equilibre', 'expressif']);
function estModeValide(valeur) {
    return typeof valeur === 'string' && MODES_VALIDES.has(valeur);
}
function estStyleIconesValide(valeur) {
    return typeof valeur === 'string' && STYLES_ICONES_VALIDES.has(valeur);
}
/** Crée un adaptateur de stockage navigateur basé sur localStorage, avec reprise éventuelle d'une ancienne clé clair/sombre. */
function creerStockageLocal(cle = 'theme_kit_prefs', cleLegacyMode) {
    return {
        lire() {
            if (typeof globalThis.localStorage === 'undefined')
                return null;
            try {
                const brut = globalThis.localStorage.getItem(cle);
                if (brut) {
                    const analyse = JSON.parse(brut);
                    if (analyse && typeof analyse === 'object')
                        return analyse;
                }
                if (cleLegacyMode) {
                    const ancien = globalThis.localStorage.getItem(cleLegacyMode);
                    if (ancien === 'light' || ancien === 'dark') {
                        return { mode: ancien };
                    }
                }
            }
            catch {
                return null;
            }
            return null;
        },
        ecrire(preferences) {
            if (typeof globalThis.localStorage === 'undefined')
                return;
            try {
                globalThis.localStorage.setItem(cle, JSON.stringify(preferences));
                if (cleLegacyMode && (preferences.mode === 'light' || preferences.mode === 'dark')) {
                    globalThis.localStorage.setItem(cleLegacyMode, preferences.mode);
                }
            }
            catch {
                // Stockage indisponible (navigation privée stricte) : ignoré sans casser l'interface.
            }
        },
    };
}
function detecterModeSysteme() {
    if (typeof globalThis.matchMedia !== 'function')
        return 'dark';
    return globalThis.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
/** Crée le contrôleur principal qui gère le mode, les deux thèmes mixables et la synchronisation DOM. */
function creerControleurThemes(options = {}) {
    const catalogue = options.themes && options.themes.length > 0 ? options.themes : THEMES_DEFAUT;
    const stockage = options.stockage ?? creerStockageLocal(options.cleStockage, options.cleLegacyMode);
    const compatClasseDark = options.compatClasseDark !== false;
    const defautBase = {
        mode: estModeValide(options.defaut?.mode) ? options.defaut.mode : PREFERENCES_DEFAUT.mode,
        themeClair: trouverTheme(options.defaut?.themeClair ?? PREFERENCES_DEFAUT.themeClair, catalogue).id,
        themeSombre: trouverTheme(options.defaut?.themeSombre ?? PREFERENCES_DEFAUT.themeSombre, catalogue).id,
        styleIcones: estStyleIconesValide(options.defaut?.styleIcones)
            ? options.defaut.styleIcones
            : PREFERENCES_DEFAUT.styleIcones,
    };
    const sauvegarde = stockage.lire();
    const prefs = {
        mode: estModeValide(sauvegarde?.mode) ? sauvegarde.mode : defautBase.mode,
        themeClair: trouverTheme(sauvegarde?.themeClair ?? defautBase.themeClair, catalogue).id,
        themeSombre: trouverTheme(sauvegarde?.themeSombre ?? defautBase.themeSombre, catalogue).id,
        styleIcones: estStyleIconesValide(sauvegarde?.styleIcones)
            ? sauvegarde.styleIcones
            : defautBase.styleIcones,
    };
    const ecouteurs = new Set();
    function construireEtat() {
        const modeResolu = prefs.mode === 'system' ? detecterModeSysteme() : prefs.mode;
        return {
            mode: prefs.mode,
            themeClair: prefs.themeClair,
            themeSombre: prefs.themeSombre,
            styleIcones: prefs.styleIcones,
            modeResolu,
            estSombre: modeResolu === 'dark',
            definitionClair: trouverTheme(prefs.themeClair, catalogue),
            definitionSombre: trouverTheme(prefs.themeSombre, catalogue),
        };
    }
    function ecrireDom(etat) {
        const racine = options.racine !== undefined
            ? options.racine
            : (typeof document !== 'undefined' ? document.documentElement : null);
        if (racine) {
            racine.setAttribute('data-mode', etat.modeResolu);
            racine.setAttribute('data-light-theme', etat.themeClair);
            racine.setAttribute('data-dark-theme', etat.themeSombre);
            racine.setAttribute('data-icon-style', etat.styleIcones);
        }
        if (compatClasseDark) {
            const corps = options.corps !== undefined
                ? options.corps
                : (typeof document !== 'undefined' ? document.body : null);
            if (corps) {
                corps.classList.toggle('dark', etat.estSombre);
            }
        }
    }
    function notifier(persister) {
        if (persister)
            stockage.ecrire({ ...prefs });
        const etat = construireEtat();
        ecrireDom(etat);
        const instantane = Array.from(ecouteurs);
        for (const ecouteur of instantane) {
            if (ecouteurs.has(ecouteur)) {
                ecouteur(etat);
            }
        }
        return etat;
    }
    let mediaQuery = null;
    const surChangementSysteme = () => {
        if (prefs.mode === 'system') {
            notifier(false);
        }
    };
    if (typeof globalThis.matchMedia === 'function') {
        mediaQuery = globalThis.matchMedia('(prefers-color-scheme: dark)');
        if (typeof mediaQuery.addEventListener === 'function') {
            mediaQuery.addEventListener('change', surChangementSysteme);
        }
    }
    ecrireDom(construireEtat());
    return {
        etat: construireEtat,
        themes: () => catalogue,
        appliquer: () => notifier(false),
        definirMode(mode) {
            if (!estModeValide(mode))
                return construireEtat();
            prefs.mode = mode;
            return notifier(true);
        },
        definirThemeClair(idTheme, activerModeClair = true) {
            prefs.themeClair = trouverTheme(idTheme, catalogue).id;
            if (activerModeClair)
                prefs.mode = 'light';
            return notifier(true);
        },
        definirThemeSombre(idTheme, activerModeSombre = true) {
            prefs.themeSombre = trouverTheme(idTheme, catalogue).id;
            if (activerModeSombre)
                prefs.mode = 'dark';
            return notifier(true);
        },
        definirPaire(idTheme) {
            const trouve = trouverTheme(idTheme, catalogue).id;
            prefs.themeClair = trouve;
            prefs.themeSombre = trouve;
            return notifier(true);
        },
        definirStyleIcones(style) {
            if (!estStyleIconesValide(style))
                return construireEtat();
            prefs.styleIcones = style;
            return notifier(true);
        },
        basculerClairSombre() {
            const actuel = construireEtat().modeResolu;
            prefs.mode = actuel === 'dark' ? 'light' : 'dark';
            return notifier(true);
        },
        abonner(ecouteur) {
            ecouteurs.add(ecouteur);
            return () => {
                ecouteurs.delete(ecouteur);
            };
        },
        detruire() {
            ecouteurs.clear();
            if (mediaQuery && typeof mediaQuery.removeEventListener === 'function') {
                mediaQuery.removeEventListener('change', surChangementSysteme);
            }
        },
    };
}

const NS_SVG_TK = 'http://www.w3.org/2000/svg';
const LIBELLES_STYLE_ICONES = {
    neutre: 'Neutre',
    equilibre: 'Équilibré',
    expressif: 'Expressif',
};
const TEMOINS_ICONES = [
    {
        libelle: 'Critique',
        teinte: 'err',
        formes: [
            {
                balise: 'polygon',
                attrs: { points: '8,2.2 14.2,13.2 1.8,13.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linejoin': 'round' },
            },
            { balise: 'line', attrs: { x1: '8', y1: '6.2', x2: '8', y2: '9.5', stroke: 'currentColor', 'stroke-width': '1.55' } },
            { balise: 'circle', attrs: { cx: '8', cy: '11.4', r: '0.85', fill: 'currentColor' } },
        ],
    },
    {
        libelle: 'En cours',
        teinte: 'warn',
        formes: [
            { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
            { balise: 'path', attrs: { d: 'M8 2.8A5.2 5.2 0 0 1 13.2 8H8V2.8Z', fill: 'currentColor' } },
        ],
    },
    {
        libelle: 'Résolu',
        teinte: 'ok',
        formes: [
            { balise: 'circle', attrs: { cx: '8', cy: '8', r: '5.5', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5' } },
            { balise: 'polyline', attrs: { points: '5.4,8.2 7.2,10 10.8,6.2', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.6' } },
        ],
    },
    {
        libelle: 'Amélioration',
        teinte: 'accent',
        formes: [
            { balise: 'polygon', attrs: { points: '8,1.8 9.6,6.4 14.2,8 9.6,9.6 8,14.2 6.4,9.6 1.8,8 6.4,6.4', fill: 'currentColor' } },
        ],
    },
];
function creerApercuStyleIcones(doc) {
    const ligne = el(doc, 'div', 'tk-ico-prev');
    ligne.setAttribute('aria-hidden', 'true');
    ligne.appendChild(el(doc, 'span', 'tk-ico-prev-lbl', 'Aperçu :'));
    for (const t of TEMOINS_ICONES) {
        const pill = el(doc, 'span', 'tk-demo-pill');
        pill.setAttribute('data-pill-tone', t.teinte);
        const svg = doc.createElementNS(NS_SVG_TK, 'svg');
        svg.setAttribute('viewBox', '0 0 16 16');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('class', 'tk-demo-ico');
        svg.setAttribute('data-icon-tone', t.teinte);
        for (const f of t.formes) {
            const n = doc.createElementNS(NS_SVG_TK, f.balise);
            for (const [k, v] of Object.entries(f.attrs))
                n.setAttribute(k, v);
            svg.appendChild(n);
        }
        pill.appendChild(svg);
        pill.appendChild(doc.createTextNode(t.libelle));
        ligne.appendChild(pill);
    }
    return ligne;
}
function el(doc, balise, classe, texte) {
    const noeud = doc.createElement(balise);
    if (classe)
        noeud.className = classe;
    if (texte !== undefined)
        noeud.textContent = texte;
    return noeud;
}
function creerPastille(doc, theme, variante, estSelectionne, surClic) {
    const libelleMode = variante === 'light' ? 'Clair' : 'Sombre';
    const btn = el(doc, 'button', `tk-swatch-btn${estSelectionne ? ' is-picked' : ''}`);
    btn.type = 'button';
    btn.setAttribute('data-theme-id', theme.id);
    btn.setAttribute('data-pick-half', variante);
    btn.setAttribute('aria-pressed', estSelectionne ? 'true' : 'false');
    btn.setAttribute('aria-label', `${theme.nom} (${libelleMode})`);
    btn.title = `Utiliser ${theme.nom} pour le mode ${libelleMode}`;
    const disque = el(doc, 'span', `tk-swatch-disc tk-sw-${theme.id}-${variante}`);
    disque.appendChild(el(doc, 'span', 'tk-sw-top'));
    const bas = el(doc, 'span', 'tk-sw-bot');
    bas.appendChild(el(doc, 'span', 'tk-sw-acc'));
    disque.appendChild(bas);
    btn.appendChild(disque);
    if (estSelectionne) {
        const pastilleMode = el(doc, 'span', 'tk-mode-dot', variante === 'light' ? '☀' : '☾');
        pastilleMode.setAttribute('aria-hidden', 'true');
        btn.appendChild(pastilleMode);
    }
    btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        surClic();
    });
    return btn;
}
function selecteurFocusActif(conteneur) {
    const actif = conteneur.ownerDocument.activeElement;
    if (!(actif instanceof HTMLElement) || !conteneur.contains(actif))
        return null;
    const mode = actif.getAttribute('data-set-mode');
    if (mode)
        return `[data-set-mode="${mode}"]`;
    const styleIco = actif.getAttribute('data-set-icon-style');
    if (styleIco)
        return `[data-set-icon-style="${styleIco}"]`;
    const cat = actif.getAttribute('data-cat');
    if (cat)
        return `[data-cat="${cat}"]`;
    const themeId = actif.getAttribute('data-theme-id');
    const half = actif.getAttribute('data-pick-half');
    if (themeId && half)
        return `[data-theme-id="${themeId}"][data-pick-half="${half}"]`;
    return null;
}
/** Monte le sélecteur compact (pastilles 30 px clair/sombre mixables) dans un conteneur DOM, sans aucun style inline. */
function monterSelecteurThemes(options) {
    const { conteneur, controleur } = options;
    const afficherCategories = options.afficherCategories !== false;
    const afficherStyleIcones = options.afficherStyleIcones !== false;
    const afficherResume = options.afficherResume !== false;
    let categorieActive = options.categorieInitiale ?? 'tous';
    let detruit = false;
    function rendre() {
        if (detruit)
            return;
        const doc = conteneur.ownerDocument;
        const etat = controleur.etat();
        const tousThemes = controleur.themes();
        const nbSignature = tousThemes.filter((t) => t.categorie === 'signature').length;
        const nbClassique = tousThemes.filter((t) => t.categorie === 'classique').length;
        const filtres = categorieActive === 'tous'
            ? tousThemes
            : tousThemes.filter((t) => t.categorie === categorieActive);
        const racine = el(doc, 'div', 'tk-picker');
        // 1. Barre de mode (Clair / Sombre / Systeme)
        const barre = el(doc, 'div', 'tk-bar');
        const lbl = el(doc, 'div', 'tk-bar-lbl');
        lbl.appendChild(el(doc, 'strong', undefined, "Mode d'affichage"));
        lbl.appendChild(el(doc, 'span', undefined, 'Choisissez un thème Clair (gauche) et un thème Sombre (droite) séparément.'));
        barre.appendChild(lbl);
        const seg = el(doc, 'div', 'tk-seg');
        seg.setAttribute('role', 'group');
        seg.setAttribute('aria-label', "Mode d'affichage");
        const modes = [
            ['light', '☀ Clair'],
            ['dark', '☾ Sombre'],
            ['system', 'Système'],
        ];
        for (const [mode, libelle] of modes) {
            const b = el(doc, 'button', `tk-seg-btn${etat.mode === mode ? ' is-active' : ''}`, libelle);
            b.type = 'button';
            b.setAttribute('data-set-mode', mode);
            b.setAttribute('aria-pressed', etat.mode === mode ? 'true' : 'false');
            b.addEventListener('click', () => {
                controleur.definirMode(mode);
            });
            seg.appendChild(b);
        }
        barre.appendChild(seg);
        racine.appendChild(barre);
        // 1b. Barre de style des icones (Neutre / Equilibre / Expressif) + apercu en direct
        if (afficherStyleIcones) {
            const blocIco = el(doc, 'div', 'tk-ico-block');
            const barreIco = el(doc, 'div', 'tk-bar');
            const lblIco = el(doc, 'div', 'tk-bar-lbl');
            lblIco.appendChild(el(doc, 'strong', undefined, 'Style des icônes'));
            lblIco.appendChild(el(doc, 'span', undefined, "Dosage des couleurs sur les icônes et pastilles, harmonisé avec le thème actif."));
            barreIco.appendChild(lblIco);
            const segIco = el(doc, 'div', 'tk-seg');
            segIco.setAttribute('role', 'group');
            segIco.setAttribute('aria-label', 'Style des icônes');
            const styles = [
                ['neutre', 'Neutre', 'Monochrome discret, aucune tache de couleur sur les icônes et pastilles'],
                ['equilibre', 'Équilibré', 'Sobre par défaut, couleur douce réservée aux signaux d\'attention'],
                ['expressif', 'Expressif', 'Chaque catégorie, priorité et statut porte la couleur du thème'],
            ];
            for (const [style, libelle, info] of styles) {
                const b = el(doc, 'button', `tk-seg-btn${etat.styleIcones === style ? ' is-active' : ''}`, libelle);
                b.type = 'button';
                b.title = info;
                b.setAttribute('data-set-icon-style', style);
                b.setAttribute('aria-pressed', etat.styleIcones === style ? 'true' : 'false');
                b.addEventListener('click', () => {
                    controleur.definirStyleIcones(style);
                });
                segIco.appendChild(b);
            }
            barreIco.appendChild(segIco);
            blocIco.appendChild(barreIco);
            blocIco.appendChild(creerApercuStyleIcones(doc));
            racine.appendChild(blocIco);
        }
        // 2. Filtre de categories (Tous / Signature / Classiques)
        if (afficherCategories && nbSignature > 0 && nbClassique > 0) {
            const cats = el(doc, 'div', 'tk-cats');
            cats.setAttribute('role', 'tablist');
            cats.setAttribute('aria-label', 'Familles de thèmes');
            const onglets = [
                ['tous', `Tous (${tousThemes.length})`],
                ['signature', `Signature (${nbSignature})`],
                ['classique', `Classiques (${nbClassique})`],
            ];
            for (const [cat, libelle] of onglets) {
                const b = el(doc, 'button', `tk-cat-btn${categorieActive === cat ? ' is-active' : ''}`, libelle);
                b.type = 'button';
                b.setAttribute('role', 'tab');
                b.setAttribute('aria-selected', categorieActive === cat ? 'true' : 'false');
                b.setAttribute('data-cat', cat);
                b.addEventListener('click', () => {
                    categorieActive = cat;
                    rendre();
                });
                cats.appendChild(b);
            }
            racine.appendChild(cats);
        }
        // 3. Grille de cartes avec double pastille compacte (30 px dans anneau 38 px)
        const grille = el(doc, 'div', 'tk-grid');
        for (const theme of filtres) {
            const estClair = etat.themeClair === theme.id;
            const estSombre = etat.themeSombre === theme.id;
            const carte = el(doc, 'div', `tk-card${estClair || estSombre ? ' has-active' : ''}`);
            carte.setAttribute('data-theme-card', theme.id);
            carte.title = `Cliquer la carte pour appliquer ${theme.nom} en clair et en sombre`;
            carte.addEventListener('click', () => {
                controleur.definirPaire(theme.id);
            });
            const paire = el(doc, 'div', 'tk-swatches');
            paire.appendChild(creerPastille(doc, theme, 'light', estClair, () => controleur.definirThemeClair(theme.id, true)));
            paire.appendChild(creerPastille(doc, theme, 'dark', estSombre, () => controleur.definirThemeSombre(theme.id, true)));
            carte.appendChild(paire);
            carte.appendChild(el(doc, 'div', 'tk-name', theme.nom));
            carte.appendChild(el(doc, 'div', 'tk-sub', theme.description));
            grille.appendChild(carte);
        }
        racine.appendChild(grille);
        // 4. Resume du couple actif
        if (afficherResume) {
            const resume = el(doc, 'div', 'tk-summary');
            const texte = el(doc, 'span');
            texte.appendChild(doc.createTextNode('Couple actif : '));
            texte.appendChild(el(doc, 'strong', undefined, `☀ ${etat.definitionClair.nom}`));
            texte.appendChild(doc.createTextNode(' (clair) · '));
            texte.appendChild(el(doc, 'strong', undefined, `☾ ${etat.definitionSombre.nom}`));
            texte.appendChild(doc.createTextNode(' (sombre)'));
            resume.appendChild(texte);
            resume.appendChild(el(doc, 'span', 'tk-summary-badge', `Rendu : ${etat.estSombre ? 'Sombre' : 'Clair'} · Icônes : ${LIBELLES_STYLE_ICONES[etat.styleIcones]}`));
            racine.appendChild(resume);
        }
        const selFocus = selecteurFocusActif(conteneur);
        conteneur.replaceChildren(racine);
        if (selFocus) {
            conteneur.querySelector(selFocus)?.focus();
        }
    }
    const desabonner = controleur.abonner((etat) => {
        rendre();
        options.surChangement?.(etat);
    });
    rendre();
    return {
        rafraichir: rendre,
        detruire() {
            detruit = true;
            desabonner();
            conteneur.replaceChildren();
        },
    };
}

/** Crée une section « Apparence » prête à brancher dans @guthubrx/settings-kit (sans dépendance directe). */
function creerSectionApparence(controleur, options = {}) {
    const themes = controleur.themes();
    const motsCles = [
        'apparence',
        'theme',
        'themes',
        'clair',
        'sombre',
        'systeme',
        'couleurs',
        'palette',
        'icones',
        'neutre',
        'equilibre',
        'expressif',
        'monochrome',
        'sobre',
        ...themes.flatMap((t) => [t.id, t.nom, t.description]),
    ];
    return {
        id: options.id ?? 'apparence',
        titre: options.titre ?? 'Apparence',
        description: options.description
            ?? `${themes.length} thèmes clair et sombre mixables · module partagé @guthubrx/theme-kit`,
        groupe: options.groupe ?? 'Préférences',
        icone: 'palette',
        ordre: options.ordre ?? 10,
        motsCles,
        badge() {
            const etat = controleur.etat();
            return etat.estSombre ? etat.definitionSombre.nom : etat.definitionClair.nom;
        },
        monter(conteneur, contexte) {
            return monterSelecteurThemes({
                conteneur,
                controleur,
                afficherCategories: options.afficherCategories,
                afficherStyleIcones: options.afficherStyleIcones,
                afficherResume: options.afficherResume,
                categorieInitiale: options.categorieInitiale,
                surChangement(etat) {
                    contexte?.rafraichirNavigation?.();
                    options.surChangement?.(etat);
                },
            });
        },
    };
}

  globalObj.ThemeKit = { construireJetons, THEMES_SIGNATURE, THEMES_CLASSIQUES_A, THEMES_CLASSIQUES_B, THEMES_CLASSIQUES, THEMES_DEFAUT, PREFERENCES_DEFAUT, trouverTheme, genererCssThemes, creerStockageLocal, creerControleurThemes, monterSelecteurThemes, creerSectionApparence };
})(typeof globalThis !== "undefined" ? globalThis : window);
