'use strict';

// Die Umrechnungen aus device.js. Jeder Fall hier stammt aus einem echten
// Fehler oder aus einer Eigenheit des Reglers, nicht aus dem Lehrbuch.

const { test } = require('node:test');
const assert = require('node:assert');
const { extractMethod, extractConst } = require('./helpers');
const {
  coolingCounterState, coolingCounterRunning, mixerCanCool, mixerPresent, solarReading, solarStorageEvidence,
} = require('../lib/luxtronik-codes');

const dev = {
  ...extractMethod('_n'),
  ...extractMethod('_int'),
  ...extractMethod('_hours'),
  ...extractMethod('_scaled'),
  ...extractMethod('_temp'),
  ...extractMethod('_energyMetered'),
};

test('_showOrClear leert eine Kachel, statt den letzten Wert stehen zu lassen', async () => {
  // Ein Platzhalter (75 °C Warmwasser ohne Warmwasser) oder ein Unsinnsfehler
  // stand schon auf der Kachel. _setIfValid() überspringt null — ohne Leeren
  // bliebe der falsche Wert für immer stehen.
  const { _showOrClear } = extractMethod('_showOrClear');
  const make = (current) => {
    const calls = [];
    return {
      calls,
      hasCapability: () => true,
      getCapabilityValue: () => current,
      setCapabilityValue: (cap, value) => { calls.push(['set', cap, value]); return Promise.resolve(); },
      _setIfValid: (cap, value) => { calls.push(['valid', cap, value]); return Promise.resolve(); },
      error: () => {},
      _showOrClear,
    };
  };
  let dev = make(75);
  await dev._showOrClear('measure_temp_hotwater', null);
  assert.deepStrictEqual(dev.calls, [['set', 'measure_temp_hotwater', null]]);
  dev = make(null);
  await dev._showOrClear('measure_temp_hotwater', null);
  assert.deepStrictEqual(dev.calls, [], 'schon leer: nichts schreiben');
  dev = make(75);
  await dev._showOrClear('measure_temp_hotwater', 47.7);
  assert.deepStrictEqual(dev.calls, [['valid', 'measure_temp_hotwater', 47.7]]);
});

