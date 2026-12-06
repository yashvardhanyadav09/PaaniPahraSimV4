/* =========================================================
   sim.js : Paani Pahra simulator console
   Sends sensor values to the API, which writes them to the database.
   Coolers, tanks, locations, capacities, limits, target temperatures,
   outside temperature and the cooler / RO ON-OFF states all come from
   the API catalog. Nothing about the site is typed into this file.
   ========================================================= */

const CAMERA_ALARMS = [
    ['WATER_SPILLAGE', 'Spillage'],
    ['WATER_MISUSE',   'Misuse'],
    ['OVERCROWDING',   'Overcrowding'],
    ['CHAOS',          'Chaos']
];

// Physical rates used by the TAP simulation (per simulated minute).
// Simulated minutes = real seconds between steps / 60 x demo speed.
const FLOW_LPM   = 2.5;   // tap draw, litres per minute (standard cooler tap)
const REFILL_LPM = 8;     // RO refill into the cooler, litres per minute
const TEMP_DOWN  = 0.6;   // °C per minute: cooler ON, RO OFF, tap open
const TEMP_UP    = 1.0;   // °C per minute: cooler OFF, RO ON, tap open (towards outside temperature)
const COOL_RATE  = 0.5;   // °C per minute: cooler ON, moving towards its target
const TANK_INLET_LPM    = 15;   // overhead tank supply inlet, litres per minute
const TANK_REFILL_BELOW = 0.9;  // inlet opens when a tank is below this share of its capacity

const sim = {
    catalog: null,   // last answer from GET /api/sim/catalog (refreshed every step)
    values: {},      // 'cooler:CODE' / 'tank:CODE' -> values shown and sent
    alarms: {},      // cooler code -> { ALARM_TYPE: true/false }
    auto: false,     // auto mode: RO TDS moves and everything is sent every step
    timer: null,
    busy: false
};

const $ = id => document.getElementById(id);

