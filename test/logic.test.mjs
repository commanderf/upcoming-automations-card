/**
 * Logik-Tests für upcoming-automations-card.
 *
 * Die Karte ist eine einzelne Datei ohne Build-Schritt, damit sie direkt als
 * Lovelace-Ressource geladen werden kann. Für die Tests wird der Quelltext in
 * einer VM mit minimalen DOM-Stubs ausgeführt und die reinen Funktionen
 * anschließend aus dem Kontext geholt.
 *
 *   node test/logic.test.mjs
 */

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
// Im Entwicklungs-Repo liegt die Datei unter src/, im oeffentlichen Repo im Root.
const sourcePath = [
  join(here, "..", "src", "upcoming-automations-card.js"),
  join(here, "..", "upcoming-automations-card.js"),
].find((candidate) => existsSync(candidate));
const source = readFileSync(sourcePath, "utf8");

const context = vm.createContext({
  console,
  HTMLElement: class {
    attachShadow() {
      this.shadowRoot = { innerHTML: "", querySelectorAll: () => [], querySelector: () => null };
      return this.shadowRoot;
    }
  },
  customElements: { get: () => undefined, define: () => {} },
  window: {},
  setInterval: () => 0,
  clearInterval: () => {},
});

vm.runInContext(source, context, { filename: "upcoming-automations-card.js" });
vm.runInContext(
  `globalThis.__t = { parseClock, parseOffset, nextDaily, nextFromValue, nextPattern, matchesField, buildSpecs, resolveSpec, stateDate, dailyOccurrences, occurrencesBetween, Card: UpcomingAutomationsCard };`,
  context,
);
const t = context.__t;