test('Protokolle und Warmwasser gehen nur geprüft auf die Kacheln', () => {
  // Die Prüfungen nützen nur, wenn _processData sie auch benutzt: Fehler- und
  // Abschaltprotokoll über plausibleLogEntries(), die Warmwasser-Temperatur
  // über _hotWaterTemp(), das den Platzhalter einer Heizanlage herausnimmt.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const src = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8');
  assert.doesNotMatch(src, /newestEntry\(v\.(?:errors|switch_off)\)/);
  assert.doesNotMatch(src, /v\.errors\.map\(/);
  assert.strictEqual((src.match(/v\.temperature_hot_water\b/g) || []).length, 1, 'Warmwasser-Temperatur ausserhalb von _hotWaterTemp() gelesen');
  assert.match(String(extractMethod('_hotWaterTemp')._hotWaterTemp), /v\.temperature_hot_water\b/);
});

test('der Heizungs-Thermostat zeigt als Ist-Wert die Vorlauftemperatur', () => {
  // Titel, README und Einstellungsseite versprachen es seit 2.0.14, gesetzt
  // wurde der Wert nie: Der Thermostat zeigte als Ist-Wert nichts.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const src = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8');
  assert.strictEqual((src.match(/v\.temperature_supply\b/g) || []).length, 1, 'Vorlauftemperatur an zwei Stellen gelesen');
  assert.match(src, /const flowTemp = this\._n\(v\.temperature_supply\);/);
  assert.match(src, /_setIfValid\('measure_temp_flow',\s*flowTemp\)/);
  assert.match(src, /_setIfValid\('measure_temperature\.heating',\s*flowTemp\)/);
  // Kein zweiter Insights-Verlauf und kein zweites Flow-Token neben der
  // Kachel Vorlauftemperatur.
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  const options = app.drivers[0].capabilitiesOptions['measure_temperature.heating'];
  assert.strictEqual(options.title.en, 'Flow Temperature');
  assert.strictEqual(options.preventInsights, true);
  assert.strictEqual(options.preventTag, true);
});

test('Timeline-Status und Warmwasserstatus gibt es in allen vier Sprachen', () => {
  // Auf einer französischen Homey stand in der Timeline "State: heating", der
  // interne Name: Die Tabelle hatte kein Französisch und fiel auf den Namen
  // zurück statt auf Englisch.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const src = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8').replace(/\r\n/g, '\n');
  const table = (name) => {
    const start = src.indexOf(`const ${name} = {`);
    // eslint-disable-next-line no-new-func
    return new Function(`return ${src.slice(start + `const ${name} = `.length, src.indexOf('\n};', start) + 2)};`)();
  };
  const missing = [];
  const tables = { STATE_TIMELINE_LABELS: table('STATE_TIMELINE_LABELS'), HOTWATER_STATES: require('../lib/luxtronik-codes').HOTWATER_STATES };
  for (const [name, entries] of Object.entries(tables)) {
    for (const [key, entry] of Object.entries(entries)) {
      for (const lang of ['en', 'de', 'nl', 'fr']) if (!entry[lang]) missing.push(`${name}.${key} ${lang}`);
    }
  }
  assert.deepStrictEqual(missing, []);
  assert.match(src, /labels\[this\.homey\.i18n\.getLanguage\(\)\] \|\| labels\.en \|\| stateSlug/, 'Rückfall auf Englisch');
});

test('Kachel und Auslöser zeigen den Fehler übersetzt, mit Hinweis als eigenem Token', () => {
  // Vorher kam der deutsche Text der Bibliothek auf die Kachel, auch auf
  // Niederländisch, und das Token des Auslösers war die ganze Liste als JSON.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const src = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8');
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'app.json'), 'utf8'));
  assert.doesNotMatch(src, /lastError\.message/);
  assert.doesNotMatch(src, /JSON\.stringify\(e\)/);
  assert.match(src, /errorText\(lastError\.code, /, 'Kachel');
  const tokens = app.flow.triggers.find((t) => t.id === 'error_occurred').tokens.map((t) => t.name);
  assert.deepStrictEqual(tokens, ['error', 'hint']);
  // Der Auslöser kommt nur aus _reportNewErrors(), mit Text und Hinweis des Eintrags.
  const { _reportNewErrors } = extractMethod('_reportNewErrors');
  assert.strictEqual((src.match(/_triggerErrorOccurred\.trigger\(/g) || []).length, 1, 'Auslöser ausserhalb von _reportNewErrors()');
  assert.match(String(_reportNewErrors), /_triggerErrorOccurred\.trigger\(this, \{ error, hint \}\)/);
  assert.match(String(_reportNewErrors), /errorText\(entry\.code, lang\)/);
  assert.match(String(_reportNewErrors), /errorHint\(entry\.code, lang\)/);
});

