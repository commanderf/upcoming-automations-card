/**
 * upcoming-automations-card
 *
 * Zeigt Automationen, deren Zeit-, Sonnen- oder Intervall-Trigger in den
 * nächsten N Minuten fällig werden. Gedacht als kurze Prüfung vor einem
 * Home-Assistant-Neustart ("läuft in den nächsten Minuten etwas an?").
 *
 * Bewusst schlicht: nur deterministische Trigger werden ausgewertet
 * (time, sun, time_pattern). Bedingungen werden NICHT geprüft – die Karte
 * sagt "Trigger fällig", nicht "Automation läuft garantiert".
 *
 * Lizenz: MIT
 */

const CARD_TAG = "upcoming-automations-card";
const EDITOR_TAG = "upcoming-automations-card-editor";
const CARD_VERSION = "1.3.0";

/** Cache: automation-entity_id -> Config (nur erfolgreiche Abrufe) */
const CONFIG_CACHE = new Map();
/** Cache: automation-entity_id -> Trigger-Spezifikationen */
const SPEC_CACHE = new Map();
const FETCH_CONCURRENCY = 6;

const STRINGS = {
  de: {
    title: "Nächste Automationen",
    window: "nächste {n} Min",
    now: "jetzt",
    inMin: "in {n} Min",
    empty: "In den nächsten {n} Minuten startet keine Zeit- oder Sonnen-Automation.",
    loading: "Automationen werden geladen …",
    error: "Automationen konnten nicht geladen werden.",
    kindTime: "Zeit",
    kindSun: "Sonne",
    kindPattern: "Intervall",
    footer: "{checked} geprüft · {planned} mit Zeit-/Sonnen-Trigger",
    more: "+{n} weitere im Zeitfenster",
    missedTitle: "Im Neustart verpasst",
    missedSub: "Ausfall seit {from}",
    run: "Ausführen",
    runAll: "Alle ausführen",
  },
  en: {
    title: "Upcoming automations",
    window: "next {n} min",
    now: "now",
    inMin: "in {n} min",
    empty: "No time- or sun-triggered automation starts in the next {n} minutes.",
    loading: "Loading automations …",
    error: "Could not load automations.",
    kindTime: "time",
    kindSun: "sun",
    kindPattern: "interval",
    footer: "{checked} checked · {planned} with time/sun trigger",
    more: "+{n} more in window",
    missedTitle: "Missed during restart",
    missedSub: "down since {from}",
    run: "Run",
    runAll: "Run all",
  },
};

function strings(lang) {
  return String(lang || "de").toLowerCase().startsWith("de") ? STRINGS.de : STRINGS.en;
}

function fmt(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, key) => (vars[key] ?? `{${key}}`));
}

/** "21:00" / "21:00:30" -> {h,m,s} */
function parseClock(value) {
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3] || 0);
  if (h > 23 || m > 59 || s > 59) return null;
  return { h, m, s };
}

/** "+00:20:00" / "-00:30:00" / 1200 -> Millisekunden */
function parseOffset(value) {
  if (value == null) return 0;
  if (typeof value === "number") return value * 1000;
  const text = String(value).trim();
  const match = text.match(/^([+-])?(\d+):(\d{1,2})(?::(\d{1,2}))?$/);
  if (match) {
    const sign = match[1] === "-" ? -1 : 1;
    return sign * (Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] || 0)) * 1000;
  }
  const number = Number(text);
  return Number.isFinite(number) ? number * 1000 : 0;
}

const WEEKDAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function nextDaily(clock, now, weekdays = null) {
  const candidate = new Date(now.getTime());
  candidate.setHours(clock.h, clock.m, clock.s, 0);
  if (candidate.getTime() <= now.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
    candidate.setHours(clock.h, clock.m, clock.s, 0);
  }
  if (Array.isArray(weekdays) && weekdays.length) {
    const allowed = weekdays.map((day) => String(day).toLowerCase().slice(0, 3));
    for (let i = 0; i < 8 && !allowed.includes(WEEKDAY_KEYS[candidate.getDay()]); i++) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(clock.h, clock.m, clock.s, 0);
    }
  }
  return candidate;
}

