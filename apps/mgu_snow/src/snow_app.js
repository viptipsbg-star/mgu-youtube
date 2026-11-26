'use strict';
const fs = require('fs');
const path = require('path');
const OnlineApp = require('oap-sdk/src/core/OnlineApp.js');
const logging = require('oap-sdk/src/logging/logging');
const { RenderClient } = require('./mgu_render_client.js');
const { ClusterRender } = require('./cluster_render_client.js');
const { Recorder } = require('./kit_record.js');
const kit = require('./kit_record.js');
const { SNOW_FS } = require('./snow_shader.js');

const logger = logging.getSDKLogger();
const DATA_DIR = path.join(__dirname, '..', '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'snow_state.json');

const DENSITIES = [
    { label: 'Light', v: 0.45 },
    { label: 'Medium', v: 0.75 },
    { label: 'Blizzard', v: 1.0 }
];
const SPEEDS = [
    { label: 'Slow', v: 0.55 },
    { label: 'Normal', v: 1.0 },
    { label: 'Fast', v: 1.65 }
];

class MguSnowApp extends OnlineApp {
    constructor() {
        super();
        this._stateObj = null;
        this._visible = false;
        this._sawForeground = false;
        this._screen = { w: 1280, h: 480 };
        this._hits = [];
        this._focus = 0;
        this._keepalive = null;
        this._clusterStatus = 'Connecting to cluster-render...';

        this._cfg = this._loadCfg();
        this._cr = null;
        this._panelLayer = null;
        this._hudLayer = null;

        this.on('initialized', () => {
            this._appInitialized().catch((err) => {
                logger.error(`mgu_snow init failed: ${err && (err.stack || err.message || err)}`);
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

    _loadCfg() {
        try {
            if (fs.existsSync(STATE_FILE)) {
                return Object.assign({ enabled: true, densityIdx: 1, speedIdx: 1, hud: false },
                    JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
            }
        } catch (e) {}
        return { enabled: true, densityIdx: 1, speedIdx: 1, hud: false };
    }

    _saveCfg() {
        try {
            if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
            fs.writeFileSync(STATE_FILE, JSON.stringify(this._cfg));
        } catch (e) {}
    }

    _appInitialized() {
        this._startCluster();
        this._startUiRenderer();

        const rhmi = this.rhmiApplication;
        if (!rhmi) {
            return this.initialized();
        }
        this._stateObj = rhmi.getByName('ST_OnlineApps_Snow_Main');
        if (this._stateObj) {
            this._stateObj.on('focus', (ev) => {
                const f = !!(ev && (ev.focus === true || ev.focus === 1 || ev.focus === '1'));
                if (f) {
                    this._sawForeground = true;
                    this._setVisible(true);
                    this._render();
                }
            });
            this._stateObj.on('visible', (ev) => {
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
        if (!ours || !this._stateObj) return Promise.resolve();
        const desc = ours.getDescription();
        return ours.init()
            .then(() => this.rhmiApplication.mapEntryState(desc.uuid, this._stateObj))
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
        if (this._gpu) { try { this._gpu.close(); } catch (e) {} }
        if (this._cr) { try { this._cr.close(); } catch (e) {} }
        return Promise.resolve()
            .then(() => this.destroyBundles ? this.destroyBundles().catch(() => {}) : undefined)
            .then(() => process.exit(0));
    }

    _startCluster() {
        const cr = new ClusterRender('mgu_snow');
        this._cr = cr;

        this._panelLayer = cr.effect({
            target: 'panel',
            klass: 'overlay',
            x: 0,
            y: 0,
            w: 1920,
            h: 720,
            z: 90,
            blend: 'alpha',
            time: true,
            visible: !!this._cfg.enabled,
            fs: SNOW_FS
        });

        this._hudLayer = cr.effect({
            target: 'hud',
            klass: 'overlay',
            x: 0,
            y: 0,
            w: 800,
            h: 480,
            z: 90,
            blend: 'alpha',
            time: true,
            visible: !!(this._cfg.enabled && this._cfg.hud),
            fs: SNOW_FS
        });

        cr.on('ready', () => {
            this._clusterStatus = 'cluster-render connected';
            this._applyClusterUniforms();
            this._render();
        });

        cr.on('layer', (ref, state, reason) => {
            if (ref === this._panelLayer) {
                this._clusterStatus = reason ? `Cluster: ${state} (${reason})` : `Cluster: ${state}`;
                this._render();
            }
        });

        cr.on('error', (err) => {
            this._clusterStatus = `Error: ${err && (err.reason || err.message || err)}`;
            this._render();
        });

        cr.on('close', () => {
            this._clusterStatus = 'Waiting for cluster-render (install from idrive-apps)';
            this._render();
        });

        cr.connect();
    }

    _applyClusterUniforms() {
        if (!this._cr) return;
        const dens = DENSITIES[this._cfg.densityIdx] || DENSITIES[1];
        const spd = SPEEDS[this._cfg.speedIdx] || SPEEDS[1];

        this._cr.set(this._panelLayer, { visible: !!this._cfg.enabled });
        this._cr.uniform(this._panelLayer, 'u_density', dens.v);
        this._cr.uniform(this._panelLayer, 'u_speed', spd.v);
        this._cr.uniform(this._panelLayer, 'u_aspect', 1920 / 720);

        this._cr.set(this._hudLayer, { visible: !!(this._cfg.enabled && this._cfg.hud) });
        this._cr.uniform(this._hudLayer, 'u_density', dens.v);
        this._cr.uniform(this._hudLayer, 'u_speed', spd.v);
        this._cr.uniform(this._hudLayer, 'u_aspect', 800 / 480);
    }

    _startUiRenderer() {
        const gpu = new RenderClient('mgu_snow', logger, { kit });
        this._gpu = gpu;
        gpu.on('ready', (screen, info) => {
            const canEmbed = info && info.modes && info.modes.indexOf('embed') >= 0;
            const mode = canEmbed ? 'embed' : 'layer';
            gpu.mode(mode);
            const box = (mode === 'embed' && info && info.embedBox)
                || (info && info.appArea)
                || { x: 0, y: 0, w: (screen && screen.w) || 1280, h: (screen && screen.h) || 480 };
            this._screen = { w: box.w, h: box.h };
            gpu.place({ x: box.x, y: box.y, w: box.w, h: box.h, scale: 1, ox: 0, oy: 0 });
            gpu.claim([{ x: 0, y: 0, w: box.w, h: box.h }]);
            gpu.grab(!!this._visible);
            gpu.show(!!this._visible);
            if (this._visible) this._render();
        });
        gpu.on('touch', (phase, x, y) => {
            if (phase === 'up') {
                for (let i = 0; i < this._hits.length; i++) {
                    const h = this._hits[i];
                    if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) {
                        this._activate(i);
                        return;
                    }
                }
            }
        });
        gpu.on('ccu', (ev) => {
            if (!ev) return;
            if (ev.knob && ev.knob !== 0) {
                const step = ev.knob > 0x8000 ? ev.knob - 0x10000 : ev.knob;
                this._focus = Math.max(0, Math.min(3, this._focus + (step > 0 ? 1 : -1)));
                this._render();
            }
            if (ev.press === 1 || ev.press === 2) {
                this._activate(this._focus);
            }
        });
        this._keepalive = setInterval(() => {
            if (this._visible && this._gpu && this._gpu.connected) this._render();
        }, 900);

        gpu.connect();
    }

    _activate(idx) {
        if (idx === 0) this._cfg.enabled = !this._cfg.enabled;
        else if (idx === 1) this._cfg.densityIdx = (this._cfg.densityIdx + 1) % DENSITIES.length;
        else if (idx === 2) this._cfg.speedIdx = (this._cfg.speedIdx + 1) % SPEEDS.length;
        else if (idx === 3) this._cfg.hud = !this._cfg.hud;
        this._saveCfg();
        this._applyClusterUniforms();
        this._render();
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

    _render() {
        if (!this._gpu || !this._gpu.connected || !this._visible) return;
        const { w, h } = this._screen;
        const r = new Recorder(w, h);
        r.clear('#0B1626');

        r.text('Christmas Snowflakes (Digital Cluster)', 32, 24, 24, '#FFFFFF', { bold: true });
        r.text(this._clusterStatus, 32, 56, 16, '#9BB4D4');

        const dens = DENSITIES[this._cfg.densityIdx] || DENSITIES[1];
        const spd = SPEEDS[this._cfg.speedIdx] || SPEEDS[1];
        const rows = [
            { label: `Snowflakes: ${this._cfg.enabled ? 'ON' : 'OFF'}`, bg: this._cfg.enabled ? '#1E7E48' : '#7A2222' },
            { label: `Density: ${dens.label}`, bg: '#1B2D45' },
            { label: `Speed: ${spd.label}`, bg: '#1B2D45' },
            { label: `Display: ${this._cfg.hud ? 'Cluster + HUD' : 'Cluster Only'}`, bg: '#1B2D45' }
        ];

        const hits = [];
        const bx = 32, bw = Math.min(540, w - 64), bh = 62, gap = 14;
        for (let i = 0; i < rows.length; i++) {
            const by = 96 + i * (bh + gap);
            const focused = this._focus === i;
            r.roundRect(bx, by, bw, bh, 12, rows[i].bg);
            if (focused) r.strokeRoundRect(bx, by, bw, bh, 12, 3, '#FFFFFF');
            r.text(rows[i].label, bx + 24, by + 19, 21, '#FFFFFF', { bold: true });
            hits.push({ x: bx, y: by, w: bw, h: bh });
        }

        this._hits = hits;
        this._gpu.frame(r);
    }
}

const app = new MguSnowApp();
app.start().catch((err) => {
    logger.error(`mgu_snow start failed: ${err && err.stack || err}`);
});