let failures = 0;
function check(name, condition, detail = "") {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const at = (h, m = 0, s = 0) => {
  const d = new Date(2026, 11, 8, h, m, s, 0); // 08.12.2026, lokale Zeit
  return d;
};

console.log("parseClock");
check("21:00", JSON.stringify(t.parseClock("21:00")) === JSON.stringify({ h: 21, m: 0, s: 0 }));
check("05:45:30", JSON.stringify(t.parseClock("05:45:30")) === JSON.stringify({ h: 5, m: 45, s: 30 }));
check("Unsinn", t.parseClock("morgen") === null);
check("25:00 ungültig", t.parseClock("25:00") === null);

console.log("parseOffset");
check("+00:20:00", t.parseOffset("+00:20:00") === 1200000);
check("-00:30:00", t.parseOffset("-00:30:00") === -1800000);
check("00:15:00 ohne Vorzeichen", t.parseOffset("00:15:00") === 900000);
check("1200 Sekunden", t.parseOffset(1200) === 1200000);
check("null", t.parseOffset(null) === 0);

console.log("nextDaily");
{
  const next = t.nextDaily({ h: 21, m: 0, s: 0 }, at(20, 0));
  check("heute 21:00", next.getDate() === 8 && next.getHours() === 21);
  const none = t.nextDaily({ h: 21, m: 0, s: 0 }, at(21, 0));
  check("exakt jetzt -> morgen", none.getDate() === 9);
  const later = t.nextDaily({ h: 6, m: 30, s: 0 }, at(23, 0));
  check("nachts -> morgen früh", later.getDate() === 9 && later.getHours() === 6);
}

console.log("nextDaily mit Wochentagen");
{
  // 08.12.2026 ist ein Dienstag
  const dienstagAbends = t.nextDaily({ h: 7, m: 0, s: 0 }, at(6, 0), ["mon", "wed", "fri"]);
  check("Dienstag, Trigger nur Mo/Mi/Fr -> Mittwoch", dienstagAbends.getDate() === 9, dienstagAbends.toString());
  const montag = t.nextDaily({ h: 7, m: 0, s: 0 }, at(6, 0), ["mon"]);
  check("nächster Montag", montag.getDay() === 1 && montag.getDate() === 14);
  const ohne = t.nextDaily({ h: 7, m: 0, s: 0 }, at(6, 0), null);
  check("ohne Wochentage -> heute", ohne.getDate() === 8);
}

console.log("nextFromValue");
{
  const hass = { states: { "input_datetime.aufwachzeit": { state: "05:45:00" } } };
  const next = t.nextFromValue("input_datetime.aufwachzeit", at(4, 0), hass);
  check("input_datetime als Referenz", next !== null && next.getHours() === 5 && next.getMinutes() === 45);
  const unknownEntity = t.nextFromValue("input_datetime.fehlt", at(4, 0), hass);
  check("fehlende Entity -> null", unknownEntity === null);

  const dateTime = t.nextFromValue("2026-12-08 21:30:00", at(20, 0), hass);
  check("ISO-Datum in der Zukunft", dateTime !== null && dateTime.getHours() === 21);
  const past = t.nextFromValue("2026-12-01 21:30:00", at(20, 0), hass);
  check("ISO-Datum in der Vergangenheit -> null", past === null);
}

console.log("nextPattern");
{
  const every5 = t.nextPattern({ minutes: "/5" }, at(21, 2));
  check("alle 5 Minuten", every5.getMinutes() === 5);
  const fixedMinute = t.nextPattern({ minutes: 30 }, at(21, 10));
  check("Minute 30", fixedMinute.getMinutes() === 30);
  const hourly = t.nextPattern({ minutes: 0 }, at(21, 10));
  check("stündlich", hourly.getHours() === 22 && hourly.getMinutes() === 0);
  const empty = t.nextPattern({}, at(21, 10));
  check("ohne Felder -> null", empty === null);
  check("matchesField /10 = 20", t.matchesField(20, "/10") === true);
  check("matchesField /10 = 25", t.matchesField(25, "/10") === false);
  check("matchesField Liste", t.matchesField(10, "5,10") === true);
}

console.log("buildSpecs");
{
  const specs = t.buildSpecs({
    triggers: [
      { trigger: "time", at: "21:00:00" },
      { trigger: "sun", event: "sunset", offset: "+00:20:00" },
      { trigger: "time_pattern", minutes: "/5" },
      { trigger: "state", entity_id: "binary_sensor.x", to: "on" },
      { platform: "time", at: "05:45:00" },
    ],
  });
  check("vier auswertbare Trigger", specs.length === 4, JSON.stringify(specs));
  check("Legacy platform: time erkannt", specs.some((s) => s.kind === "time" && s.value === "05:45:00"));

  const disabled = t.buildSpecs({
    triggers: [
      { trigger: "time", at: "22:30:00", enabled: false },
      { trigger: "device", device_id: "x", type: "closed" },
    ],
  });
  check("deaktivierter Trigger wird ignoriert", disabled.length === 0);

  const weekdaySpec = t.buildSpecs({
    triggers: [{ trigger: "time", at: "07:00:00", weekday: ["mon", "wed", "fri"] }],
  });
  check("weekday übernommen", JSON.stringify(weekdaySpec[0].weekday) === JSON.stringify(["mon", "wed", "fri"]));

  const blueprint = t.buildSpecs({ use_blueprint: { path: "x.yaml", input: {} } });
  check("Blueprint -> keine Specs", blueprint.length === 0);

  const legacy = t.buildSpecs({ trigger: [{ platform: "time", at: "07:00:00" }] });
  check("Legacy trigger-Key", legacy.length === 1);
}

console.log("resolveSpec / sun");
{
  const now = at(20, 0);
  const sunsetIso = new Date(now.getTime() + 10 * 60000).toISOString();
  const hass = { states: { "sun.sun": { attributes: { next_setting: sunsetIso, next_rising: sunsetIso } } } };

  const plus20 = t.resolveSpec({ kind: "sun", attribute: "next_setting", offsetMs: 20 * 60000 }, now, hass);
  check("sunset +20", plus20.getTime() === now.getTime() + 30 * 60000);

  const minus30 = t.resolveSpec({ kind: "sun", attribute: "next_setting", offsetMs: -30 * 60000 }, now, hass);
  check("sunset -30 in Vergangenheit -> +24h", minus30.getTime() === now.getTime() + 10 * 60000 - 30 * 60000 + 86400000);

  const rising = t.resolveSpec({ kind: "sun", attribute: "next_rising", offsetMs: 0 }, now, hass);
  check("sunrise ohne Offset", rising.getTime() === now.getTime() + 10 * 60000);

  const noSun = t.resolveSpec({ kind: "sun", attribute: "next_setting", offsetMs: 0 }, now, { states: {} });
  check("ohne sun.sun -> null", noSun === null);
}

console.log("resolveSpec / time");
{
  const now = at(20, 0);
  const result = t.resolveSpec({ kind: "time", value: "21:00:00" }, now, { states: {} });
  check("time 21:00", result.getHours() === 21);
}

console.log("Config-Abruf (Befehlsversionen)");
{
  const automation = { entityId: "automation.x", id: "42" };

  // HA 2026.12+: automation/config + entity_id, Antwort { config: … }
  const cardNew = new t.Card();
  const calls = [];
  cardNew._hass = {
    callWS: async (msg) => {
      calls.push(msg);
      return { config: { triggers: [{ trigger: "time", at: "07:00:00" }] } };
    },
  };
  const cfgNew = await cardNew._fetchConfig(automation);
  check(
    "neuer Befehl automation/config mit entity_id",
    calls.length === 1 && calls[0].type === "automation/config" && calls[0].entity_id === "automation.x",
    JSON.stringify(calls),
  );
  check("Antwort {config} entpackt", Array.isArray(cfgNew?.triggers) && cfgNew.triggers.length === 1);

  // Ältere HA-Version: neuer Befehl unbekannt -> Rückfall auf config/automation/config/<id>
  const cardOld = new t.Card();
  const oldCalls = [];
  cardOld._hass = {
    callWS: async (msg) => {
      oldCalls.push(msg);
      if (msg.type === "automation/config") throw new Error("Unknown command.");
      return { triggers: [{ trigger: "time", at: "08:00:00" }] };
    },
  };
  const cfgOld = await cardOld._fetchConfig(automation);
  check(
    "Rückfall auf config/automation/config/<id>",
    oldCalls.length === 2 && oldCalls[1].type === "config/automation/config/42",
    JSON.stringify(oldCalls),
  );
  check("alter Befehl liefert Config", Array.isArray(cfgOld?.triggers));

  // Weder Entity ohne id noch ohne callWS darf werfen
  const cardBare = new t.Card();
  cardBare._hass = { callWS: async () => { throw new Error("Unknown command."); } };
  check("ohne id -> null", (await cardBare._fetchConfig({ entityId: "automation.y", id: null })) === null);
  const cardNone = new t.Card();
  cardNone._hass = {};
  check("ohne callWS -> null", (await cardNone._fetchConfig(automation)) === null);
}

console.log("Iteration / Fensterfilter (Integrationstest der Karte)");
{
  const card = new t.Card();
  // hass minimal nachbauen
  const states = {
    "automation.a": {
      state: "on",
      attributes: { id: "1", friendly_name: "Rollos abends" },
    },
    "automation.b": {
      state: "off",
      attributes: { id: "2", friendly_name: "Aus, wird ignoriert" },
    },
    "automation.c": {
      state: "on",
      attributes: { id: "3", friendly_name: "Zustandsautomation" },
    },
  };
  const now = new Date();
  const soon = new Date(now.getTime() + 10 * 60000);
  const configs = {
    1: { triggers: [{ trigger: "time", at: `${String(soon.getHours()).padStart(2, "0")}:${String(soon.getMinutes()).padStart(2, "0")}:00` }] },
    2: { triggers: [{ trigger: "time", at: "23:59:00" }] },
    3: { triggers: [{ trigger: "state", entity_id: "binary_sensor.x" }] },
  };
  const entityToId = { "automation.a": 1, "automation.b": 2, "automation.c": 3, "automation.d": 4 };
  card._hass = {
    locale: { language: "de" },
    states: { ...states, "sun.sun": { attributes: {} } },
    callWS: async ({ type, entity_id }) => {
      if (type !== "automation/config") throw new Error("Unknown command.");
      const id = entityToId[entity_id];
      if (!configs[id]) throw new Error("kein Config");
      return { config: configs[id] };
    },
  };
  card.setConfig({ minutes: 30 });
  // _load asynchron starten und abwarten
  await card._load();
  const rows = card._collectRows(new Date());
  check("nur aktive Zeit-Automation im Fenster", rows.length === 1 && rows[0].entityId === "automation.a", JSON.stringify(rows));
  const all = new Date();
  card.setConfig({ minutes: 30 });
  const lateRows = card._collectRows(new Date(all.getTime() + 24 * 3600000));
  check("Zustandsautomation taucht nie auf", lateRows.every((r) => r.entityId !== "automation.c"));

  // Kürzung des Fensters darf nichts verschweigen: Hinweis "+N weitere"
  card._hass.states["automation.d"] = {
    state: "on",
    attributes: { id: "4", friendly_name: "Zweite Zeit-Automation" },
  };
  const soon2 = new Date(Date.now() + 12 * 60000);
  configs[4] = {
    triggers: [
      {
        trigger: "time",
        at: `${String(soon2.getHours()).padStart(2, "0")}:${String(soon2.getMinutes()).padStart(2, "0")}:00`,
      },
    ],
  };
  card.setConfig({ minutes: 30, max_rows: 1 });
  await card._load();
  const shrunk = card._collectRows(new Date());
  card._render(true);
  check("zwei Zeilen im Fenster", shrunk.length === 2, JSON.stringify(shrunk.map((r) => r.entityId)));
  check(
    "abgeschnittene Zeilen werden angekündigt",
    card.shadowRoot.innerHTML.includes("weitere"),
    card.shadowRoot.innerHTML.slice(0, 200),
  );
}

console.log("Intervall-Automationen (hide_recurring)");
{
  const patternOnly = t.buildSpecs({ triggers: [{ trigger: "time_pattern", minutes: "/5" }] });
  const card = new t.Card();
  card.setConfig({ minutes: 30 });
  card._hass = { locale: { language: "de" }, states: {} };
  card._items = [{ entityId: "automation.anker", name: "Solar: Anker", specs: patternOnly }];
  check("nur Intervall -> standardmäßig ausgeblendet", card._collectRows(new Date()).length === 0);

  card.setConfig({ minutes: 30, hide_recurring: false });
  card._hass = { locale: { language: "de" }, states: {} };
  card._items = [{ entityId: "automation.anker", name: "Solar: Anker", specs: patternOnly }];
  const visible = card._collectRows(new Date());
  check("hide_recurring: false -> sichtbar", visible.length === 1 && visible[0].kind === "pattern", JSON.stringify(visible));

  const mixed = t.buildSpecs({
    triggers: [
      { trigger: "time_pattern", minutes: "/5" },
      { trigger: "time", at: "23:59:00" },
    ],
  });
  const mixedCard = new t.Card();
  mixedCard.setConfig({ minutes: 1440 });
  mixedCard._hass = { locale: { language: "de" }, states: {} };
  mixedCard._items = [{ entityId: "automation.mix", name: "Gemischt", specs: mixed }];
  check("Intervall + Zeit bleibt sichtbar", mixedCard._collectRows(new Date()).length >= 1);
}

console.log("Verpasste Automationen (show_missed)");
{
  const stop = new Date(2026, 11, 10, 20, 0, 0);
  const start = new Date(2026, 11, 10, 22, 30, 0);
  const specs = t.buildSpecs({ triggers: [{ trigger: "time", at: "21:00:00" }] });
  const inside = t.occurrencesBetween(specs[0], stop, start, { states: {} });
  check("21:00 im Ausfallfenster", inside.length === 1 && inside[0].getHours() === 21, JSON.stringify(inside));
  const outside = t.occurrencesBetween(specs[0], new Date(2026, 11, 10, 22, 0), start, { states: {} });
  check("21:00 außerhalb", outside.length === 0);

  const sunSpec = t.buildSpecs({ triggers: [{ trigger: "sun", event: "sunset", offset: "-00:10:00" }] })[0];
  const sunset = new Date(2026, 11, 10, 21, 0, 0);
  const sunRows = t.occurrencesBetween(sunSpec, stop, start, { states: {} }, { next_setting: sunset });
  check("Sonnenuntergang -10 im Fenster", sunRows.length === 1 && sunRows[0].getMinutes() === 50);

  const card = new t.Card();
  card.setConfig({ minutes: 30 });
  card._hass = {
    states: {
      "input_datetime.ha_letzter_stopp": { state: "2026-12-10 20:00:00" },
      "input_datetime.ha_letzter_start": { state: "2026-12-10 22:30:00" },
      "input_datetime.sonnenaufgang_beim_stopp": { state: "2026-12-11 07:30:00" },
      "input_datetime.sonnenuntergang_beim_stopp": { state: "2026-12-10 21:00:00" },
    },
  };
  card._items = [{ entityId: "automation.a", name: "A", lastTriggered: null, specs }];
  const miss = card._collectMissed();
  check("verpasster Lauf erkannt", miss.rows.length === 1 && miss.rows[0].at.getHours() === 21, JSON.stringify(miss.rows));
  check("Ausfallfenster erkannt", Boolean(miss.window) && miss.window.stop.getHours() === 20);

  card._items = [{ entityId: "automation.b", name: "B", lastTriggered: null, specs: [sunSpec] }];
  check("Sonnen-Trigger nachholbar", card._collectMissed().rows.length === 1);

  card._items = [
    { entityId: "automation.c", name: "C", lastTriggered: "2026-12-10T22:05:00+01:00", specs },
  ];
  check("nach Stop gelaufen -> ignoriert", card._collectMissed().rows.length === 0);

  const fresh = new t.Card();
  fresh.setConfig({ minutes: 30, show_missed: false });
  fresh._hass = card._hass;
  fresh._items = [{ entityId: "automation.d", name: "D", lastTriggered: null, specs }];
  check("show_missed: false -> nichts", fresh._collectMissed().rows.length === 0);

  const long = new t.Card();
  long.setConfig({ minutes: 30 });
  long._hass = {
    states: {
      "input_datetime.ha_letzter_stopp": { state: "2026-12-10 08:00:00" },
      "input_datetime.ha_letzter_start": { state: "2026-12-10 22:30:00" },
    },
  };
  long._items = [{ entityId: "automation.e", name: "E", lastTriggered: null, specs }];
  check("Fenster über 6 h -> ignoriert", long._collectMissed().rows.length === 0);
}

console.log("");
if (failures) {
  console.log(`${failures} Test(s) fehlgeschlagen`);
  process.exit(1);
}
console.log("Alle Tests bestanden");