const esc = s => String(s ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const fmt = (v, d = 1) => isNum(v) ? Number(v).toLocaleString('en-IN', { maximumFractionDigits: d }) : '–';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const speed = () => Number($('speed').value) || 10;
const tapSeconds = () => Number($('tapSeconds').value) || 20;
const intervalSeconds = () => Number($('interval').value) || 5;

// ---------- Settings kept in this browser only ----------
function loadSavedAddress() {
    try { return localStorage.getItem('sim.apiBase') || ''; } catch (e) { return ''; }
}
function saveAddress(value) {
    try { localStorage.setItem('sim.apiBase', value); } catch (e) { /* private window: ignore */ }
}

function baseUrl() { return $('apiBase').value.trim().replace(/\/+$/, ''); }
function keyValue() { return $('apiKey').value.trim(); }

// ---------- API call with timeout ----------
async function api(method, path, body) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
        const res = await fetch(baseUrl() + path, {
            method,
            signal: ctrl.signal,
            headers: { 'Content-Type': 'application/json', 'X-API-Key': keyValue() },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Request failed (HTTP ${res.status})`);
        return data;
    } catch (err) {
        if (err.name === 'AbortError') throw new Error('The API did not respond in time');
        if (err instanceof TypeError) throw new Error('Could not reach the API. Check the address and that the API is running.');
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

// ---------- Log and status ----------
function logLine(text, kind = 'info') {
    const li = document.createElement('li');
    li.className = kind;
    const time = new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).format(new Date());
    li.innerHTML = `<time>${time}</time>${esc(text)}`;
    const list = $('log');
    list.prepend(li);
    while (list.children.length > 200) list.lastElementChild.remove();
}

function setStatus(text, kind) {
    const el = $('status');
    el.textContent = text;
    el.className = `status ${kind}`;
}

// ---------- Connect: load everything from the database ----------
async function connect() {
    if (!baseUrl()) { setStatus('Enter the API address', 'bad'); return; }
    if (!keyValue()) { setStatus('Enter the device key', 'bad'); return; }
    saveAddress(baseUrl());
    setStatus('Connecting…', 'busy');
    try {
        sim.catalog = await api('GET', '/api/sim/catalog');
        buildValues(sim.catalog);
        renderSensors();
        renderParameters();
        restartLoop();
        setStatus(`Connected · ${sim.catalog.coolers.length} coolers, ${sim.catalog.tanks.length} tanks`, 'ok');
        logLine('Sensors loaded from the database', 'ok');
    } catch (err) {
        setStatus(err.message, 'bad');
        logLine(err.message, 'error');
    }
}

// Start each sensor from its latest database value (or a sensible value when none exists yet)
function buildValues(cat) {
    sim.values = {};
    sim.alarms = {};
    cat.coolers.forEach(c => {
        sim.values[`cooler:${c.code}`] = {
            levelL:  isNum(c.levelL) ? c.levelL : (c.capacityL ?? 0) * 0.5,
            tempC:   isNum(c.tempC) ? c.tempC : 12,
            tdsPpm:  isNum(c.tdsPpm) ? c.tdsPpm : 200,
            meterL:  isNum(c.meterL) ? c.meterL : 0,
            online:  !!c.online,
            tapOpen: false,
            tapUntil: 0
        };
        sim.alarms[c.code] = {};
    });
    cat.tanks.forEach(t => {
        sim.values[`tank:${t.code}`] = {
            levelL:  isNum(t.levelL) ? t.levelL : (t.capacityL ?? 0) * 0.5,
            meterL:  isNum(t.meterL) ? t.meterL : 0,
            online:  !!t.online
        };
    });
}

// ---------- Sensor cards ----------
function fieldHtml(key, name, label, unit, step, value) {
    return `
        <label class="field">
            <span>${esc(label)}</span>
            <span class="input-unit">
                <input type="number" step="${step}" data-field="${name}" value="${isNum(value) ? Number(value).toFixed(step < 1 ? 1 : 0) : ''}">
                <em>${esc(unit)}</em>
            </span>
        </label>`;
}

function coolerCardHtml(c) {
    const key = `cooler:${c.code}`;
    const v = sim.values[key];
    const alarmButtons = CAMERA_ALARMS.map(([type, label]) => {
        const on = !!(sim.alarms[c.code] && sim.alarms[c.code][type]);
        return `<button class="alarm-toggle" data-alarm="${type}" data-code="${esc(c.code)}" aria-pressed="${on}">${esc(label)}</button>`;
    }).join('');

    return `
        <article class="sim-card" data-key="${esc(key)}">
            <div class="sim-card-head">
                <div>
                    <h3>${esc(c.location ? `${c.location} (${c.code})` : c.code)}</h3>
                    <span class="muted">Sensors: level, temperature, RO TDS, water meter</span>
                </div>
                <label class="online-toggle"><input type="checkbox" data-field="online" ${v.online ? 'checked' : ''}> Controller online</label>
            </div>
            <div class="fields">
                ${fieldHtml(key, 'levelL', 'Water level', 'L', 1, v.levelL)}
                ${fieldHtml(key, 'tempC', 'Water temperature', '°C', 0.1, v.tempC)}
                ${fieldHtml(key, 'tdsPpm', 'RO TDS', 'ppm', 1, v.tdsPpm)}
                ${fieldHtml(key, 'meterL', 'Water meter', 'L', 1, v.meterL)}
            </div>
            <div class="state-row">
                <span class="pill" data-state="cooler">Cooler –</span>
                <span class="pill" data-state="ro">RO –</span>
            </div>
            <div class="tap-row">
                <button class="tap-btn" data-tap="${esc(key)}" aria-pressed="false">Open TAP - Water In Use</button>
                <span class="tap-label" data-tap-label="${esc(key)}"></span>
            </div>
            <div class="alarm-row" title="Camera (vision) alarms">${alarmButtons}</div>
            <div class="sim-card-foot">
                <span class="muted">Capacity ${fmt(c.capacityL, 0)} L</span>
                <button class="btn small primary" data-send="${esc(key)}">Send now</button>
            </div>
        </article>`;
}

function tankCardHtml(t) {
    const key = `tank:${t.code}`;
    const v = sim.values[key];
    return `
        <article class="sim-card" data-key="${esc(key)}">
            <div class="sim-card-head">
                <div>
                    <h3>${esc(t.name || t.code)} (${esc(t.code)})</h3>
                    <span class="muted">${esc(t.location || '')}</span>
                </div>
                <label class="online-toggle"><input type="checkbox" data-field="online" ${v.online ? 'checked' : ''}> Controller online</label>
            </div>
            <div class="fields">
                ${fieldHtml(key, 'levelL', 'Water level', 'L', 1, v.levelL)}
                ${fieldHtml(key, 'meterL', 'Water meter', 'L', 1, v.meterL)}
            </div>
            <div class="sim-card-foot">
                <span class="muted">Capacity ${fmt(t.capacityL, 0)} L</span>
                <button class="btn small primary" data-send="${esc(key)}">Send now</button>
            </div>
        </article>`;
}

function renderSensors() {
    const cat = sim.catalog;
    $('coolers').innerHTML = cat.coolers.length
        ? cat.coolers.map(coolerCardHtml).join('')
        : '<p class="empty">No coolers in the database.</p>';
    $('tanks').innerHTML = cat.tanks.length
        ? cat.tanks.map(tankCardHtml).join('')
        : '<p class="empty">No tanks in the database.</p>';
    $('coolerCount').textContent = `${cat.coolers.length} coolers`;
    $('tankCount').textContent = `${cat.tanks.length} tanks`;
    updateStatePills();
    updateTapButtons();
}

// Refresh input boxes from the values (skips the box being typed in)
function refreshInputs() {
    document.querySelectorAll('.sim-card[data-key]').forEach(card => {
        const v = sim.values[card.dataset.key];
        if (!v) return;
        card.querySelectorAll('[data-field]').forEach(input => {
            if (input === document.activeElement) return;
            const name = input.dataset.field;
            if (name === 'online') input.checked = !!v.online;
            else if (isNum(v[name])) input.value = Number(v[name]).toFixed(name === 'tempC' ? 1 : 0);
        });
    });
}

// Cooler and RO state shown on each card (comes from the database)
function updateStatePills() {
    if (!sim.catalog) return;
    sim.catalog.coolers.forEach(c => {
        const card = document.querySelector(`.sim-card[data-key="cooler:${CSS.escape(c.code)}"]`);
        if (!card) return;
        const cool = card.querySelector('[data-state="cooler"]');
        const ro = card.querySelector('[data-state="ro"]');
        cool.textContent = `Cooler ${c.coolerOn ? 'ON' : 'OFF'}`;
        cool.className = `pill ${c.coolerOn ? 'on' : 'off'}`;
        ro.textContent = `RO ${c.roOn ? 'ON' : 'OFF'}`;
        ro.className = `pill ${c.roOn ? 'on' : 'off'}`;
    });
}

// Typed values go straight into the sensor values
document.addEventListener('change', e => {
    const input = e.target;
    const card = input.closest('.sim-card[data-key]');
    if (!card || !input.dataset.field) return;
    const v = sim.values[card.dataset.key];
    if (input.dataset.field === 'online') {
        v.online = input.checked;
        return;
    }
    const num = Number(input.value);
    if (!Number.isFinite(num)) { input.value = fmt(v[input.dataset.field], 1); return; }
    v[input.dataset.field] = num;
});

// ---------- Building what to send ----------
// Offline controllers send nothing, which is how a real outage looks to the database
function itemsFor(key) {
    const [kind, code] = key.split(':');
    const v = sim.values[key];
    if (!v) return [];
    if (!v.online) return [];
    const items = [{ kind: 'heartbeat', device: `CTRL-${code}` }];
    if (kind === 'cooler') {
        items.push({
            kind: 'cooler', code,
            waterLevelL: Math.max(0, v.levelL),
            waterTempC: v.tempC,
            roTdsPpm: Math.round(Math.max(0, v.tdsPpm)),
            waterMeterL: Math.max(0, v.meterL)
        });
    } else {
        items.push({
            kind: 'tank', code,
            waterLevelL: Math.max(0, v.levelL),
            waterMeterL: Math.max(0, v.meterL)
        });
    }
    return items;
}

function allItems() {
    const keys = Object.keys(sim.values);
    return keys.flatMap(itemsFor);
}

async function send(items, label) {
    if (!items.length) {
        logLine(`${label}: nothing sent (all controllers offline)`);
        return;
    }
    try {
        const res = await api('POST', '/api/sim/push', { items });
        const readings = items.filter(i => i.kind === 'cooler' || i.kind === 'tank').length;
        if (readings) logLine(`${label}: ${readings} reading(s) saved to the database`, 'ok');
        (res.results || []).filter(r => r && !/saved|heartbeat/.test(r)).forEach(r => logLine(r));
    } catch (err) {
        logLine(`${label} failed: ${err.message}`, 'error');
    }
}

// Send one card (Send now button)
function sendOne(key) {
    const card = document.querySelector(`.sim-card[data-key="${CSS.escape(key)}"]`);
    if (card) {
        card.querySelectorAll('[data-field]').forEach(input => input.dispatchEvent(new Event('change', { bubbles: true })));
    }
    const label = key.replace(':', ' ');
    send(itemsFor(key), `Sent ${label}`);
}

// ---------- Camera alarms ----------
async function toggleAlarm(code, type, button) {
    sim.alarms[code] = sim.alarms[code] || {};
    const turnOn = !sim.alarms[code][type];
    sim.alarms[code][type] = turnOn;
    button.setAttribute('aria-pressed', String(turnOn));
    try {
        const res = await api('POST', '/api/sim/push', {
            items: [{ kind: 'alarm', alarm: type, cooler: code, action: turnOn ? 'raise' : 'resolve' }]
        });
        const msg = (res.results || [])[0] || '';
        logLine(`${type} ${turnOn ? 'raised' : 'cleared'} for ${code}${msg && !/saved|raised|cleared/i.test(msg) ? ` (${msg})` : ''}`, 'ok');
    } catch (err) {
        sim.alarms[code][type] = !turnOn;
        button.setAttribute('aria-pressed', String(!turnOn));
        logLine(`Alarm failed: ${err.message}`, 'error');
    }
}

// ---------- TAP: Open TAP - Water In Use ----------
function openTap(code) {
    const v = sim.values[`cooler:${code}`];
    if (!v) return;
    if (v.tapOpen) { closeTap(code, 'closed by you'); return; }
    v.tapOpen = true;
    v.tapUntil = Date.now() + tapSeconds() * 1000;
    logLine(`TAP opened for ${code}, closes in ${tapSeconds()} s`, 'ok');
    updateTapButtons();
}

function closeTap(code, reason) {
    const v = sim.values[`cooler:${code}`];
    if (!v || !v.tapOpen) return;
    v.tapOpen = false;
    v.tapUntil = 0;
    logLine(`TAP closed for ${code} (${reason})`);
    updateTapButtons();
}

function closeExpiredTaps() {
    Object.keys(sim.values).forEach(key => {
        const v = sim.values[key];
        if (key.startsWith('cooler:') && v.tapOpen && Date.now() >= v.tapUntil) {
            closeTap(key.split(':')[1], 'time up');
        }
    });
}

function updateTapButtons() {
    document.querySelectorAll('[data-tap]').forEach(btn => {
        const key = btn.dataset.tap;
        const v = sim.values[key];
        const open = !!(v && v.tapOpen);
        btn.classList.toggle('open', open);
        btn.setAttribute('aria-pressed', String(open));
        btn.textContent = open ? 'TAP OPEN · click to close' : 'Open TAP - Water In Use';
        const label = document.querySelector(`[data-tap-label="${CSS.escape(key)}"]`);
        if (label) {
            label.textContent = open ? `closes in ${Math.max(0, Math.ceil((v.tapUntil - Date.now()) / 1000))} s` : '';
        }
    });
}

// ---------- Physics: how the cooler behaves, as a function of tap, RO and cooler state ----------
// Rules (the cooler's state comes from the database):
//   Water level : the tap falls at FLOW_LPM while open, from this cooler only. If the cooler
//                 is empty the tap gives nothing, and the cooler waits for RO to refill it.
//                 RO refills at REFILL_LPM, taking the water equally from ALL overhead tanks.
//   Overhead tank: the supply inlet refills it at TANK_INLET_LPM while it is below TANK_REFILL_BELOW.
//   Temperature :
//     1. Cooler ON,  RO OFF, tap open  -> falls slowly (TEMP_DOWN), not below the target minimum.
//     2. Cooler OFF, RO OFF, tap open  -> no change.
//     3. Cooler OFF, RO ON,  tap open  -> rises (TEMP_UP) up to the outside temperature.
//     4. Cooler ON in any other case   -> moves towards the cooler's target (COOL_RATE).
//     5. Otherwise                      -> no change.
// Returns true if the cooler's level, temperature or meter changed.
function applyPhysics(c, dtMin) {
    const key = `cooler:${c.code}`;
    const v = sim.values[key];
    const cap = c.capacityL || 0;
    if (!v || !cap) return false;

    const before = [v.levelL, v.tempC, v.meterL];
    const tap = !!v.tapOpen;
    const cooler = !!c.coolerOn;
    const ro = !!c.roOn;

    // Tap: draws only from this cooler. When the cooler is empty the tap gives nothing.
    if (tap) {
        const draw = Math.min(FLOW_LPM * dtMin, v.levelL);
        v.levelL -= draw;
        v.meterL += draw;
    }

    // RO: refills this cooler, taking the water equally from all overhead tanks.
    if (ro) {
        const want = Math.min(REFILL_LPM * dtMin, Math.max(0, cap - v.levelL));
        if (want > 0) v.levelL += drawFromTanks(want);
    }

    // Temperature
    const ambient = sim.catalog.ambientTempC;
    const target = c.targetC;
    if (cooler && tap && !ro) {
        const floor = isNum(c.targetMinC) ? c.targetMinC : v.tempC;
        v.tempC = Math.max(floor, v.tempC - TEMP_DOWN * dtMin);
    } else if (cooler && isNum(target)) {
        v.tempC = moveTowards(v.tempC, target, COOL_RATE * dtMin);
    } else if (!cooler && tap && ro && isNum(ambient) && v.tempC < ambient) {
        v.tempC = Math.min(ambient, v.tempC + TEMP_UP * dtMin);
    }

    return v.levelL !== before[0] || v.tempC !== before[1] || v.meterL !== before[2];
}

// Takes `amount` litres from the overhead tanks in equal shares.
// If a tank runs short, its unused share is shared among the others.
// Returns the litres actually taken.
function drawFromTanks(amount) {
    let remaining = amount;
    let taken = 0;
    let tanks = Object.keys(sim.values).filter(k => k.startsWith('tank:') && sim.values[k].levelL > 0);
    while (remaining > 1e-9 && tanks.length) {
        const share = remaining / tanks.length;
        const stillHasWater = [];
        tanks.forEach(k => {
            const t = sim.values[k];
            const part = Math.min(share, t.levelL);
            t.levelL -= part;
            t.meterL += part;      // counted on the tank's outlet meter
            taken += part;
            remaining -= part;
            if (t.levelL > 1e-9) stillHasWater.push(k);
        });
        tanks = stillHasWater;
    }
    return taken;
}

// Supply inlet: a tank below TANK_REFILL_BELOW of its capacity is refilled.
function applyTankInlet(t, dtMin) {
    const v = sim.values[`tank:${t.code}`];
    const cap = t.capacityL || 0;
    if (!v || !cap) return;
    if (v.levelL < cap * TANK_REFILL_BELOW) {
        v.levelL = Math.min(cap, v.levelL + TANK_INLET_LPM * dtMin);
    }
}

function moveTowards(value, goal, step) {
    if (value > goal) return Math.max(goal, value - step);
    if (value < goal) return Math.min(goal, value + step);
    return value;
}

// ---------- Auto mode: RO TDS only ----------
// Auto mode changes RO TDS only. Water level, temperature and meter change only
// through the TAP button and the database's RO / cooler decisions.
function stepTds() {
    sim.catalog.coolers.forEach(c => {
        const v = sim.values[`cooler:${c.code}`];
        if (!v || !v.online) return;
        v.tdsPpm = Math.round(clamp(v.tdsPpm + (Math.random() - 0.5) * 12, 180, 280));
    });
}

// ---------- The simulation step ----------
// Runs every interval once connected. Each step:
//   1. reads the cooler and RO state from the database
//   2. closes any tap whose time is up
//   3. applies the physics (tap, RO refill, temperature)
//   4. sends what changed (and everything, in auto mode)
async function tick() {
    if (sim.busy || !sim.catalog) return;
    sim.busy = true;
    try {
        const fresh = await api('GET', '/api/sim/catalog');
        sim.catalog.coolers = fresh.coolers;
        sim.catalog.ambientTempC = fresh.ambientTempC;
        updateStatePills();

        closeExpiredTaps();

        const dtMin = (intervalSeconds() / 60) * speed();
        const changed = new Set();
        const tankBefore = {};
        sim.catalog.tanks.forEach(t => {
            const v = sim.values[`tank:${t.code}`];
            if (v) tankBefore[t.code] = [v.levelL, v.meterL];
        });

        sim.catalog.coolers.forEach(c => {
            if (applyPhysics(c, dtMin)) changed.add(`cooler:${c.code}`);
        });
        sim.catalog.tanks.forEach(t => applyTankInlet(t, dtMin));
        sim.catalog.tanks.forEach(t => {
            const v = sim.values[`tank:${t.code}`];
            const b = tankBefore[t.code];
            if (v && b && (v.levelL !== b[0] || v.meterL !== b[1])) changed.add(`tank:${t.code}`);
        });

        if (sim.auto) stepTds();

        const items = [];
        Object.keys(sim.values).forEach(key => {
            const v = sim.values[key];
            if (!v || !v.online) return;
            if (key.startsWith('cooler:')) {
                if (sim.auto || changed.has(key)) items.push(...itemsFor(key));
            } else if (changed.has(key)) {
                items.push(...itemsFor(key));
            } else if (sim.auto) {
                items.push({ kind: 'heartbeat', device: `CTRL-${key.split(':')[1]}` });
            }
        });

        refreshInputs();
        updateTapButtons();
        if (items.length) await send(items, sim.auto ? 'Auto' : 'Tap and RO update');
    } catch (err) {
        logLine(`Simulation step failed: ${err.message}`, 'error');
    } finally {
        sim.busy = false;
    }
}

function restartLoop() {
    clearInterval(sim.timer);
    sim.timer = null;
    if (!sim.catalog) return;
    sim.timer = setInterval(tick, intervalSeconds() * 1000);
    tick();
}

function setAuto(on) {
    sim.auto = on;
    if (!sim.catalog) { setStatus('Connect first', 'bad'); $('autoToggle').checked = false; sim.auto = false; return; }
    logLine(on ? 'Auto mode on (RO TDS moves, all sensors sent each step)' : 'Auto mode off', on ? 'ok' : 'info');
}

// ---------- Parameters ----------
function renderParameters() {
    const cat = sim.catalog;

    $('paramTanks').innerHTML = cat.tanks.length
        ? cat.tanks.map(t => `
            <tr>
                <td>${esc(t.name || t.code)} <span class="muted">${esc(t.code)}</span></td>
                <td>${esc(t.location || '')}</td>
                <td><input type="number" step="1" data-param="tankCap" data-code="${esc(t.code)}" value="${isNum(t.capacityL) ? t.capacityL : ''}"></td>
                <td><input type="number" step="1" data-param="tankLow" data-code="${esc(t.code)}" value="${isNum(t.lowLevelAlarmPct) ? t.lowLevelAlarmPct : ''}"></td>
            </tr>`).join('')
        : '<tr><td colspan="4" class="empty">No tanks.</td></tr>';

    $('paramCoolers').innerHTML = cat.coolers.length
        ? cat.coolers.map(c => `
            <tr>
                <td>${esc(c.code)}</td>
                <td>${esc(c.location || '')}</td>
                <td><input type="number" step="1" data-param="coolerCap" data-code="${esc(c.code)}" value="${isNum(c.capacityL) ? c.capacityL : ''}"></td>
            </tr>`).join('')
        : '<tr><td colspan="3" class="empty">No coolers.</td></tr>';

    const th = cat.thresholds || {};
    $('thLow').value   = isNum(th.tempLowC) ? th.tempLowC : '';
    $('thHigh').value  = isNum(th.tempHighC) ? th.tempHighC : '';
    $('thLevel').value = isNum(th.levelLowL) ? th.levelLowL : '';
    $('thTds').value   = isNum(th.tdsHighPpm) ? th.tdsHighPpm : '';
}

async function saveParameters() {
    const readAll = (sel, field) => Array.from(document.querySelectorAll(sel)).map(input => ({
        code: input.dataset.code,
        [field]: input.value === '' ? null : Number(input.value)
    }));

    const tanks = document.querySelectorAll('[data-param="tankCap"]').length
        ? Array.from(document.querySelectorAll('[data-param="tankCap"]')).map(capInput => {
            const code = capInput.dataset.code;
            const lowInput = document.querySelector(`[data-param="tankLow"][data-code="${CSS.escape(code)}"]`);
            return {
                code,
                capacityL: Number(capInput.value),
                lowLevelAlarmPct: Number(lowInput ? lowInput.value : NaN)
            };
        })
        : [];
    const coolers = readAll('[data-param="coolerCap"]', 'tankCapacityL').map(c => ({ code: c.code, capacityL: c.tankCapacityL }));

    const thresholds = {
        tempLowC:  Number($('thLow').value),
        tempHighC: Number($('thHigh').value),
        levelLowL: Number($('thLevel').value),
        tdsHighPpm: Number($('thTds').value)
    };
    const thresholdsSet = Object.values(thresholds).every(Number.isFinite);

    try {
        await api('POST', '/api/sim/parameters', {
            tanks,
            coolers,
            thresholds: thresholdsSet ? thresholds : null
        });
        logLine('Parameters saved to the database', 'ok');
        await connect();   // reload so the cards show the new capacities
    } catch (err) {
        logLine(`Save failed: ${err.message}`, 'error');
    }
}

// ---------- Wiring ----------
document.addEventListener('click', e => {
    const send_btn = e.target.closest('[data-send]');
    if (send_btn) { sendOne(send_btn.dataset.send); return; }

    const alarm_btn = e.target.closest('[data-alarm]');
    if (alarm_btn) { toggleAlarm(alarm_btn.dataset.code, alarm_btn.dataset.alarm, alarm_btn); return; }

    const tap_btn = e.target.closest('[data-tap]');
    if (tap_btn) { openTap(tap_btn.dataset.tap.split(':')[1]); }
});

$('btnConnect').addEventListener('click', connect);
$('btnPushAll').addEventListener('click', () => send(allItems(), 'Push all'));
$('btnSaveParams').addEventListener('click', saveParameters);
$('btnClearLog').addEventListener('click', () => { $('log').innerHTML = ''; });
$('autoToggle').addEventListener('change', e => setAuto(e.target.checked));
$('interval').addEventListener('change', restartLoop);
$('apiBase').addEventListener('change', () => saveAddress(baseUrl()));

setInterval(updateTapButtons, 1000);   // countdown on open taps

$('apiBase').value = loadSavedAddress();
setStatus('Not connected', 'idle');