/** Wert eines time-Triggers: Uhrzeit, ISO-Zeitpunkt oder Entity-Referenz */
function nextFromValue(value, now, hass, weekdays = null, depth = 0) {
  if (value == null || depth > 2) return null;
  if (Array.isArray(value)) {
    const results = value
      .map((v) => nextFromValue(v, now, hass, weekdays, depth + 1))
      .filter(Boolean);
    return results.length ? new Date(Math.min(...results.map((d) => d.getTime()))) : null;
  }
  const text = String(value).trim();
  if (!text) return null;

  const clock = parseClock(text);
  if (clock) return nextDaily(clock, now, weekdays);

  if (/^\d{4}-\d{2}-\d{2}[T ]/.test(text)) {
    const date = new Date(text.replace(" ", "T"));
    return Number.isNaN(date.getTime()) || date.getTime() <= now.getTime() ? null : date;
  }

  const state = hass.states?.[text];
  if (state && state.state && !["unknown", "unavailable"].includes(state.state)) {
    return nextFromValue(state.state, now, hass, weekdays, depth + 1);
  }
  return null;
}

function matchesField(value, spec) {
  if (spec == null || spec === "" || spec === "*") return true;
  for (const part of String(spec).split(",")) {
    const piece = part.trim();
    if (!piece) continue;
    if (piece.startsWith("/")) {
      const step = Number(piece.slice(1));
      if (step > 0 && value % step === 0) return true;
      continue;
    }
    if (Number(piece) === value) return true;
  }
  return false;
}

function nextPattern(spec, now) {
  const hasSeconds = spec.seconds != null;
  const hasMinutes = spec.minutes != null;
  const hasHours = spec.hours != null;
  if (!hasSeconds && !hasMinutes && !hasHours) return null;

  const nowMs = now.getTime();
  let step;
  let cursor;
  let maxSteps;
  if (hasSeconds) {
    step = 1000;
    cursor = Math.floor(nowMs / 1000) * 1000 + 1000;
    maxSteps = 3700;
  } else if (hasMinutes) {
    step = 60000;
    cursor = Math.ceil((nowMs + 1) / 60000) * 60000;
    maxSteps = 60 * 48;
  } else {
    step = 3600000;
    cursor = Math.ceil((nowMs + 1) / 3600000) * 3600000;
    maxSteps = 24 * 8;
  }

  for (let i = 0; i < maxSteps; i++) {
    const date = new Date(cursor + i * step);
    if (hasHours && !matchesField(date.getHours(), spec.hours)) continue;
    if (hasMinutes && !matchesField(date.getMinutes(), spec.minutes)) continue;
    if (hasSeconds && !matchesField(date.getSeconds(), spec.seconds)) continue;
    return date;
  }
  return null;
}

/** Trigger-Liste einer Automation in auswertbare Spezifikationen übersetzen */
function buildSpecs(config) {
  if (!config || config.use_blueprint) return [];
  const triggers = config.triggers ?? config.trigger;
  if (!Array.isArray(triggers)) return [];

  const specs = [];
  for (const trigger of triggers) {
    if (!trigger || typeof trigger !== "object") continue;
    // Einzeln deaktivierte Trigger (UI: Trigger deaktivieren) nicht anzeigen
    if (trigger.enabled === false) continue;
    const kind = trigger.trigger ?? trigger.platform;
    if (!kind) continue;

    if (kind === "time") {
      const values = Array.isArray(trigger.at) ? trigger.at : [trigger.at];
      const weekday = Array.isArray(trigger.weekday) ? trigger.weekday : null;
      for (const value of values) {
        if (value == null) continue;
        specs.push({ kind: "time", value, weekday });
      }
    } else if (kind === "sun") {
      const event = String(trigger.event || "").toLowerCase();
      const attribute =
        event.includes("rise") || event.includes("dawn")
          ? "next_rising"
          : event.includes("set") || event.includes("dusk")
            ? "next_setting"
            : null;
      if (!attribute) continue;
      specs.push({ kind: "sun", attribute, offsetMs: parseOffset(trigger.offset) });
    } else if (kind === "time_pattern") {
      specs.push({
        kind: "pattern",
        spec: { hours: trigger.hours, minutes: trigger.minutes, seconds: trigger.seconds },
      });
    }
  }
  return specs;
}

