'use strict';
const { Recorder } = require('./kit_record.js');
const { videoOp } = require('../lib/mgu_render_client.js');

const BG = '#0F0F0F';
const CARD = '#1E1E1E';
const CARD_FOCUS = '#2E2E2E';
const ACCENT = '#E01818';
const BTN = '#272727';
const TEXT = '#FFFFFF';
const MUTED = '#AAAAAA';
const HUD_BG = [15, 15, 15, 210];

function fmtTime(sec) {
    if (!sec || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = h > 0 && m < 10 ? '0' + m : '' + m;
    const rr = r < 10 ? '0' + r : '' + r;
    return h > 0 ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
}

function truncate(r, str, size, maxW, opts) {
    if (!str) return '';
    if (r.textWidth(str, size, opts) <= maxW) return str;
    let lo = 0, hi = str.length;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (r.textWidth(str.slice(0, mid) + '...', size, opts) <= maxW) lo = mid;
        else hi = mid - 1;
    }
    return str.slice(0, lo) + '...';
}

function pushVideoOp(r, id, x, y, w, h, radius) {
    const words = videoOp(id, x, y, w, h, radius || 0);
    r._grow(words.length);
    for (let i = 0; i < words.length; i++) r.u[r.n++] = words[i];
}

function buildBrowseFrame(w, h, state) {
    const r = new Recorder(w, h);
    r.clear(BG);

    const hits = [];
    const pad = 24;
    const topH = 64;

    // Top bar
    r.fillRect(0, 0, w, topH, '#161616');
    r.roundRect(pad, 12, 34, 24, 6, ACCENT);
    r.text('YouTube', pad + 44, 15, 24, TEXT, { bold: true });

    const btns = [
        { id: 'search', label: 'Search', x: 200, w: 140 },
        { id: 'trending', label: 'Trending', x: 352, w: 140 },
        { id: 'history', label: 'History', x: 504, w: 130 }
    ];
    for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        const focused = state.focus === i;
        const active = (b.id === 'trending' && state.tab === 'trending') ||
                       (b.id === 'history' && state.tab === 'history') ||
                       (b.id === 'search' && state.tab === 'search');
        r.roundRect(b.x, 12, b.w, 40, 10, active ? ACCENT : (focused ? CARD_FOCUS : BTN));
        if (focused) r.strokeRoundRect(b.x, 12, b.w, 40, 10, 2, TEXT);
        r.text(b.label, b.x + 18, 22, 18, TEXT, { bold: active });
        hits.push({ action: b.id, x: b.x, y: 12, w: b.w, h: 40 });
    }

    if (state.status) {
        const st = truncate(r, state.status, 15, Math.max(120, w - 660));
        r.text(st, 650, 24, 15, MUTED);
    }

    // List area
    const listY = topH + 14;
    const rowH = 72;
    const gap = 8;
    const visibleRows = Math.max(1, Math.floor((h - listY - 12) / (rowH + gap)));
    const items = state.items || [];

    if (!items.length) {
        r.text(state.status || 'Tap Search or Trending to browse YouTube', pad, listY + 40, 20, MUTED);
        return { recorder: r, hits, visibleRows };
    }

    const start = Math.max(0, Math.min(state.scroll || 0, Math.max(0, items.length - visibleRows)));
    for (let i = 0; i < visibleRows && start + i < items.length; i++) {
        const item = items[start + i];
        const y = listY + i * (rowH + gap);
        const focusIdx = btns.length + (start + i);
        const focused = state.focus === focusIdx;

        r.roundRect(pad, y, w - pad * 2, rowH, 10, focused ? CARD_FOCUS : CARD);
        if (focused) r.strokeRoundRect(pad, y, w - pad * 2, rowH, 10, 2, ACCENT);

        // Mini play badge
        r.roundRect(pad + 14, y + 18, 46, 36, 8, '#2A2A2A');
        r.text('>', pad + 31, y + 24, 20, ACCENT, { bold: true });

        const textX = pad + 76;
        const maxTW = w - pad * 2 - 190;
        const title = truncate(r, item.title || 'Untitled', 19, maxTW, { bold: true });
        r.text(title, textX, y + 14, 19, TEXT, { bold: true });

        const meta = [item.channel, item.views].filter(Boolean).join('  •  ');
        r.text(truncate(r, meta, 15, maxTW), textX, y + 42, 15, MUTED);

        if (item.duration) {
            r.roundRect(w - pad - 92, y + 22, 76, 28, 6, '#121212');
            r.text(item.duration, w - pad - 82, y + 27, 15, TEXT);
        }

        hits.push({ action: 'play', index: start + i, x: pad, y, w: w - pad * 2, h: rowH });
    }

    return { recorder: r, hits, visibleRows };
}

