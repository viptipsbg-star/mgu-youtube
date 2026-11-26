'use strict';
const { Recorder } = require('./kit_record.js');
const { videoOp } = require('../lib/mgu_render_client.js');
const qrcodegen = require('./qrcodegen.js');

const BG = '#0F0F0F';
const CARD = '#1E1E1E';
const CARD_FOCUS = '#2E2E2E';
const ACCENT = '#E01818';
const BTN = '#272727';
const GREEN = '#1F8B4C';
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

function drawQr(r, text, x, y, maxSize) {
    const qr = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.MEDIUM);
    const quiet = 3;
    const mods = qr.size + quiet * 2;
    const cell = Math.max(2, Math.floor(maxSize / mods));
    const box = mods * cell;
    r.roundRect(x, y, box, box, 10, '#FFFFFF');
    for (let my = 0; my < qr.size; my++) {
        for (let mx = 0; mx < qr.size; mx++) {
            if (qr.getModule(mx, my)) {
                r.fillRect(x + (mx + quiet) * cell, y + (my + quiet) * cell, cell, cell, '#000000');
            }
        }
    }
    return box;
}

function buildBrowseFrame(w, h, state) {
    const r = new Recorder(w, h);
    r.clear(BG);

    const hits = [];
    const pad = 24;
    const topH = 64;

    r.fillRect(0, 0, w, topH, '#161616');
    r.roundRect(pad, 14, 34, 24, 6, ACCENT);
    r.text('YouTube', pad + 42, 16, 22, TEXT, { bold: true });

    const btns = [
        { id: 'search', label: 'Search', x: 184, w: 112 },
        { id: 'trending', label: 'Trending', x: 306, w: 122 },
        { id: 'subs', label: 'Subs', x: 438, w: 96 },
        { id: 'history', label: 'History', x: 544, w: 108 },
        { id: 'account', label: state.signedIn ? 'Account *' : 'Sign in', x: 662, w: 128 }
    ];
    for (let i = 0; i < btns.length; i++) {
        const b = btns[i];
        const focused = state.focus === i;
        const active = (b.id === state.tab);
        const bg = active ? ACCENT : (b.id === 'account' && state.signedIn ? GREEN : (focused ? CARD_FOCUS : BTN));
        r.roundRect(b.x, 12, b.w, 40, 10, bg);
        if (focused) r.strokeRoundRect(b.x, 12, b.w, 40, 10, 2, TEXT);
        r.text(b.label, b.x + 14, 22, 17, TEXT, { bold: active || b.id === 'account' });
        hits.push({ action: b.id, x: b.x, y: 12, w: b.w, h: 40 });
    }

    if (state.status && w > 820) {
        const st = truncate(r, state.status, 15, w - 815);
        r.text(st, 804, 24, 15, MUTED);
    }

    const listY = topH + 14;
    const rowH = 72;
    const gap = 8;
    const visibleRows = Math.max(1, Math.floor((h - listY - 12) / (rowH + gap)));
    const items = state.items || [];

    if (!items.length) {
        r.text(state.status || 'Tap Search, Trending, or Sign in to browse YouTube', pad, listY + 40, 20, MUTED);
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

function buildAuthFrame(w, h, state) {
    const r = new Recorder(w, h);
    r.clear(BG);
    const hits = [];

    r.fillRect(0, 0, w, 64, '#161616');
    const backFocused = state.focus === 0;
    r.roundRect(24, 12, 110, 40, 10, backFocused ? ACCENT : BTN);
    if (backFocused) r.strokeRoundRect(24, 12, 110, 40, 10, 2, TEXT);
    r.text('< Back', 40, 22, 18, TEXT, { bold: true });
    hits.push({ action: 'auth_back', x: 24, y: 12, w: 110, h: 40 });

    r.text('YouTube Account', 154, 20, 22, TEXT, { bold: true });

    if (state.signedIn) {
        r.roundRect(40, 100, w - 80, 170, 14, CARD);
        r.text('Signed in to YouTube', 72, 128, 24, TEXT, { bold: true });
        r.text('Your account is saved permanently on this head unit.', 72, 164, 18, MUTED);

        const outFocused = state.focus === 1;
        r.roundRect(72, 206, 170, 44, 10, ACCENT);
        if (outFocused) r.strokeRoundRect(72, 206, 170, 44, 10, 2, TEXT);
        r.text('Sign out', 112, 218, 18, TEXT, { bold: true });
        hits.push({ action: 'auth_logout', x: 72, y: 206, w: 170, h: 44 });
        return { recorder: r, hits, visibleRows: 0 };
    }

    if (state.authCode && state.authUrl) {
        const qrSize = Math.min(260, h - 120);
        const qrBox = drawQr(r, state.authUrl, 48, 92, qrSize);
        const tx = 48 + qrBox + 36;
        r.text('1. Scan QR with your phone or open:', tx, 104, 19, MUTED);
        r.text(state.authUrl, tx, 134, 22, TEXT, { bold: true });
        r.text('2. Enter code:', tx, 182, 19, MUTED);
        r.roundRect(tx, 214, 260, 60, 12, CARD);
        r.text(state.authCode, tx + 24, 228, 32, ACCENT, { bold: true });
        r.text(state.authStatus || 'Waiting for confirmation...', tx, 294, 17, MUTED);
    } else {
        r.text(state.authStatus || 'Requesting login code...', 48, 120, 22, TEXT);
    }

    return { recorder: r, hits, visibleRows: 0 };
}

function buildPlayerFrame(w, h, state) {
    const r = new Recorder(w, h);
    r.clear('#000000');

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

    r.fillRect(0, 0, w, 62, HUD_BG);
    const backFocused = state.focus === 0;
    r.roundRect(18, 12, 100, 38, 10, backFocused ? ACCENT : BTN);
    if (backFocused) r.strokeRoundRect(18, 12, 100, 38, 10, 2, TEXT);
    r.text('< Back', 32, 21, 18, TEXT, { bold: true });
    hits.push({ action: 'back', x: 18, y: 12, w: 100, h: 38 });

    const title = truncate(r, (state.current && state.current.title) || 'YouTube', 20, w - 160, { bold: true });
    r.text(title, 136, 20, 20, TEXT, { bold: true });

    const botH = 88;
    const botY = h - botH;
    r.fillRect(0, botY, w, botH, HUD_BG);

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

module.exports = { buildBrowseFrame, buildAuthFrame, buildPlayerFrame };