function resolveSpec(spec, now, hass) {
  switch (spec.kind) {
    case "time":
      return nextFromValue(spec.value, now, hass, spec.weekday ?? null);
    case "sun": {
      const iso = hass.states?.["sun.sun"]?.attributes?.[spec.attribute];
      if (!iso) return null;
      let time = new Date(iso).getTime() + spec.offsetMs;
      if (!Number.isFinite(time)) return null;
      if (time <= now.getTime()) time += 86400000;
      return new Date(time);
    }
    case "pattern":
      return nextPattern(spec.spec, now);
    default:
      return null;
  }
}

/** Zustand eines input_datetime ("2026-12-10 22:00:00") als Date */
function stateDate(value) {
  const text = String(value ?? "").trim();
  if (!text || text === "unknown" || text === "unavailable") return null;
  const date = new Date(text.replace(" ", "T"));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Alle Vorkommen einer Uhrzeit im Fenster [from, to] */
function dailyOccurrences(clock, from, to, weekdays = null) {
  const out = [];
  const base = new Date(from.getTime());
  base.setHours(0, 0, 0, 0);
  base.setDate(base.getDate() - 1);
  const allowed =
    Array.isArray(weekdays) && weekdays.length
      ? weekdays.map((day) => String(day).toLowerCase().slice(0, 3))
      : null;
  for (let i = 0; i < 16; i += 1) {
    const candidate = new Date(base.getTime());
    candidate.setDate(base.getDate() + i);
    candidate.setHours(clock.h, clock.m, clock.s, 0);
    if (candidate.getTime() < from.getTime() || candidate.getTime() > to.getTime()) continue;
    if (allowed && !allowed.includes(WEEKDAY_KEYS[candidate.getDay()])) continue;
    out.push(candidate);
  }
  return out;
}

/**
 * Fälligkeiten eines Triggers im abgelaufenen Fenster [from, to].
 * Only time and sun; time_pattern resumes by itself and is left out.
 * Sonnenzeiten kommen aus den beim Stop gespeicherten Helfern.
 */
function occurrencesBetween(spec, from, to, hass, sun = {}) {
  if (!spec) return [];
  if (spec.kind === "time") {
    if (Array.isArray(spec.value)) {
      return spec.value.flatMap((value) => occurrencesBetween({ ...spec, value }, from, to, hass, sun));
    }
    const text = String(spec.value ?? "").trim();
    const clock = parseClock(text);
    if (clock) return dailyOccurrences(clock, from, to, spec.weekday ?? null);
    if (/^\d{4}-\d{2}-\d{2}[T ]/.test(text)) {
      const date = new Date(text.replace(" ", "T"));
      return Number.isFinite(date.getTime()) && date >= from && date <= to ? [date] : [];
    }
    const state = hass?.states?.[text];
    const stateClock = state ? parseClock(state.state) : null;
    return stateClock ? dailyOccurrences(stateClock, from, to, spec.weekday ?? null) : [];
  }
  if (spec.kind === "sun") {
    const base = sun[spec.attribute];
    if (!base) return [];
    const at = new Date(base.getTime() + spec.offsetMs);
    return at >= from && at <= to ? [at] : [];
  }
  return [];
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      results[current] = await worker(items[current], current);
    }
  });
  await Promise.all(runners);
  return results;
}

function escapeHtml(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}

class UpcomingAutomationsCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = null;
    this._hass = null;
    this._items = null;
    this._loading = false;
    this._error = null;
    this._loadToken = 0;
    this._timer = null;
    this._lastRenderSignature = "";
    this._missedDone = new Set();
  }

  static getStubConfig() {
    return { minutes: 30 };
  }

  static getConfigElement() {
    return document.createElement(EDITOR_TAG);
  }

  setConfig(config) {
    const cfg = config || {};
    const minutes = Number(cfg.minutes ?? 30);
    this._config = {
      minutes: Number.isFinite(minutes) && minutes > 0 ? minutes : 30,
      title: cfg.title ?? null,
      max_rows: Number.isFinite(Number(cfg.max_rows)) ? Number(cfg.max_rows) : 5,
      warn_minutes: Number.isFinite(Number(cfg.warn_minutes)) ? Number(cfg.warn_minutes) : 5,
      exclude: Array.isArray(cfg.exclude) ? cfg.exclude : [],
      hide_recurring: cfg.hide_recurring !== false,
      show_missed: cfg.show_missed !== false,
      missed_max_hours: Number(cfg.missed_max_hours) > 0 ? Number(cfg.missed_max_hours) : 6,
      missed_stop_entity: cfg.missed_stop_entity || "input_datetime.ha_letzter_stopp",
      missed_start_entity: cfg.missed_start_entity || "input_datetime.ha_letzter_start",
      missed_sunrise_entity: cfg.missed_sunrise_entity || "input_datetime.sonnenaufgang_beim_stopp",
      missed_sunset_entity: cfg.missed_sunset_entity || "input_datetime.sonnenuntergang_beim_stopp",
      show_footer: cfg.show_footer !== false,
    };
    this._lastRenderSignature = "";
    if (this._hass) this._load();
    else this._render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (!this._config) return;
    if (first) this._load();
    else this._renderIfChanged();
  }

  connectedCallback() {
    if (this._timer) return;
    this._timer = window.setInterval(() => {
      this._refreshItemSet();
      this._renderIfChanged(true);
    }, 15000);
  }

  disconnectedCallback() {
    if (this._timer) {
      window.clearInterval(this._timer);
      this._timer = null;
    }
  }

  getCardSize() {
    return 2 + Math.min(this._config?.max_rows ?? 5, 10);
  }

  get _strings() {
    return strings(this._hass?.locale?.language || this._hass?.language);
  }

  _enabledAutomations() {
    const hass = this._hass;
    if (!hass?.states) return [];
    const result = [];
    for (const entityId of Object.keys(hass.states)) {
      if (!entityId.startsWith("automation.")) continue;
      const state = hass.states[entityId];
      if (state.state !== "on") continue;
      result.push({
        entityId,
        id: state.attributes?.id != null ? String(state.attributes.id) : null,
        name: state.attributes?.friendly_name || entityId,
        lastTriggered: state.attributes?.last_triggered ?? null,
      });
    }
    return result.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Neu laden, wenn Automationen hinzugekommen/weggefallen sind */
  _refreshItemSet() {
    if (!this._items || this._loading) return;
    const current = new Set(this._enabledAutomations().map((a) => a.entityId));
    const known = new Set(this._items.map((a) => a.entityId));
    const same = current.size === known.size && [...current].every((id) => known.has(id));
    if (!same) this._load();
  }

  /**
   * Konfiguration einer Automation holen.
   *
   * Ab Home Assistant 2026.12 lautet der WebSocket-Befehl `automation/config`
   * mit `entity_id` und antwortet mit `{ config: … }`. Ältere Versionen
   * kennen nur `config/automation/config/<id>`; deshalb der Rückfall.
   */
  async _fetchConfig(automation) {
    if (typeof this._hass?.callWS !== "function") return null;
    try {
      const result = await this._hass.callWS({
        type: "automation/config",
        entity_id: automation.entityId,
      });
      const config = result?.config ?? result;
      if (config && typeof config === "object") return config;
    } catch (error) {
      /* Ältere Home-Assistant-Version: alten Befehl versuchen */
    }
    if (!automation.id) return null;
    try {
      const result = await this._hass.callWS({ type: `config/automation/config/${automation.id}` });
      const config = result?.config ?? result;
      if (config && typeof config === "object") return config;
    } catch (error) {
      /* nicht abrufbar */
    }
    return null;
  }

  async _load() {
    if (!this._hass || !this._config) return;
    const token = ++this._loadToken;
    this._loading = true;
    this._error = null;
    this._render();

    const automations = this._enabledAutomations();
    let failed = 0;
    const configs = await mapLimit(automations, FETCH_CONCURRENCY, async (automation) => {
      if (CONFIG_CACHE.has(automation.entityId)) return CONFIG_CACHE.get(automation.entityId);
      const config = await this._fetchConfig(automation);
      if (config == null) {
        // Nicht cachen: ein fehlgeschlagener Abruf wird beim nächsten Laden wiederholt
        failed += 1;
        return null;
      }
      CONFIG_CACHE.set(automation.entityId, config);
      return config;
    });

    if (token !== this._loadToken) return;

    this._items = automations.map((automation, i) => {
      const config = configs[i];
      let specs = config == null ? null : SPEC_CACHE.get(automation.entityId);
      if (!specs) {
        specs = buildSpecs(config);
        if (config != null) SPEC_CACHE.set(automation.entityId, specs);
      }
      return { ...automation, specs: specs || [] };
    });

    this._loading = false;
    // Alle Abrufe fehlgeschlagen (z. B. fehlende Rechte) -> sichtbarer Hinweis
    // statt einer stillen leeren Liste.
    this._error = automations.length && failed === automations.length ? this._strings.error : null;
    this._render(true);
  }

  /** Nur Intervall-Trigger (time_pattern) – läuft durchgehend und ist damit immer "bald fällig" */
  _isRecurringOnly(item) {
    return item.specs.length > 0 && item.specs.every((spec) => spec.kind === "pattern");
  }

  _isHidden(item) {
    return (
      this._config.exclude.includes(item.entityId) ||
      (this._config.hide_recurring && this._isRecurringOnly(item))
    );
  }

  /** Ausfallfenster aus den Helfern; null bei fehlenden/alten Werten */
  _missedWindow() {
    const hass = this._hass;
    const cfg = this._config;
    const stop = stateDate(hass?.states?.[cfg.missed_stop_entity]?.state);
    const start = stateDate(hass?.states?.[cfg.missed_start_entity]?.state);
    if (!stop || !start) return null;
    const span = start.getTime() - stop.getTime();
    if (span <= 0 || span > cfg.missed_max_hours * 3600000) return null;
    return {
      stop,
      start,
      sun: {
        next_rising: stateDate(hass?.states?.[cfg.missed_sunrise_entity]?.state),
        next_setting: stateDate(hass?.states?.[cfg.missed_sunset_entity]?.state),
      },
    };
  }

  /** Automationen, deren time-/sun-Trigger im Ausfallfenster lagen und die nicht schon liefen */
  _collectMissed() {
    if (!this._config?.show_missed) return { window: null, rows: [] };
    const win = this._missedWindow();
    if (!win) return { window: null, rows: [] };
    const rows = [];
    for (const item of this._items || []) {
      if (this._isHidden(item) || this._missedDone.has(item.entityId)) continue;
      if (!item.specs.some((spec) => spec.kind !== "pattern")) continue;
      const last = item.lastTriggered ? new Date(item.lastTriggered) : null;
      // Nach dem Stop schon gelaufen (z. B. über einen Zustands-Trigger) -> nicht nachholen
      if (last && last.getTime() >= win.stop.getTime()) continue;
      let latest = null;
      for (const spec of item.specs) {
        for (const at of occurrencesBetween(spec, win.stop, win.start, this._hass, win.sun)) {
          if (!latest || at.getTime() > latest.getTime()) latest = at;
        }
      }
      if (!latest) continue;
      rows.push({ at: latest, name: item.name, entityId: item.entityId });
    }
    rows.sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
    return { window: win, rows };
  }

  async _runAutomation(entityId) {
    if (this._missedDone.has(entityId)) return;
    this._missedDone.add(entityId);
    this._lastRenderSignature = "";
    this._render(true);
    try {
      await this._hass.callService("automation", "trigger", {
        entity_id: entityId,
        skip_condition: true,
      });
    } catch (error) {
      this._missedDone.delete(entityId);
      this._lastRenderSignature = "";
      this._render(true);
    }
  }

  _collectRows(now) {
    const rows = [];
    const seen = new Set();
    for (const item of this._items || []) {
      if (this._isHidden(item)) continue;
      for (const spec of item.specs) {
        const at = resolveSpec(spec, now, this._hass);
        if (!at) continue;
        const diffMs = at.getTime() - now.getTime();
        if (diffMs < 0 || diffMs > this._config.minutes * 60000) continue;
        const key = `${item.entityId}|${at.getTime()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push({
          at,
          diffMs,
          name: item.name,
          entityId: item.entityId,
          kind: spec.kind === "sun" ? "sun" : spec.kind === "pattern" ? "pattern" : "time",
        });
      }
    }
    rows.sort((a, b) => a.diffMs - b.diffMs || a.name.localeCompare(b.name));
    return rows;
  }

  _renderIfChanged(force = false) {
    if (!this._config) return;
    if (this._loading) return;
    const now = new Date();
    const rows = this._collectRows(now);
    const signature = rows.map((r) => `${r.entityId}@${r.at.getTime()}`).join(",");
    if (!force && signature === this._lastRenderSignature) return;
    this._lastRenderSignature = signature;
    this._render(true, now, rows);
  }

  _render(force = false, now = new Date(), rows = null) {
    if (!this.shadowRoot || !this._config) return;
    const t = this._strings;
    const config = this._config;
    const list = rows || (this._items ? this._collectRows(now) : []);
    const visible = list.slice(0, config.max_rows);
    const title = config.title || t.title;
    const planned = (this._items || []).filter(
      (item) => !this._isHidden(item) && item.specs.some((spec) => spec.kind !== "pattern"),
    ).length;

    const missing = Math.max(0, list.length - visible.length);
    const missed = this._items ? this._collectMissed() : { window: null, rows: [] };
    const language = this._hass?.locale?.language || undefined;
    const fmtTime = (date) =>
      date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" });
    const missedRows = missed.rows
      .map(
        (row) => `
            <div class="row missed-row" data-entity="${escapeHtml(row.entityId)}" role="button" tabindex="0">
              <ha-icon class="kind" icon="mdi:alert-outline" title="${escapeHtml(t.missedTitle)}"></ha-icon>
              <span class="name">${escapeHtml(row.name)}</span>
              <span class="time">${escapeHtml(fmtTime(row.at))}</span>
              <button class="run" type="button" data-entity="${escapeHtml(row.entityId)}">${escapeHtml(t.run)}</button>
            </div>`,
      )
      .join("");
    const missedBlock =
      missed.window && missed.rows.length
        ? `<div class="missed">
            <div class="missed-head">
              <ha-icon icon="mdi:history"></ha-icon>
              <span class="missed-title">${escapeHtml(t.missedTitle)} (${missed.rows.length})</span>
              <span class="missed-sub">${escapeHtml(fmt(t.missedSub, { from: fmtTime(missed.window.stop) }))}</span>
              <button class="run-all" type="button">${escapeHtml(t.runAll)}</button>
            </div>
            ${missedRows}
          </div>`
        : "";
    let body;
    if (this._loading) {
      body = `<div class="hint">${escapeHtml(t.loading)}</div>`;
    } else if (this._error) {
      body = `<div class="hint error">${escapeHtml(this._error)}</div>`;
    } else if (!visible.length) {
      body = `<div class="hint">${escapeHtml(fmt(t.empty, { n: config.minutes }))}</div>`;
    } else {
      body = visible
        .map((row) => {
          const minutes = Math.max(0, Math.round(row.diffMs / 60000));
          const relative = minutes < 1 ? t.now : fmt(t.inMin, { n: minutes });
          const time = row.at.toLocaleTimeString(this._hass?.locale?.language || undefined, {
            hour: "2-digit",
            minute: "2-digit",
          });
          const icon =
            row.kind === "sun" ? "mdi:weather-sunset" : row.kind === "pattern" ? "mdi:repeat" : "mdi:clock-outline";
          const label =
            row.kind === "sun" ? t.kindSun : row.kind === "pattern" ? t.kindPattern : t.kindTime;
          const soon = row.diffMs <= config.warn_minutes * 60000;
          return `
            <div class="row${soon ? " soon" : ""}" data-entity="${escapeHtml(row.entityId)}" role="button" tabindex="0">
              <ha-icon class="kind" icon="${icon}" title="${escapeHtml(label)}"></ha-icon>
              <span class="name">${escapeHtml(row.name)}</span>
              <span class="time">${escapeHtml(time)}</span>
              <span class="relative">${escapeHtml(relative)}</span>
            </div>`;
        })
        .join("");
    }
    if (missing > 0) {
      body += `<div class="hint more">${escapeHtml(fmt(t.more, { n: missing }))}</div>`;
    }

    const footer =
      config.show_footer && this._items
        ? `<div class="footer">${escapeHtml(
            fmt(t.footer, { checked: this._items.length, planned }),
          )}</div>`
        : "";

    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        ha-card { padding: 4px 0 0; }
        .header {
          display: flex; align-items: baseline; gap: 8px;
          padding: 12px 16px 4px; font-size: 1.1rem; font-weight: 500;
          color: var(--primary-text-color);
        }
        .header .window {
          margin-left: auto; font-size: 0.8rem; font-weight: 400;
          color: var(--secondary-text-color);
        }
        .rows { display: flex; flex-direction: column; padding: 4px 0; }
        .row {
          display: grid; grid-template-columns: 24px 1fr auto auto;
          align-items: center; gap: 10px;
          padding: 8px 16px; cursor: pointer;
          border-left: 3px solid transparent;
        }
        .row:hover, .row:focus-visible {
          background: var(--secondary-background-color, rgba(0,0,0,.04)); outline: none;
        }
        .row.soon { border-left-color: var(--warning-color, #ff9800); }
        .row .kind { --mdc-icon-size: 20px; color: var(--secondary-text-color); }
        .row .name {
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          color: var(--primary-text-color); font-size: 0.95rem;
        }
        .row .time {
          color: var(--secondary-text-color); font-size: 0.85rem;
          font-variant-numeric: tabular-nums;
        }
        .row .relative {
          min-width: 68px; text-align: right; font-size: 0.85rem; font-weight: 500;
          color: var(--primary-color);
          font-variant-numeric: tabular-nums;
        }
        .row.soon .relative { color: var(--warning-color, #ff9800); }
        .missed { border-bottom: 1px solid var(--divider-color, rgba(0,0,0,.12)); padding: 4px 0 6px; }
        .missed-head {
          display: flex; align-items: center; gap: 8px; padding: 8px 16px 2px;
          color: var(--warning-color, #ff9800); font-size: 0.9rem; font-weight: 500;
        }
        .missed-head ha-icon { --mdc-icon-size: 18px; }
        .missed-title { flex: 1; }
        .missed-sub { color: var(--secondary-text-color); font-weight: 400; font-size: 0.8rem; }
        .run-all, .run {
          border: 1px solid var(--divider-color, rgba(0,0,0,.2)); background: none;
          color: var(--primary-color); border-radius: 6px; font: inherit; font-size: 0.8rem;
          padding: 4px 10px; cursor: pointer;
        }
        .run-all:hover, .run:hover { background: var(--secondary-background-color, rgba(0,0,0,.04)); }
        .missed-row { border-left-color: var(--warning-color, #ff9800); }
        .hint { padding: 12px 16px 16px; color: var(--secondary-text-color); font-size: 0.9rem; }
        .hint.more { padding: 0 16px 12px; font-size: 0.8rem; }
        .hint.error { color: var(--error-color, #db4437); }
        .footer {
          padding: 0 16px 10px; color: var(--secondary-text-color); font-size: 0.75rem;
        }
      </style>
      <ha-card>
        <div class="header">
          <span>${escapeHtml(title)}</span>
          <span class="window">${escapeHtml(fmt(t.window, { n: config.minutes }))}</span>
        </div>
        <div class="rows">${missedBlock}${body}</div>
        ${footer}
      </ha-card>
    `;

    this.shadowRoot.querySelectorAll(".row").forEach((row) => {
      const open = () => {
        this.dispatchEvent(
          new CustomEvent("hass-more-info", {
            bubbles: true,
            composed: true,
            detail: { entityId: row.dataset.entity },
          }),
        );
      };
      row.addEventListener("click", (event) => {
        if (event.target.closest("button")) return;
        open();
      });
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
    });

    this.shadowRoot.querySelectorAll(".missed .run").forEach((button) => {
      button.addEventListener("click", (event) => {
        event.stopPropagation();
        this._runAutomation(button.dataset.entity);
      });
    });
    const runAll = this.shadowRoot.querySelector(".run-all");
    if (runAll) {
      runAll.addEventListener("click", (event) => {
        event.stopPropagation();
        for (const row of missed.rows) this._runAutomation(row.entityId);
      });
    }
  }
}

/**
 * Grafischer Editor für die Karte (Dashboard-Editor → Karte bearbeiten).
 * Nutzt ha-form, damit Optik und Verhalten wie bei den eingebauten Karten sind.
 */
class UpcomingAutomationsCardEditor extends HTMLElement {
  constructor() {
    super();
    this._config = {};
    this._hass = null;
    this._form = null;
  }

  setConfig(config) {
    this._config = {
      minutes: 30,
      max_rows: 5,
      warn_minutes: 5,
      hide_recurring: true,
      show_missed: true,
      missed_max_hours: 6,
      show_footer: true,
      ...(config || {}),
    };
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    if (this._form) this._form.hass = hass;
  }

  get _labels() {
    const lang = String(this._hass?.locale?.language || this._hass?.language || "en").toLowerCase();
    return lang.startsWith("de")
      ? {
          minutes: "Zeitfenster (Minuten)",
          max_rows: "Maximale Zeilen",
          warn_minutes: "Hervorheben ab (Minuten)",
          hide_recurring: "Intervall-Automationen ausblenden",
          show_missed: "Verpasste Automationen anzeigen",
          missed_max_hours: "Maximale Ausfallzeit (Stunden)",
          show_footer: "Fußzeile anzeigen",
          title: "Titel (optional)",
          exclude: "Automationen ausblenden",
          helpHide:
            "Automationen, die nur im festen Intervall laufen (z. B. alle 5 Minuten), erscheinen dann nicht.",
          helpMissed:
            "Zeigt nach einem Neustart die Automationen, die während der Ausfallzeit fällig waren, mit Ausführen-Button.",
          helpExclude: "Diese Automationen werden nie angezeigt.",
        }
      : {
          minutes: "Window (minutes)",
          max_rows: "Maximum rows",
          warn_minutes: "Highlight from (minutes)",
          hide_recurring: "Hide interval automations",
          show_missed: "Show missed automations",
          missed_max_hours: "Maximum downtime (hours)",
          show_footer: "Show footer",
          title: "Title (optional)",
          exclude: "Hide automations",
          helpHide: "Automations that only run on a fixed interval (e.g. every 5 minutes) are left out.",
          helpMissed: "After a restart, shows the automations that were due during the downtime, with a run button.",
          helpExclude: "These automations are never shown.",
        };
  }

  get _schema() {
    return [
      { name: "minutes", selector: { number: { min: 1, max: 1440, mode: "box", unit_of_measurement: "min" } } },
      { name: "max_rows", selector: { number: { min: 1, max: 50, mode: "box" } } },
      {
        name: "warn_minutes",
        selector: { number: { min: 0, max: 120, mode: "box", unit_of_measurement: "min" } },
      },
      { name: "hide_recurring", selector: { boolean: {} } },
      { name: "show_missed", selector: { boolean: {} } },
      {
        name: "missed_max_hours",
        selector: { number: { min: 1, max: 48, mode: "box", unit_of_measurement: "h" } },
      },
      { name: "show_footer", selector: { boolean: {} } },
      { name: "title", selector: { text: {} } },
      { name: "exclude", selector: { entity: { multiple: true, domain: "automation" } } },
    ];
  }

  _render() {
    if (!this._form) {
      this._form = document.createElement("ha-form");
      this._form.addEventListener("value-changed", (event) => {
        event.stopPropagation();
        const config = {
          minutes: 30,
          max_rows: 5,
          warn_minutes: 5,
          hide_recurring: true,
          show_missed: true,
          missed_max_hours: 6,
          show_footer: true,
          ...this._config,
          ...(event.detail?.value || {}),
        };
        if (config.minutes === "" || config.minutes == null) config.minutes = 30;
        for (const key of ["title", "max_rows", "warn_minutes", "exclude"]) {
          if (config[key] === "" || config[key] == null || (Array.isArray(config[key]) && !config[key].length)) {
            delete config[key];
          }
        }
        this._config = config;
        this.dispatchEvent(
          new CustomEvent("config-changed", { detail: { config }, bubbles: true, composed: true }),
        );
      });
      this.appendChild(this._form);
    }
    this._form.hass = this._hass;
    this._form.computeLabel = (schema) => this._labels[schema.name] || schema.name;
    this._form.computeHelper = (schema) =>
      ({
        hide_recurring: this._labels.helpHide,
        show_missed: this._labels.helpMissed,
        exclude: this._labels.helpExclude,
      })[schema.name];
    this._form.schema = this._schema;
    this._form.data = this._config;
  }
}

if (!customElements.get(EDITOR_TAG)) customElements.define(EDITOR_TAG, UpcomingAutomationsCardEditor);
if (!customElements.get(CARD_TAG)) customElements.define(CARD_TAG, UpcomingAutomationsCard);

window.customCards = window.customCards || [];
if (!window.customCards.some((card) => card.type === CARD_TAG)) {
  window.customCards.push({
    type: CARD_TAG,
    name: "Upcoming Automations",
    description:
      "Zeigt Automationen mit Zeit-, Sonnen- oder Intervall-Trigger, die in den nächsten Minuten fällig werden.",
    preview: true,
  });
}

console.info(`%c ${CARD_TAG} %c v${CARD_VERSION} `, "background:#03a9f4;color:#fff;border-radius:3px 0 0 3px", "background:#333;color:#fff;border-radius:0 3px 3px 0");