function buildPlayerFrame(w, h, state) {
    const r = new Recorder(w, h);
    r.clear('#000000');

    // Video frame fitted to screen
    if (state.videoReady) {
        pushVideoOp(r, 1, 0, 0, w, h, 0);
    } else {
        r.text(state.status || 'Buffering video...', 40, h / 2 - 12, 22, TEXT);
    }

    const hits = [];
    if (!state.hudVisible) {
        hits.push({ action: 'hud', x: 0, y: 0, w, h });
        return { recorder: r, hits, visibleRows: 0 };
    }

    // Top HUD bar
    r.fillRect(0, 0, w, 62, HUD_BG);
    const backFocused = state.focus === 0;
    r.roundRect(18, 12, 100, 38, 10, backFocused ? ACCENT : BTN);
    if (backFocused) r.strokeRoundRect(18, 12, 100, 38, 10, 2, TEXT);
    r.text('< Back', 32, 21, 18, TEXT, { bold: true });
    hits.push({ action: 'back', x: 18, y: 12, w: 100, h: 38 });

    const title = truncate(r, (state.current && state.current.title) || 'YouTube', 20, w - 160, { bold: true });
    r.text(title, 136, 20, 20, TEXT, { bold: true });

    // Bottom HUD bar
    const botH = 88;
    const botY = h - botH;
    r.fillRect(0, botY, w, botH, HUD_BG);

    // Progress bar
    const barX = 24;
    const barW = w - 48;
    const frac = state.duration > 0 ? Math.max(0, Math.min(1, state.pos / state.duration)) : 0;
    r.roundRect(barX, botY + 12, barW, 6, 3, '#444444');
    if (frac > 0) r.roundRect(barX, botY + 12, Math.max(6, barW * frac), 6, 3, ACCENT);

    r.text(`${fmtTime(state.pos)} / ${fmtTime(state.duration)}`, barX, botY + 26, 15, MUTED);

    const pBtns = [
        { id: 'seek_back', label: '-10s', w: 96 },
        { id: 'toggle_pause', label: state.paused ? 'Play' : 'Pause', w: 112 },
        { id: 'seek_fwd', label: '+10s', w: 96 },
        { id: 'quality', label: `${state.quality}p`, w: 96 }
    ];
    let bx = Math.round((w - pBtns.reduce((s, b) => s + b.w + 12, -12)) / 2);
    for (let i = 0; i < pBtns.length; i++) {
        const b = pBtns[i];
        const focused = state.focus === i + 1;
        r.roundRect(bx, botY + 34, b.w, 40, 10, focused ? ACCENT : BTN);
        if (focused) r.strokeRoundRect(bx, botY + 34, b.w, 40, 10, 2, TEXT);
        r.text(b.label, bx + 20, botY + 44, 17, TEXT, { bold: true });
        hits.push({ action: b.id, x: bx, y: botY + 34, w: b.w, h: 40 });
        bx += b.w + 12;
    }

    return { recorder: r, hits, visibleRows: 0 };
}

module.exports = { buildBrowseFrame, buildPlayerFrame };