test('„Kühlen“ kommt vom Kühlzähler, nicht von der Freigabe', () => {
  // Auf einem LWD90V stand FreigabKuehl dauerhaft auf 1, ohne eine einzige
  // Kühlstunde, und Status und Heizungsstatus zeigten beim Heizen „Koelen“.
  // Die Freigabe entscheidet nur noch, ob die Kühl-Kacheln erscheinen.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const code = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\/.*$/gm, '');
  const uses = code.split('\n').filter((line) => line.includes('FreigabKuehl'));
  assert.strictEqual(uses.length, 1, uses.join('\n'));
  assert.match(uses[0], /_hardwarePresent\('cooling'/, 'nur als Nachweis für die Kühl-Kacheln');
  assert.match(code, /coolingRuns && stateSlug === 'heating' && rawState === 0/, 'Status');
  assert.match(code, /coolingRuns && code === 0/, 'Heizungsstatus');
});

test('Status, Heizungsstatus und Leistung lesen denselben Zustandscode', () => {
  // Statuszeile 3 allein reicht nicht, siehe effectiveStateCode(). Alles, was
  // am Zustand hängt, muss den ergänzten Code nehmen, nicht v.heatpump_state3.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const code = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\/.*$/gm, '');
  assert.match(code, /const rawState\s+= effectiveStateCode\(v\.heatpump_state3, v\.WP_BZ_akt\);/);
  assert.match(code, /HEATPUMP_STATE_MAP\[rawState\]/, 'Status und damit die Leistung');
  assert.match(code, /const code = rawState;/, 'Heizungsstatus');
  assert.deepStrictEqual(code.match(/v\.heatpump_state3/g), ['v.heatpump_state3'], 'nirgends sonst direkt');
});

test('Statuswechsel in der Timeline lassen sich abschalten, der Auslöser nicht', () => {
  // Forum, Ronald: Die Statuswechsel füllten die Timeline. Abgeschaltet wird
  // nur die Meldung; der Auslöser feuert weiter. Geräte von vor der
  // Einstellung haben den Wert nicht und behalten die Meldungen.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const code = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\/.*$/gm, '');
  const start = code.indexOf('if (stateSlug !== this._lastState) {');
  const block = code.slice(start, code.indexOf('this._lastState = stateSlug;', start));
  assert.match(block, /_triggerStateChanged\.trigger\(/);
  assert.ok(block.indexOf('_triggerStateChanged') < block.indexOf('timeline_state_changes'), 'Auslöser vor der Abfrage');
  assert.match(block, /if \(this\.getSetting\('timeline_state_changes'\) !== false\) \{\s*await this\._notify\(this\._tl\(`🔄 Betriebsart/);
  // Nur diese eine Meldung hängt an der Einstellung.
  assert.strictEqual(code.match(/timeline_state_changes/g).length, 1);
  const drv = require('../drivers/luxtronik-heatpump/driver.compose.json');
  const setting = drv.settings.flatMap((g) => g.children || [g]).find((s) => s.id === 'timeline_state_changes');
  assert.strictEqual(setting && setting.value, true, 'standardmässig an');
});

test('Leistungssensor und Energiezähler rechnen mit dem Verdichterzustand', () => {
  // Der Status bleibt beim Regler, die Watt folgen dem Verdichter, siehe
  // powerState(). Beide Stellen, die Watt lesen, und die Einstellungsänderung
  // müssen denselben Leistungszustand nehmen.
  const fs = require('node:fs');
  const path = require('node:path');
  const { ROOT } = require('./helpers');
  const code = fs.readFileSync(path.join(ROOT, 'drivers/luxtronik-heatpump/device.js'), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/\/\/.*$/gm, '');
  assert.match(code, /extra\.raw_compressor2\s+= rawAt\(CALCULATIONS\.C0045_COMPRESSOR2\)/);
  assert.match(code, /extra\.raw_additional_heater = rawAt\(CALCULATIONS\.C0048_ADDITIONAL_HEAT_GENERATOR\)/);
  assert.match(code, /powerState\(stateSlug, \{\s*compressor:\s+v\.raw_compressor,\s*compressor2:\s+v\.raw_compressor2,\s*additionalHeater: v\.raw_additional_heater,\s*\}\)/);
  assert.strictEqual(code.match(/getSetting\(`power_\$\{powerSlug\}`\)/g).length, 2, 'measure_power und meter_power');
  assert.doesNotMatch(code, /power_\$\{stateSlug\}/);
  assert.match(code, /newSettings\[`power_\$\{this\._lastPowerState\}`\]/, 'Einstellungsänderung');
  assert.match(code, /this\._lastPowerState = powerSlug;/);
});

test('_coolingRuns: ohne Vergleichswert bleibt die bisherige Anzeige', () => {
  // Nach einem Neustart oder Ausfall fehlt dem Kühlzähler der Vergleichswert.
  // Spränge der Status dann für eine Abfrage auf „Heizen“, feuerten „Status
  // geändert“ und die Meldung zweimal.
  const { _coolingRuns } = extractMethod('_coolingRuns', undefined, { coolingCounterRunning });
  const make = (shown, counter = coolingCounterState()) => ({
    _coolingCounter: counter,
    getCapabilityValue: (cap) => (cap === 'heatpump_state' ? shown : null),
    _coolingRuns,
  });
  assert.strictEqual(make('cooling')._coolingRuns({ raw_hours_cooling: 10504638 }), true);
  assert.strictEqual(make('heating')._coolingRuns({ raw_hours_cooling: 10504638 }), false);
  // Wer wegen der Freigabe fälschlich „Kühlen“ zeigt und nie gekühlt hat,
  // kommt sofort davon los, nicht erst nach einer zweiten Abfrage.
  assert.strictEqual(make('cooling')._coolingRuns({ raw_hours_cooling: 0 }), false);
  // Mit Vergleichswert entscheidet der Zähler, nicht die Anzeige.
  const baseline = () => ({ seconds: 10504638, readAt: Date.now() - 60000, running: null });
  assert.strictEqual(make('heating', baseline())._coolingRuns({ raw_hours_cooling: 10504698 }), true);
  assert.strictEqual(make('cooling', baseline())._coolingRuns({ raw_hours_cooling: 10504638 }), false);
});

test('_n: die Platzhalter des Reglers ergeben null, keine Zahl', () => {
  // luxtronik2 liefert 'no' für Werte, die das Visibility-Flag ausblendet.
  assert.strictEqual(dev._n('no'), null);
  assert.strictEqual(dev._n(null), null);
  assert.strictEqual(dev._n(undefined), null);
  assert.strictEqual(dev._n('abc'), null);
  assert.strictEqual(dev._n(0), 0, 'eine echte 0 muss erhalten bleiben');
  assert.strictEqual(dev._n(-12.5), -12.5);
  assert.strictEqual(dev._n('20.4'), 20.4);
});

test('_temp: -50 °C ist der Wert eines nicht angeschlossenen Fühlers', () => {
  const sentinel = extractConst('UNWIRED_SENSOR_TEMPERATURE');
  assert.strictEqual(sentinel, -50, 'Sentinel-Wert unerwartet geändert');
  assert.strictEqual(dev._temp(-50), null);
  // Knapp daneben ist eine echte Messung und muss durchkommen.
  assert.strictEqual(dev._temp(-49.9), -49.9);
  assert.strictEqual(dev._temp(-50.1), -50.1);
  assert.strictEqual(dev._temp(20.3), 20.3);
  assert.strictEqual(dev._temp('no'), null);
});

test('_hours: Sekundenzähler werden zu Stunden (Datentyp Seconds)', () => {
  // luxtronik2 rechnet dieselben Register ebenfalls durch 3600.
  assert.strictEqual(dev._hours(3600), 1);
  assert.strictEqual(dev._hours(0), 0);
  assert.strictEqual(dev._hours(109064520), 30295.7, 'Wert aus einer echten Anlage');
  assert.strictEqual(dev._hours('no'), null);
});

test('_scaled: Zehntel und Hundertstel laut python-luxtronik', () => {
  assert.strictEqual(dev._scaled(225, 10), 22.5, 'Celsius: °C/10');
  assert.strictEqual(dev._scaled(-113, 10), -11.3);
  assert.strictEqual(dev._scaled(1834, 100), 18.34, 'Pressure: bar/100');
  assert.strictEqual(dev._scaled(0, 100), 0);
  assert.strictEqual(dev._scaled('no', 10), null);
});

test('_int: nur ganze Zahlen, Platzhalter ergeben null', () => {
  assert.strictEqual(dev._int('42'), 42);
  assert.strictEqual(dev._int(42.7), 42);
  assert.strictEqual(dev._int(null), null);
  assert.strictEqual(dev._int('no'), null);
});

test('_energyMetered: 0 kWh beweist erst mit Laufzeit einen fehlenden Zähler', () => {
  // Werte aus zwei echten Anlagen.
  assert.strictEqual(dev._energyMetered(77105.5, 10119), true, 'Zähler vorhanden');
  assert.strictEqual(dev._energyMetered(0, 26827), false, 'kein Zähler: 0 kWh trotz langer Laufzeit');
  assert.strictEqual(dev._energyMetered(0, 5), true, 'frisch in Betrieb — Kachel behalten');
  assert.strictEqual(dev._energyMetered(0, 25), false, 'über der Schwelle von 24 h');
  // Blendet der Regler die Betriebsstunden aus, im Zweifel anzeigen statt
  // eine vorhandene Kachel zu entfernen.
  assert.strictEqual(dev._energyMetered(0, 'no'), true);
  assert.strictEqual(dev._energyMetered(null, 1000), false, 'kein Wert, nichts anzuzeigen');
});

test('Energie- und Kühl-Kacheln bleiben, wenn ein Nachweis einmal fehlt', async () => {
  // Ein Wärmemengenzähler, der einmal 0 meldete – zurückgesetzt oder eine
  // gestörte Lesung –, verlor seine Kachel samt Insights-Verlauf. Die
  // Kühl-Kacheln kamen und gingen mit der Freigabe.
  const shown = {};
  const make = () => ({
    ...dev,
    ...extractMethod('_updateEnergyTiles'),
    ...extractMethod('_coolingDetected', undefined, { mixerCanCool }),
    ...extractMethod('_hardwarePresent'),
    _hardwareSeen: {},
    setStoreValue: async () => {},
    error: () => {},
    _setCapabilityConditional: async (capability, value, condition) => { shown[capability] = condition; },
  });
  const values = (heating) => ({
    thermalenergy_heating: heating, hours_heating: 3000,
    thermalenergy_warmwater: 100, hours_warmwater: 50,
    thermalenergy_total: 200, hours_compressor1: 3050,
  });
  const counted = make();
  await counted._updateEnergyTiles(values(1500.5));
  assert.strictEqual(shown.meter_energy_heating, true);
  await counted._updateEnergyTiles(values(0));
  assert.strictEqual(shown.meter_energy_heating, true, 'zurückgesetzt: die Kachel bleibt');
  // Ohne Zähler wie bisher: 0 kWh nach langer Laufzeit ergibt keine Kachel.
  const unmetered = make();
  await unmetered._updateEnergyTiles(values(0));
  assert.strictEqual(shown.meter_energy_heating, false);

  const mixers = { raw_mixer1_type: 0, raw_mixer2_type: 0, raw_mixer3_type: 0 };
  assert.strictEqual(await counted._coolingDetected({ FreigabKuehl: 1, raw_hours_cooling: 0 }, mixers), true);
  assert.strictEqual(await counted._coolingDetected({ FreigabKuehl: 0, raw_hours_cooling: 0 }, mixers), true, 'erkannt bleibt erkannt');
  assert.strictEqual(await unmetered._coolingDetected({ FreigabKuehl: 0, raw_hours_cooling: 0 }, mixers), false);
  assert.strictEqual(await unmetered._coolingDetected({ FreigabKuehl: 0, raw_hours_cooling: 0 }, { ...mixers, raw_mixer2_type: 3 }), true, 'kühlfähiger Mischkreis');
});

test('Stromkacheln nur, wenn der Regler den Strom zählt', async () => {
  // Hans im Forum: P1136 = 1213095 (Hundertstel-kWh), P1137 = 0. Die LWC des
  // Entwicklers (V1.89.0) führt beide Register, lässt sie aber auf 0; die
  // LWD90V aus Issue #25 sendet nur 1126 Parameter, also gar keine.
  const make = () => {
    const shown = {};
    const device = {
      ...dev,
      ...extractMethod('_updateEnergyTiles'),
      ...extractMethod('_hardwarePresent'),
      _hardwareSeen: {},
      setStoreValue: async () => {},
      error: () => {},
      _setCapabilityConditional: async (capability, value, condition) => { shown[capability] = condition ? value : false; },
    };
    const poll = (heating, hotWater) => device._updateEnergyTiles({}, { raw_electricity_heating: heating, raw_electricity_hotwater: hotWater });
    return { shown, poll };
  };

  const hans = make();
  await hans.poll(1213095, 0);
  assert.strictEqual(hans.shown.meter_electricity_heating, 12130.95);
  assert.strictEqual(hans.shown.meter_electricity_hotwater, false, '0 heisst hier: nicht gezählt');
  // Ein späteres 0 – zurückgesetzt oder eine gestörte Lesung – nimmt die Kachel nicht weg.
  await hans.poll(0, 0);
  assert.strictEqual(hans.shown.meter_electricity_heating, 0);

  const lwc = make();
  await lwc.poll(0, 0);
  assert.deepStrictEqual(lwc.shown, { meter_energy_heating: false, meter_energy_hotwater: false, meter_energy_total: false, meter_electricity_heating: false, meter_electricity_hotwater: false });
  const lwd = make();
  await lwd.poll(undefined, undefined);
  assert.strictEqual(lwd.shown.meter_electricity_heating, false);
  assert.strictEqual(lwd.shown.meter_electricity_hotwater, false);
});

test('der Titelabgleich hebt ein preventTag auf, das der Treiber nicht mehr setzt', async () => {
  // Die Wärmemengenzähler hatten bis 2.1.23 preventTag und waren deshalb kein
  // Flow-Tag. Die gespeicherten Optionen gewinnen beim Abgleich, ohne diesen
  // Schritt bliebe es auf bestehenden Geräten für immer.
  const title = { en: 'Heat Energy Heating', de: 'Wärmemenge Heizung' };
  const make = (options) => {
    const device = {
      ...extractMethod('_syncCapabilityOptions'),
      options,
      calls: [],
      error: () => {},
      getCapabilityOptions: () => device.options,
      setCapabilityOptions: async (id, opts) => { device.calls.push([id, opts]); device.options = opts; },
    };
    return device;
  };

  const old = make({ title: { en: 'Energy Heating', de: 'Energie Heizung' }, preventTag: true });
  await old._syncCapabilityOptions('meter_energy_heating', title, { title });
  assert.deepStrictEqual(old.calls, [['meter_energy_heating', { title, preventTag: false }]], 'ein Aufruf für Titel und Tag');
  // Beim nächsten App-Update ist nichts mehr zu tun.
  await old._syncCapabilityOptions('meter_energy_heating', title, { title });
  assert.strictEqual(old.calls.length, 1);

  // Titel schon aktuell, nur das Tag veraltet.
  const tagOnly = make({ title, preventTag: true });
  await tagOnly._syncCapabilityOptions('meter_energy_heating', title, { title });
  assert.deepStrictEqual(tagOnly.calls, [['meter_energy_heating', { title, preventTag: false }]]);

  // Setzt der Treiber preventTag weiterhin (Thermostat-Spiegel), bleibt es.
  const mirror = make({ title: { en: 'Old' }, preventTag: true, preventInsights: true });
  await mirror._syncCapabilityOptions('target_temperature', title, { title, preventTag: true, preventInsights: true });
  assert.deepStrictEqual(mirror.calls, [['target_temperature', { title, preventTag: true, preventInsights: true }]]);

  // Bereich und Schrittweite aus dem Treiber, wenn das Gerät sie nicht mitliefert.
  const bare = make(null);
  await bare._syncCapabilityOptions('heating_curve_offset', title, { title: { en: 'x' }, min: -5, max: 5, step: 0.5 });
  assert.deepStrictEqual(bare.calls, [['heating_curve_offset', { title, min: -5, max: 5, step: 0.5 }]]);
});

// _updateCircuitTiles() mit allem, was es braucht. poll() nimmt Rohwerte in
// Zehnteln, wie der Regler sie liefert. Die Vorgaben stammen von der LWC des
// Entwicklers (V1.89.0), die weder Mischkreis noch Solaranlage hat und
// trotzdem Werte meldet: 75,0 °C an allen drei Vorläufen, Sollwerte für MK2
// und MK3 (42,1 und 20,0 °C), 5,0 °C am Kollektor und 150,0 °C am Speicher.
function circuitDevice() {
  const shown = {};
  const fired = [];
  const card = (name) => ({ trigger: async (device, tokens, state) => { fired.push([name, state.previous, state.temperature]); } });
  const device = {
    ...dev,
    ...extractMethod('_updateCircuitTiles', undefined, { mixerPresent, solarReading, solarStorageEvidence }),
    ...extractMethod('_hardwarePresent'),
    ...extractMethod('_triggerTemperatureChange'),
    _hardwareSeen: {},
    _lastSolarCollectorTemp: null,
    _lastSolarStorageTemp: null,
    _triggerSolarCollectorTempDroppedBelow: card('Kollektor fiel'),
    _triggerSolarCollectorTempRoseAbove: card('Kollektor stieg'),
    _triggerSolarStorageTempDroppedBelow: card('Speicher fiel'),
    _triggerSolarStorageTempRoseAbove: card('Speicher stieg'),
    setStoreValue: async () => {},
    error: () => {},
    // Angezeigt: der Wert; ausgeblendet: false.
    _setCapabilityConditional: async (capability, value, condition) => { shown[capability] = condition ? value : false; },
  };
  const poll = ({ types = [0, 0, 0], mixers = {}, collector = 50, storage = 1500, hotWater = 477, solarSeconds = 0 } = {}) =>
    device._updateCircuitTiles(
      {
        raw_mixer1_flow: 750, raw_mixer1_target: 0, raw_mixer2_flow: 750, raw_mixer2_target: 421,
        raw_mixer3_flow: 750, raw_mixer3_target: 200, ...mixers,
        raw_solar_collector: collector, raw_solar_storage: storage, raw_hot_water: hotWater,
      },
      { raw_mixer1_type: types[0], raw_mixer2_type: types[1], raw_mixer3_type: types[2], raw_hours_solar: solarSeconds },
    );
  return { shown, fired, poll };
}

// LWD90V aus Issue #25: MK2 51,5/52 °C, Kollektor 52,4 °C, Speicher 47,2 °C,
// Warmwasser 48,9 °C. Der Typ von MK2 (P0130) steht dort auf 1.
const ISSUE_25 = {
  types: [0, 1, 0], mixers: { raw_mixer2_flow: 515, raw_mixer2_target: 520 },
  collector: 524, storage: 472, hotWater: 489,
};

test('Mischkreis- und Solar-Kacheln nur auf Anlagen, die sie haben', async () => {
  // Issue #25: Eine LWD90V mit Zusatzplatine meldet MK2 und eine Solaranlage,
  // die App zeigte keins davon. Die LWC des Entwicklers meldet Werte, ohne die
  // Hardware zu haben, siehe circuitDevice().
  const none = {
    measure_temp_mixer1_flow: false, measure_temp_mixer1_target: false,
    measure_temp_mixer2_flow: false, measure_temp_mixer2_target: false,
    measure_temp_mixer3_flow: false, measure_temp_mixer3_target: false,
    measure_temp_solar_collector: false, measure_temp_solar_storage: false,
  };

  const lwc = circuitDevice();
  await lwc.poll();
  assert.deepStrictEqual(lwc.shown, none, 'LWC ohne Mischkreis und Solaranlage');

  const lwd = circuitDevice();
  await lwd.poll(ISSUE_25);
  assert.deepStrictEqual(lwd.shown, {
    ...none,
    measure_temp_mixer2_flow: 51.5, measure_temp_mixer2_target: 52,
    measure_temp_solar_collector: 52.4, measure_temp_solar_storage: 47.2,
  });
  // Erkannt bleibt erkannt: ein gestörter Mischkreistyp oder ein Kollektor
  // auf genau 5,0 °C nimmt keine Kachel samt Insights-Verlauf mit.
  await lwd.poll({ ...ISSUE_25, types: [0, 0, 0], collector: 50 });
  assert.strictEqual(lwd.shown.measure_temp_mixer2_flow, 51.5);
  assert.strictEqual(lwd.shown.measure_temp_solar_collector, 5);

  // Eine LWC407 mit V1.90.0 kopiert den Warmwasserfühler in den Solarspeicher.
  const mirror = circuitDevice();
  await mirror.poll({ storage: 477, hotWater: 477 });
  assert.deepStrictEqual(mirror.shown, none, 'Kopie des Warmwasserfühlers');

  // Die Betriebszeit weist Solar auch dann nach, wenn der Speicherfühler
  // einen Platzhalter meldet; der Kollektor erscheint mit echter Messung.
  const ran = circuitDevice();
  await ran.poll({ collector: 351, solarSeconds: 3600 * 120 });
  assert.strictEqual(ran.shown.measure_temp_solar_collector, 35.1);
  assert.strictEqual(ran.shown.measure_temp_solar_storage, false);

  // Ohne Nachweis für Solar bleibt auch ein plausibler Kollektorwert aus.
  const lone = circuitDevice();
  await lone.poll({ collector: 234 });
  assert.strictEqual(lone.shown.measure_temp_solar_collector, false);

  // Ein eingerichteter Mischkreis ohne angeschlossenen Vorlauffühler (-50 °C)
  // zeigt keinen Vorlauf, aber sein Soll.
  const unwired = circuitDevice();
  await unwired.poll({ types: [1, 0, 0], mixers: { raw_mixer1_flow: -500, raw_mixer1_target: 358 } });
  assert.strictEqual(unwired.shown.measure_temp_mixer1_flow, null);
  assert.strictEqual(unwired.shown.measure_temp_mixer1_target, 35.8);
});

test('Solar-Auslöser melden nur, was die Kachel zeigt', async () => {
  // Issue #25: „Solarkollektor-Temperatur stieg über …“ und die drei anderen
  // Karten. Ausgelöst wird mit vorigem und neuem Wert; ob die Schwelle dabei
  // überschritten wurde, prüft jeder Flow selbst.
  const lwc = circuitDevice();
  await lwc.poll();
  await lwc.poll({ collector: 0, storage: 0 });
  await lwc.poll();
  assert.deepStrictEqual(lwc.fired, [], 'Platzhalter einer Anlage ohne Solar');

  const lwd = circuitDevice();
  await lwd.poll(ISSUE_25);
  assert.deepStrictEqual(lwd.fired, [], 'erste Abfrage: noch kein Vergleichswert');
  await lwd.poll({ ...ISSUE_25, collector: 550, storage: 470 });
  await lwd.poll({ ...ISSUE_25, collector: 550, storage: 470 });
  assert.deepStrictEqual(lwd.fired, [['Kollektor stieg', 52.4, 55], ['Speicher fiel', 47.2, 47]]);

  // Den Vergleichswert gibt es erst ab der Erkennung: Der erste echte Wert
  // vergleicht nicht mit dem Platzhalter 5,0 °C von davor. Ein Aussetzer des
  // Fühlers (−50 °C) löst nichts aus, danach zählt der letzte echte Wert.
  const late = circuitDevice();
  const ran = { solarSeconds: 3600 * 120 };
  await late.poll();
  await late.poll({ ...ran, collector: 351 });
  await late.poll({ ...ran, collector: 298 });
  await late.poll({ ...ran, collector: -500 });
  await late.poll({ ...ran, collector: 312 });
  assert.deepStrictEqual(late.fired, [['Kollektor fiel', 35.1, 29.8], ['Kollektor stieg', 29.8, 31.2]]);
});
