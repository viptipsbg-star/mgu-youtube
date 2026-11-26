'use strict';
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const readline = require('readline');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const { RenderClient } = require('./mgu_render_client.js');
const kit = require('./kit_record.js');
const { spell } = require('./speller.js');
const { buildBrowseFrame, buildAuthFrame, buildPlayerFrame } = require('./yt_view.js');

const logger = logging.getSDKLogger();
const SHM_VIDEO = '/dev/shm/mgu-video-yt';
const HUD_HIDE_MS = 4500;
const KEEPALIVE_MS = 900;
const BROWSE_BTNS = 5; // search, trending, subs, history, account

class MguYoutubeApp extends OnlineApp {
    constructor() {
        super();
        this._states = {};
        this._visible = false;
        this._sawForeground = false;
        this._mode = null;
        this._screen = { w: 1280, h: 480 };
        this._hits = [];
        this._visibleRows = 6;
        this._hudTimer = null;
        this._keepalive = null;
        this._py = null;
        this._history = [];

        this._ui = {
            screen: 'browse', // 'browse' | 'auth' | 'player'
            tab: 'trending',
            items: [],
            scroll: 0,
            focus: 1,
            status: 'Starting...',
            signedIn: false,
            authCode: null,
            authUrl: null,
            authStatus: '',
            current: null,
            videoReady: false,
            paused: false,
            pos: 0,
            duration: 0,
            quality: 480,
            hudVisible: true
        };

        this.on('initialized', () => {
            this._appInitialized().catch((err) => {
                logger.error(`mgu_youtube init failed: ${err && (err.stack || err.message || err)}`);
            });
        });
        this.on('shutdown', (reason) => this._handleShutdown(reason));
        this.on('error', (err) => logger.warn(`OnlineApp error: ${err && err.message}`));
        this.on('entryPointExecute', (uuid) => this._onEntryPointExecute(uuid));
        this.on('changeVisibility', (data) => {
            if (data && data.visible === false) this._setVisible(false);
        });
    }

    _startedForeground() {
        const FOREGROUND_REASONS = ['ENTRY_POINT', 'LUM', 'BOOKMARK',
            'START_WIDGET', 'TRIGGER_HMI', 'SPEECH_COMMAND'];
        const data = this.getVisibilityData && this.getVisibilityData();
        const reason = (data && data.reason) || this.startReason;
        return FOREGROUND_REASONS.includes(reason);
    }

    _appInitialized() {
        this._startBackend();
        this._startRenderer();

        const rhmi = this.rhmiApplication;
        if (!rhmi) {
            logger.info('mgu_youtube: no RhmiApplication; initializing without screen');
            return this.initialized();
        }

        this._states.main = rhmi.getByName('ST_OnlineApps_YT_Main');
        this._states.player = rhmi.getByName('ST_OnlineApps_YT_Player');

        if (this._states.main) {
            this._states.main.on('focus', (ev) => {
                const f = !!(ev && (ev.focus === true || ev.focus === 1 || ev.focus === '1'));
                if (f) {
                    this._ui.screen = 'browse';
                    this._stopVideo();
                    this._sawForeground = true;
                    this._setVisible(true);
                    this._render();
                }
            });
            this._states.main.on('visible', (ev) => {
                const v = !!(ev && (ev.visible === true || ev.visible === 1 || ev.visible === '1'));
                if (v) {
                    this._sawForeground = true;
                    this._setVisible(true);
                    this._render();
                }
            });
        }
        if (this._states.player) {
            this._states.player.on('focus', (ev) => {
                const f = !!(ev && (ev.focus === true || ev.focus === 1 || ev.focus === '1'));
                if (f) {
                    this._ui.screen = 'player';
                    this._sawForeground = true;
                    this._setVisible(true);
                    this._pokeHud();
                    this._render();
                }
            });
            this._states.player.on('visible', (ev) => {
                const v = !!(ev && (ev.visible === true || ev.visible === 1 || ev.visible === '1'));
                if (v) {
                    this._sawForeground = true;
                    this._setVisible(true);
                    this._render();
                }
            });
        }

        rhmi.on('applicationStackChanged', (stack) => {
            const keys = stack && typeof stack === 'object' ? Object.keys(stack) : [];
            if (!keys.length) return;
            if (Object.prototype.hasOwnProperty.call(stack, 'ROOT_APP')) {
                this._sawForeground = true;
                this._setVisible(true);
            } else if (this._sawForeground) {
                this._setVisible(false);
            }
        });

        const foregroundStart = this._startedForeground();
        return this._registerEntryPoint()
            .then(() => {
                if (foregroundStart) {
                    Promise.resolve(this.registerActive()).catch(() => {});
                }
                return this.initialized();
            })
            .then(() => {
                logger.info('mgu_youtube initialized');
                if (foregroundStart) {
                    this._setVisible(true);
                }
                const lastUuid = this.getLastExecutedEntryPointUuid && this.getLastExecutedEntryPointUuid();
                return lastUuid ? this._onEntryPointExecute(lastUuid) : undefined;
            });
    }

