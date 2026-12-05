/* =========================================================
   sim.js : Paani Pahra simulator console
   Sends sensor values to the API, which writes them to the database.
   Coolers, tanks, locations, capacities and alarm limits all come
   from the API catalog. Nothing about the site is written here.
   ========================================================= */

const CAMERA_ALARMS = [
    ['WATER_SPILLAGE', 'Spillage'],
    ['WATER_MISUSE',   'Misuse'],
    ['OVERCROWDING',   'Overcrowding'],
    ['CHAOS',          'Chaos']
];

const sim = {
    catalog: null,   // last answer from GET /api/sim/catalog
    values: {},      // 'cooler:CODE' / 'tank:CODE' -> values shown and sent
    alarms: {},      // cooler code -> { ALARM_TYPE: true/false }
    auto: false,
    timer: null,
    busy: false
};

const $ = id => document.getElementById(id);

const esc = s => String(s ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const isNum = v => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));
const fmt = (v, d = 1) => isNum(v) ? Number(v).toLocaleString('en-IN', { maximumFractionDigits: d }) : '–';
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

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
            online:  !!c.online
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
}

// Refresh input boxes from the values (used by auto mode, skips the box being typed in)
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
    if (sim.busy) return;
    sim.busy = true;
    try {
        const res = await api('POST', '/api/sim/push', { items });
        const readings = items.filter(i => i.kind === 'cooler' || i.kind === 'tank').length;
        logLine(`${label}: ${readings} reading(s) saved to the database`, 'ok');
        (res.results || []).filter(r => r && !/saved/.test(r)).forEach(r => logLine(r));
    } catch (err) {
        logLine(`${label} failed: ${err.message}`, 'error');
    } finally {
        sim.busy = false;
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

// ---------- Auto mode: moves values the way a real site behaves ----------
function stepValues() {
    sim.catalog.coolers.forEach(c => {
        const v = sim.values[`cooler:${c.code}`];
        if (!v || !v.online) return;
        const cap = c.capacityL || 2000;
        const draw = Math.random() < 0.6 ? 5 + Math.random() * 25 : 0;   // litres this tick
        v.levelL = Math.max(0, v.levelL - draw);
        if (v.levelL < cap * 0.2) v.levelL = cap * 0.9;                   // refilled
        v.meterL += draw;
        v.tempC  = clamp(v.tempC + (Math.random() - 0.5) * 0.4, 10.5, 14.5);
        v.tdsPpm = Math.round(clamp(v.tdsPpm + (Math.random() - 0.5) * 12, 150, 330));
    });
    sim.catalog.tanks.forEach(t => {
        const v = sim.values[`tank:${t.code}`];
        if (!v || !v.online) return;
        const cap = t.capacityL || 2000;
        const draw = Math.random() < 0.5 ? 20 + Math.random() * 60 : 0;
        v.levelL = Math.max(0, v.levelL - draw);
        if (v.levelL < cap * 0.25) v.levelL = cap * 0.95;                 // refilled
        v.meterL += draw;
    });
}

async function tick() {
    if (sim.busy || !sim.catalog) return;
    stepValues();
    refreshInputs();
    await send(allItems(), 'Auto');
}

function setAuto(on) {
    sim.auto = on;
    clearInterval(sim.timer);
    sim.timer = null;
    if (!on) { logLine('Auto mode off'); return; }
    if (!sim.catalog) { setStatus('Connect first', 'bad'); $('autoToggle').checked = false; sim.auto = false; return; }
    const seconds = Number($('interval').value) || 5;
    logLine(`Auto mode on, every ${seconds} s`, 'ok');
    sim.timer = setInterval(tick, seconds * 1000);
    tick();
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
    if (alarm_btn) { toggleAlarm(alarm_btn.dataset.code, alarm_btn.dataset.alarm, alarm_btn); }
});

$('btnConnect').addEventListener('click', connect);
$('btnPushAll').addEventListener('click', () => send(allItems(), 'Push all'));
$('btnSaveParams').addEventListener('click', saveParameters);
$('btnClearLog').addEventListener('click', () => { $('log').innerHTML = ''; });
$('autoToggle').addEventListener('change', e => setAuto(e.target.checked));
$('interval').addEventListener('change', () => { if (sim.auto) setAuto(true); });
$('apiBase').addEventListener('change', () => saveAddress(baseUrl()));

$('apiBase').value = loadSavedAddress();
setStatus('Not connected', 'idle');