    _registerEntryPoint() {
        const descs = (this.appDescription && this.appDescription.application.entryPoints) || [];
        const ours = this.getEntryPoints().find((ep) => descs.some((d) => d.uuid === ep.getDescription().uuid));
        if (!ours || !this._states.main) return Promise.resolve();
        const desc = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(desc.uuid, this._states.main))
            .then(() => ours.setAvailability('ENABLED'));
    }

    _onEntryPointExecute(uuid) {
        if (!this.rhmiApplication || !uuid) return Promise.resolve();
        this._setVisible(true);
        return Promise.resolve(this.rhmiApplication.openEntryState(uuid))
            .catch((err) => logger.warn(`openEntryState failed: ${err && err.message}`));
    }

    _handleShutdown() {
        if (this._keepalive) clearInterval(this._keepalive);
        if (this._hudTimer) clearTimeout(this._hudTimer);
        if (this._py) {
            try { this._sendPy({ cmd: 'quit' }); } catch (e) {}
            try { this._py.kill(); } catch (e) {}
        }
        if (this._gpu) {
            try { this._gpu.close(); } catch (e) {}
        }
        return Promise.resolve()
            .then(() => this.destroyBundles ? this.destroyBundles().catch(() => {}) : undefined)
            .then(() => process.exit(0));
    }

    _startBackend() {
        const script = path.join(__dirname, '..', 'backend', 'yt_backend.py');
        const pyBin = ['/var/opt/mgu-python/current/bin/python3', '/opt/mgu-python/bin/python3', '/usr/bin/python3', '/usr/local/bin/python3']
            .find((p) => fs.existsSync(p)) || 'python3';
        this._py = spawn(pyBin, [script], { stdio: ['pipe', 'pipe', 'pipe'] });

        const rl = readline.createInterface({ input: this._py.stdout });
        rl.on('line', (line) => {
            let msg;
            try { msg = JSON.parse(line); } catch (e) { return; }
            this._onBackendEvent(msg);
        });

        this._py.on('error', (err) => {
            logger.warn(`yt_backend spawn error: ${err && err.message}`);
            this._ui.status = `Python error: ${err && err.message}`;
            this._render();
        });
        this._py.stderr.on('data', (d) => logger.warn(`yt_backend: ${d.toString().trim()}`));
        this._py.on('exit', (code) => {
            logger.warn(`yt_backend exited (${code})`);
            this._ui.status = `Backend exited (${code})`;
            this._render();
        });
    }

    _sendPy(obj) {
        if (this._py && this._py.stdin.writable) {
            this._py.stdin.write(JSON.stringify(obj) + '\n');
        }
    }

    _onBackendEvent(msg) {
        if (msg.ev === 'ready') {
            this._ui.signedIn = !!msg.signedIn;
            this._ui.status = 'Loading trending...';
            this._sendPy({ cmd: 'trending' });
        } else if (msg.ev === 'auth_code') {
            this._ui.authUrl = msg.url;
            this._ui.authCode = msg.code;
            this._ui.authStatus = 'Waiting for phone confirmation...';
        } else if (msg.ev === 'auth_error') {
            this._ui.authStatus = msg.text || 'Login failed';
        } else if (msg.ev === 'auth_state') {
            this._ui.signedIn = !!msg.signedIn;
            this._ui.authCode = null;
            this._ui.authUrl = null;
            this._ui.authStatus = '';
            if (this._ui.signedIn && this._ui.screen === 'auth') {
                this._ui.screen = 'browse';
                this._ui.tab = 'subs';
                this._ui.status = 'Signed in! Loading Subscriptions...';
                this._sendPy({ cmd: 'subscriptions' });
            }
        } else if (msg.ev === 'status') {
            this._ui.status = msg.text || '';
        } else if (msg.ev === 'error') {
            this._ui.status = msg.text || 'Error';
        } else if (msg.ev === 'results') {
            this._ui.items = msg.items || [];
            this._ui.scroll = 0;
            this._ui.focus = BROWSE_BTNS;
            this._ui.status = `${msg.query || 'Results'}: ${this._ui.items.length}`;
        } else if (msg.ev === 'playing') {
            this._ui.videoReady = true;
            this._ui.paused = false;
            this._ui.duration = msg.duration || 0;
            this._ui.pos = msg.pos || 0;
            this._ui.status = '';
            if (this._gpu) this._gpu.video(1, SHM_VIDEO);
            this._pokeHud();
        } else if (msg.ev === 'progress') {
            this._ui.pos = msg.pos || 0;
            this._ui.duration = msg.duration || this._ui.duration;
        } else if (msg.ev === 'paused') {
            this._ui.paused = !!msg.paused;
        } else if (msg.ev === 'ended') {
            this._ui.paused = true;
            this._ui.hudVisible = true;
        }
        this._render();
    }

    _startRenderer() {
        const gpu = new RenderClient('mgu_youtube', logger, { kit });
        this._gpu = gpu;

        gpu.on('ready', (screen, info) => {
            const canEmbed = info && info.modes && info.modes.indexOf('embed') >= 0;
            this._mode = canEmbed ? 'embed' : 'layer';
            gpu.mode(this._mode);
            const box = (this._mode === 'embed' && info && info.embedBox)
                || (info && info.appArea)
                || { x: 0, y: 0, w: (screen && screen.w) || 1280, h: (screen && screen.h) || 480 };
            this._screen = { w: box.w, h: box.h };
            gpu.place({ x: box.x, y: box.y, w: box.w, h: box.h, scale: 1, ox: 0, oy: 0 });
            gpu.claim([{ x: 0, y: 0, w: box.w, h: box.h }]);
            gpu.fps(30);
            gpu.grab(!!this._visible);
            gpu.show(!!this._visible);
            if (this._visible) this._render();
        });

        gpu.on('touch', (phase, x, y) => {
            if (phase === 'up') this._onTap(x, y);
        });

        gpu.on('ccu', (ev) => {
            this._onCcu(ev);
        });

        gpu.on('tick', () => {
            if (this._visible && this._ui.screen === 'player' && this._ui.hudVisible) {
                this._render();
            }
        });

        this._keepalive = setInterval(() => {
            if (this._visible && this._gpu && this._gpu.connected) {
                this._render();
            }
        }, KEEPALIVE_MS);

        gpu.connect();
    }

    _setVisible(v) {
        if (this._visible === v) return;
        this._visible = v;
        if (this._gpu) {
            this._gpu.show(v);
            this._gpu.grab(v);
        }
        if (v) this._render();
        const reports = v
            ? [this.registerActive(), this.registerHmiVisible()]
            : [this.unregisterHmiVisible(), this.registerInactive()];
        reports.forEach((r) => Promise.resolve(r).catch(() => {}));
    }

    _pokeHud() {
        this._ui.hudVisible = true;
        if (this._hudTimer) clearTimeout(this._hudTimer);
        this._hudTimer = setTimeout(() => {
            if (this._ui.screen === 'player' && !this._ui.paused) {
                this._ui.hudVisible = false;
                this._render();
            }
        }, HUD_HIDE_MS);
    }

    _render() {
        if (!this._gpu || !this._gpu.connected || !this._visible) return;
        try {
            const { w, h } = this._screen;
            let out;
            if (this._ui.screen === 'player') out = buildPlayerFrame(w, h, this._ui);
            else if (this._ui.screen === 'auth') out = buildAuthFrame(w, h, this._ui);
            else out = buildBrowseFrame(w, h, this._ui);
            this._hits = out.hits;
            if (out.visibleRows) this._visibleRows = out.visibleRows;
            this._gpu.frame(out.recorder);
        } catch (err) {
            logger.warn(`yt_render error: ${err && (err.stack || err.message || err)}`);
        }
    }

    _onTap(x, y) {
        if (this._ui.screen === 'player') this._pokeHud();
        for (let i = this._hits.length - 1; i >= 0; i--) {
            const h = this._hits[i];
            if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
                this._activate(h.action, h.index);
                return;
            }
        }
    }

    _onCcu(ev) {
        if (!ev) return;
        if (this._ui.screen === 'player') this._pokeHud();

        if (ev.knob && ev.knob !== 0) {
            const step = ev.knob > 0x8000 ? ev.knob - 0x10000 : ev.knob;
            const maxFocus = this._ui.screen === 'player'
                ? 4
                : (this._ui.screen === 'auth' ? (this._ui.signedIn ? 1 : 0) : (BROWSE_BTNS - 1 + this._ui.items.length));
            this._ui.focus = Math.max(0, Math.min(maxFocus, this._ui.focus + (step > 0 ? 1 : -1)));
            if (this._ui.screen === 'browse' && this._ui.focus >= BROWSE_BTNS) {
                const row = this._ui.focus - BROWSE_BTNS;
                if (row < this._ui.scroll) this._ui.scroll = row;
                else if (row >= this._ui.scroll + this._visibleRows) {
                    this._ui.scroll = row - this._visibleRows + 1;
                }
            }
            this._render();
        }

        if (ev.press === 1 || ev.press === 2) {
            if (this._ui.screen === 'browse') {
                const topActs = ['search', 'trending', 'subs', 'history', 'account'];
                if (this._ui.focus < BROWSE_BTNS) this._activate(topActs[this._ui.focus]);
                else this._activate('play', this._ui.focus - BROWSE_BTNS);
            } else if (this._ui.screen === 'auth') {
                this._activate(this._ui.focus === 1 && this._ui.signedIn ? 'auth_logout' : 'auth_back');
            } else {
                const acts = ['back', 'seek_back', 'toggle_pause', 'seek_fwd', 'quality'];
                this._activate(acts[this._ui.focus] || 'toggle_pause');
            }
        }

        if (ev.tilt === 10 || ev.tilt === 11) {
            if (this._ui.screen === 'player') this._activate('back');
            else if (this._ui.screen === 'auth') this._activate('auth_back');
        }
    }

    _activate(action, index) {
        if (action === 'hud') {
            this._pokeHud();
            this._render();
        } else if (action === 'search') {
            this._setVisible(false);
            spell(this, 'Search YouTube').then((q) => {
                this._setVisible(true);
                if (q && q.trim()) {
                    this._ui.tab = 'search';
                    this._ui.status = `Searching "${q.trim()}"...`;
                    this._render();
                    this._sendPy({ cmd: 'search', query: q.trim() });
                }
            }).catch((err) => {
                logger.warn(`speller failed: ${err && err.message}`);
                this._setVisible(true);
            });
        } else if (action === 'trending') {
            this._ui.tab = 'trending';
            this._ui.status = 'Loading trending...';
            this._render();
            this._sendPy({ cmd: 'trending' });
        } else if (action === 'subs') {
            if (!this._ui.signedIn) {
                this._activate('account');
                return;
            }
            this._ui.tab = 'subs';
            this._ui.status = 'Loading Subscriptions...';
            this._render();
            this._sendPy({ cmd: 'subscriptions' });
        } else if (action === 'history') {
            this._ui.tab = 'history';
            this._ui.items = this._history.slice();
            this._ui.scroll = 0;
            this._ui.focus = BROWSE_BTNS;
            this._ui.status = `History: ${this._ui.items.length}`;
            this._render();
        } else if (action === 'account') {
            this._ui.screen = 'auth';
            this._ui.focus = 0;
            if (!this._ui.signedIn) {
                this._ui.authCode = null;
                this._ui.authUrl = null;
                this._ui.authStatus = 'Requesting login code...';
                this._sendPy({ cmd: 'auth_start' });
            }
            this._render();
        } else if (action === 'auth_back') {
            this._sendPy({ cmd: 'auth_cancel' });
            this._ui.screen = 'browse';
            this._ui.focus = 4;
            this._render();
        } else if (action === 'auth_logout') {
            this._sendPy({ cmd: 'auth_logout' });
            this._ui.screen = 'browse';
            this._ui.focus = 1;
            this._render();
        } else if (action === 'play' && this._ui.items[index]) {
            const item = this._ui.items[index];
            this._history = [item].concat(this._history.filter((x) => x.id !== item.id)).slice(0, 25);
            this._ui.current = item;
            this._ui.screen = 'player';
            this._ui.videoReady = false;
            this._ui.focus = 2;
            this._ui.status = `Loading ${item.title}...`;
            this._pokeHud();
            this._render();
            this._sendPy({ cmd: 'play', id: item.id, height: this._ui.quality });
        } else if (action === 'back') {
            this._stopVideo();
            this._ui.screen = 'browse';
            this._ui.focus = BROWSE_BTNS;
            this._render();
        } else if (action === 'toggle_pause') {
            this._sendPy({ cmd: this._ui.paused ? 'resume' : 'pause' });
        } else if (action === 'seek_back') {
            this._sendPy({ cmd: 'seek', delta: -10 });
        } else if (action === 'seek_fwd') {
            this._sendPy({ cmd: 'seek', delta: 10 });
        } else if (action === 'quality') {
            const qList = [360, 480, 720];
            this._ui.quality = qList[(qList.indexOf(this._ui.quality) + 1) % qList.length];
            if (this._ui.current) {
                this._sendPy({ cmd: 'play', id: this._ui.current.id, height: this._ui.quality, pos: this._ui.pos });
            }
            this._render();
        }
    }

    _stopVideo() {
        this._ui.videoReady = false;
        if (this._gpu) this._gpu.video(1, null);
        this._sendPy({ cmd: 'stop' });
    }
}

const app = new MguYoutubeApp();
app.start().catch((err) => {
    logger.error(`mgu_youtube start failed: ${err && err.stack || err}`);
});
