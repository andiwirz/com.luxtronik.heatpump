'use strict';

const { Device } = require('homey');
const luxtronik = require('../../lib/luxtronik2/luxtronik');
const {
  switchoffReason, newestEntry, extendedState, effectiveStateCode, powerState, defrostVariant, defrostState, mixerCanCool,
  mixerPresent, solarReading, solarStorageEvidence, controllerConfig, parameterChanges, parameterLabel, plausibleLogEntries, hotWaterEvidence,
  coolingCounterState, coolingCounterRunning, readBack, writeLogLine, errorText, errorHint,
  newErrors, faultyReading, hotWaterTargetParameter, hotWaterMaximum, clampHotWaterTarget, hotWaterDialMaximum,
  hotWaterSetpoint, HOTWATER_STATES, droppedBelow, roseAbove, startupSummary,
} = require('../../lib/luxtronik-codes');
const { CALCULATIONS, PARAMETERS } = require('../../lib/luxtronik-registers');

// Betriebsmodus-Bezeichnungen
const OPERATION_MODE_LABELS = {
  0: 'Automatic',
  1: 'Second Heat Source',
  2: 'Party',
  3: 'Holidays',
  4: 'Off',
};
const OPERATION_MODE_LABELS_DE = {
  0: 'Automatik',
  1: 'Zuheizer',
  2: 'Party',
  3: 'Ferien',
  4: 'Aus',
};

// heatpump_state3 = Extended State (Detailstatus der Wärmepumpe)
// Quelle: luxtronik2/types.js → extendetStateMessages
const HEATPUMP_STATE_MAP = {
  0:  'heating',        // Heizbetrieb
  1:  'standby',        // Keine Anforderung
  2:  'standby',        // Netz Einschaltverzögerung
  3:  'standby',        // Schaltspielzeit
  4:  'provider_lock',  // EVU Sperrzeit
  5:  'hotwater',       // Brauchwasser
  6:  'standby',        // Estrich Programm
  7:  'defrost',        // Abtauen
  8:  'standby',        // Pumpenvorlauf
  9:  'hotwater',       // Thermische Desinfektion
  10: 'cooling',        // Kühlbetrieb
  12: 'swimming',       // Schwimmbad / Photovoltaik
  13: 'external',       // Heizen Ext.
  14: 'external',       // Brauchwasser Ext.
  16: 'standby',        // Durchflussüberwachung
  17: 'heating',        // Elektrische Zusatzheizung
  18: 'heating',        // Verdichter heizt auf (Kompressor-Aufwärmphase)
  19: 'hotwater',       // Warmwasser Nachheizung
};


// Capability-Titel die beim dynamischen addCapability() explizit gesetzt werden müssen,
// weil Homey den Titel beim ersten Hinzufügen speichert und spätere app.json-Änderungen
// nicht automatisch auf bereits vorhandene Capabilities anwendet.
const CAPABILITY_TITLE_FIXES = {
  'measure_temp_suction_air': { title: { en: 'Suction Air Temperature', de: 'Ansaugluft Temperatur',  nl: 'Aanzuigluchttemperatuur' } },
  'measure_temp_room':        { title: { en: 'Room Temperature',        de: 'Raumtemperatur',         nl: 'Ruimtetemperatuur' } },
  'measure_temp_room_target': { title: { en: 'Room Target Temperature', de: 'Raumtemperatur Soll',     nl: 'Gewenste ruimtetemperatuur' } },
  'measure_hours_cooling':    { title: { en: 'Cooling Operating Hours', de: 'Betriebsstunden Kühlung', nl: 'Bedrijfsuren koeling' } },
};

// Die Steuerung meldet -50 °C für einen Temperaturfühler, der nicht
// angeschlossen ist (offener Eingang). Auf einer Luft-Wasser-Wärmepumpe
// betrifft das die Wärmequellenfühler TWE/TWA, die es dort gar nicht gibt -
// auf einer L1H stehen beide dauerhaft auf -50. Ohne Filter zeigt die Kachel
// das als Messwert an. Die Home-Assistant-Integration wertet dieselbe
// Beobachtung aus, um auf einen fehlenden Kreis zu schließen ("TWA -50, so no
// passive-cooling circuit", sensor_entities_predefined.py).
const UNWIRED_SENSOR_TEMPERATURE = -50;

// Betriebsstunden, ab denen ein Wärmemengenzähler etwas gezählt haben muss.
// Darunter ist 0 kWh noch kein Beweis für einen fehlenden Zähler, sondern
// womöglich eine frisch in Betrieb genommene Anlage.
const ENERGY_METER_MIN_HOURS = 24;

// So viele Schreibvorgänge hält das Änderungsprotokoll für den Debug-Tab.
const WRITE_LOG_ENTRIES = 20;

// Wartezeit nach einem gescheiterten automatischen Abschalten (Desinfektion,
// abgelaufene Schnellladung), bevor eine Abfrage es erneut versucht. Ohne sie
// käme der Versuch mit jeder Abfrage wieder.
const AUTO_OFF_RETRY_MS = 10 * 60 * 1000;

// heatpump_state1 = Grob-Status (0=läuft, 1=steht, 4=Fehler)
// Nur für Fehlerkennung verwendet
const HEATPUMP_STATE1_ERROR = 4;

// Emoji-Anzeige für heatpump_state_string (Geräteanzeige / Indicator)
const STATE_EMOJI = {
  heating:       '🔥',
  hotwater:      '💧',
  defrost:       '🌡️',
  standby:       '⏸️',
  provider_lock: '🔒',
  cooling:       '❄️',
  swimming:      '🏊',
  external:      '⚡',
  off:           '⭕',
  unknown:       '❓',
};

// Anzeigebezeichnungen für die Timeline (DE/EN)
// Französisch wie die Werte der Kachel "État pompe à chaleur", damit Kachel und
// Timeline gleich heissen.
const STATE_TIMELINE_LABELS = {
  heating:       { de: 'Heizbetrieb',        en: 'Heating',           nl: 'Verwarmen',              fr: 'Chauffage' },
  hotwater:      { de: 'Warmwasser',          en: 'Hot Water',         nl: 'Warmwater',              fr: 'Eau chaude' },
  defrost:       { de: 'Abtauen',             en: 'Defrost',           nl: 'Ontdooien',              fr: 'Dégivrage' },
  standby:       { de: 'Standby',             en: 'Standby',           nl: 'Stand-by',               fr: 'Veille' },
  provider_lock: { de: 'EVU-Sperre',          en: 'EVU Lock',          nl: 'EVU-blokkering',         fr: 'Blocage EVU' },
  cooling:       { de: 'Kühlen',              en: 'Cooling',           nl: 'Koelen',                 fr: 'Rafraîchissement' },
  swimming:      { de: 'Schwimmbad',          en: 'Swimming Pool',     nl: 'Zwembad',                fr: 'Piscine' },
  external:      { de: 'Extern (Zuheizer)',   en: 'External (Boiler)', nl: 'Extern (bijverwarming)', fr: 'Externe (appoint)' },
  off:           { de: 'Aus / Fehler',        en: 'Off / Error',       nl: 'Uit / Fout',             fr: 'Arrêt / Erreur' },
  unknown:       { de: 'Unbekannt',           en: 'Unknown',           nl: 'Onbekend',               fr: 'Inconnu' },
};


class LuxtronikHeatpumpDevice extends Device {

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async onInit() {
    this.log('LuxtronikHeatpumpDevice init:', this.getName());

    // ── Zustand zuerst, vor jedem await ──────────────────────────────────────
    // Der Treiber hängt die Flow-Listener ein, bevor dieses onInit läuft
    // (driver.js, _registerFlowCards), und Discovery-Treffer kommen, sobald das
    // Gerät existiert. Was während der Migrationen unten ankommt — nach einem
    // App-Update gleicht die Titel-Synchronisation jede Capability einzeln
    // ab —, findet so einen fertigen Zustand vor: Eine Aktion scheitert sauber
    // mit "Nicht verbunden" statt mit einem TypeError.
    const s = this.getSettings();
    this._ip           = s.ip;
    this._port         = Number(s.port) || 8889;
    this._pollInterval = (Number(s.poll_interval) || 60) * 1000;
    this._pump         = null;
    this._timer        = null;
    this._writeQueue   = Promise.resolve();
    this._lastState    = null;
    this._lastPowerState = null;
    this._lastPollTime = null;
    this._lastHeatingMode   = null;
    this._lastWarmwaterMode = null;
    this._lastCoolingMode   = null;
    this._lastErrorState    = false;
    this._lastOutdoorTemp   = null;
    this._lastRoomTemp      = null;
    this._lastSolarCollectorTemp = null;
    this._lastSolarStorageTemp   = null;
    // Timestamp map: nach einem Write diese Capability für 2 Polls nicht überschreiben
    this._writeProtectUntil = {};
    // Erst nach dem ersten erfolgreichen Poll dürfen Einstellungen an den Controller
    // geschrieben werden — verhindert dass Default-Werte (aus driver.compose.json)
    // oder Stale-Values aus der vorherigen Session den Controller überschreiben,
    // bevor die echten Werte gelesen wurden.
    this._firstPollDone = false;
    // Schnelladungs-Timer. Was über einen Neustart hinaus gilt, steht im Store
    // ('hotwater_boost'), siehe _superviseBoost().
    this._boostTimer      = null;
    this._boostPartyTimer = null;
    // Wie viele Starts und Enden gerade laufen; solange keine Aufsicht.
    this._boostBusy       = 0;
    this._boostRetryAt    = 0;
    // Automatisches Abschalten der Desinfektion, siehe _endThermalDisinfection()
    this._disinfectionEnding  = false;
    this._disinfectionRetryAt = 0;
    this._lastSuccessfulPoll = null;
    this._watchdogTimer      = null;
    this._pollTimeout        = null;
    // Verhindert überlappende Polls (parallele TCP-Verbindungen)
    this._polling            = false;
    // Zuletzt geloggte Regler-Konfiguration, siehe _logControllerConfig()
    this._lastControllerConfig = null;
    // Rohe Parameterliste dieser und der vorigen Abfrage, siehe _logParameterChanges()
    this._rawParameters        = null;
    this._lastRawParameters    = null;
    this._parameterChangeState = { streak: {}, muted: {} };
    // Kühlzähler der letzten Abfrage, siehe _coolingRuns()
    this._coolingCounter = coolingCounterState();
    // Rohe Messwerte dieser und der letzten brauchbaren Abfrage, und wie viele
    // Abfragen in Folge verworfen wurden, siehe _discardFaultyPoll()
    this._rawValues      = null;
    this._lastGoodValues = null;
    this._faultyPolls    = 0;
    // Zeitpunkt des neuesten bekannten Eintrags im Fehlerspeicher, siehe
    // _reportNewErrors(). Der Stand aus dem Store kommt gleich dazu.
    this._errorsKnownUntil = null;
    // Merker für nachgewiesene optionale Hardware, siehe _hardwarePresent().
    // Der Stand aus dem Store kommt gleich nach den Flow-Triggern dazu.
    this._hardwareSeen = {};
    // Obergrenze des Warmwasser-Thermostats, zuletzt gesetzt; undefined, bis
    // _syncHotWaterDial() sie zum ersten Mal aus den Optionen liest.
    this._hotWaterDialMax = undefined;

    // Flow-Trigger
    this._triggerHeatingModeChanged  = this.homey.flow.getDeviceTriggerCard('heating_operation_mode_changed');
    this._triggerWarmwaterModeChanged = this.homey.flow.getDeviceTriggerCard('warmwater_operation_mode_changed');
    this._triggerCoolingModeChanged   = this.homey.flow.getDeviceTriggerCard('cooling_operation_mode_changed');
    this._triggerStateChanged         = this.homey.flow.getDeviceTriggerCard('heatpump_state_changed');
    this._triggerErrorOccurred        = this.homey.flow.getDeviceTriggerCard('error_occurred');
    this._triggerBoostStarted             = this.homey.flow.getDeviceTriggerCard('hotwater_boost_started');
    this._triggerBoostEnded               = this.homey.flow.getDeviceTriggerCard('hotwater_boost_ended');
    this._triggerBoostPartyStarted        = this.homey.flow.getDeviceTriggerCard('hotwater_boost_party_started');
    this._triggerBoostPartyEnded          = this.homey.flow.getDeviceTriggerCard('hotwater_boost_party_ended');
    this._triggerDeviceUnavailable        = this.homey.flow.getDeviceTriggerCard('device_unavailable');
    this._triggerDeviceAvailable          = this.homey.flow.getDeviceTriggerCard('device_available');
    this._triggerThermalDisinfEnded       = this.homey.flow.getDeviceTriggerCard('thermal_disinfection_ended');
    this._triggerErrorCleared             = this.homey.flow.getDeviceTriggerCard('error_cleared');
    // Ausgelöst wird bei jeder Änderung, mit vorigem und neuem Wert; jeder Flow
    // prüft, ob seine Schwelle dabei überschritten wurde, siehe droppedBelow().
    this._triggerOutdoorTempDroppedBelow  = this.homey.flow.getDeviceTriggerCard('outdoor_temp_dropped_below')
      .registerRunListener((args, state) => droppedBelow(state.previous, state.temperature, args.temperature));
    this._triggerOutdoorTempRoseAbove     = this.homey.flow.getDeviceTriggerCard('outdoor_temp_rose_above')
      .registerRunListener((args, state) => roseAbove(state.previous, state.temperature, args.temperature));
    this._triggerRoomTempDroppedBelow     = this.homey.flow.getDeviceTriggerCard('room_temp_dropped_below')
      .registerRunListener((args, state) => droppedBelow(state.previous, state.temperature, args.temperature));
    this._triggerRoomTempRoseAbove        = this.homey.flow.getDeviceTriggerCard('room_temp_rose_above')
      .registerRunListener((args, state) => roseAbove(state.previous, state.temperature, args.temperature));
    // Issue #25. Im Flow-Editor nur bei Geräten mit der Kachel ($filter in
    // driver.flow.compose.json), ausgelöst aus _updateCircuitTiles().
    this._triggerSolarCollectorTempDroppedBelow = this.homey.flow.getDeviceTriggerCard('solar_collector_temp_dropped_below')
      .registerRunListener((args, state) => droppedBelow(state.previous, state.temperature, args.temperature));
    this._triggerSolarCollectorTempRoseAbove    = this.homey.flow.getDeviceTriggerCard('solar_collector_temp_rose_above')
      .registerRunListener((args, state) => roseAbove(state.previous, state.temperature, args.temperature));
    this._triggerSolarStorageTempDroppedBelow   = this.homey.flow.getDeviceTriggerCard('solar_storage_temp_dropped_below')
      .registerRunListener((args, state) => droppedBelow(state.previous, state.temperature, args.temperature));
    this._triggerSolarStorageTempRoseAbove      = this.homey.flow.getDeviceTriggerCard('solar_storage_temp_rose_above')
      .registerRunListener((args, state) => roseAbove(state.previous, state.temperature, args.temperature));

    // Flow-Bedingungen und -Aktionen registriert der Treiber, einmal für alle
    // Geräte (driver.js, _registerFlowCards). Eine Karte hat App-weit nur einen
    // Run-Listener — hier eingehängt, ersetzte jedes Gerät den des vorherigen.

    // Nachgewiesene Hardware aus dem Store, damit die Kacheln einen App-Neustart
    // überstehen. Zusammenführen statt ersetzen: was ein Poll inzwischen schon
    // nachgewiesen hat, bleibt erhalten.
    const storedHardware = await this.getStoreValue('hardware_seen');
    if (storedHardware) Object.assign(this._hardwareSeen, storedHardware);
    // Bekannter Fehlerspeicher aus dem Store: Störungen, die während eines
    // Neustarts auftraten, kommen so beim ersten Poll als neu an.
    const knownErrors = await this.getStoreValue('errors_known_until');
    if (typeof knownErrors === 'number') this._errorsKnownUntil = knownErrors;

    // ── Capability-Migration: alte Namen → neue Namen ────────────────────────
    const CAPABILITY_RENAMES = {
      'luxtronik_temp_outdoor':         'measure_temp_outdoor',
      'luxtronik_temp_outdoor_avg':     'measure_temp_outdoor_avg',
      'luxtronik_temp_flow':            'measure_temp_flow',
      'luxtronik_temp_return':          'measure_temp_return',
      'luxtronik_temp_return_target':   'measure_temp_return_target',
      'luxtronik_temp_hotgas':          'measure_temp_hotgas',
      'luxtronik_temp_hotwater':        'measure_temp_hotwater',
      'luxtronik_temp_hotwater_target': 'measure_temp_hotwater_target',
      'luxtronik_temp_source_in':       'measure_temp_source_in',
      'luxtronik_temp_source_out':      'measure_temp_source_out',
      'luxtronik_temp_suction_air':     'measure_temp_suction_air',
      'luxtronik_temp_room':            'measure_temp_room',
      'luxtronik_temp_room_target':     'measure_temp_room_target',
      'luxtronik_energy_heating':       'meter_energy_heating',
      'luxtronik_energy_hotwater':      'meter_energy_hotwater',
      'luxtronik_energy_total':         'meter_energy_total',
      'luxtronik_hours_compressor':     'measure_hours_compressor',
      'luxtronik_hours_heating':        'measure_hours_heating',
      'luxtronik_hours_hotwater':       'measure_hours_hotwater',
      'luxtronik_volume_flow':          'measure_volume_flow',
      'alarm_generic.error':            'alarm_generic',
    };

    for (const [oldCap, newCap] of Object.entries(CAPABILITY_RENAMES)) {
      if (this.hasCapability(oldCap)) {
        this.log(`Migriere Capability: ${oldCap} -> ${newCap}`);
        try {
          if (!this.hasCapability(newCap)) {
            await this.addCapability(newCap);
          }
          await this.removeCapability(oldCap);
        } catch (e) {
          this.error(`Migration fehlgeschlagen (${oldCap} -> ${newCap}):`, e.message);
        }
      }
    }
    // ── Neue Capabilities hinzufügen falls noch nicht vorhanden ─────────────────
    const NEW_CAPABILITIES = [
      // Basis-Capabilities (seit v2.0.0, aber bei sehr alten Installs ggf. fehlend)
      'warmwater_operation_mode',
      'alarm_generic',
      'measure_volume_flow',
      'measure_hours_compressor',
      'measure_hours_hotwater',
      // Später hinzugefügte Capabilities
      'hotwater_boost', 'firmware_version', 'thermal_disinfection_continuous', 'hotwater_boost_party',
      'target_temperature', 'measure_temperature', 'heating_state_string', 'hotwater_state_string',
      'target_temperature.heating', 'measure_temperature.heating', 'last_poll',
      'tdi_target_temperature', 'hotwater_hysteresis', 'return_temp_hysteresis',
      'heating_limit', 'outdoor_temp_max',
      'outdoor_temp_min', 'temp_setback_limit',
      'supply_temp_limit', 'return_temp_limit', 'return_temp_min',
      'delta_heating_reduction', 'delta_mk1_reduction',
      'temp_zwe_enable', 'temp_2nd_comp_heating', 'temp_2nd_comp_hotwater',
      'heatpump_state_string', 'measure_temp_flow',
      // Beide werden über _setIfValid() gesetzt und nicht bedingt verwaltet,
      // gehören also hierher:
      'switchoff_reason', 'error_reason',
      // Zähler, die jede Steuerung führt: über _setIfValid() gesetzt und daher
      // hier aufzuführen. Die sieben hardwareabhängigen Werte desselben
      // Commits stehen bewusst nicht hier, die verwaltet
      // _setCapabilityConditional().
      'measure_hours_total', 'measure_hours_zwe', 'measure_starts_compressor',
      // Hier NICHT auflisten, was _setCapabilityConditional() verwaltet — sonst
      // fügt diese Migration die Capability bei jedem App-Start hinzu und der
      // erste Poll entfernt sie sofort wieder. Genau das passierte mit
      // cooling_release_temp_cap und cooling_inlet_temp_cap auf Anlagen ohne
      // Kühlfreigabe: vier Capability-Operationen bei jedem Start, dauerhaft.
      // _setCapabilityConditional() legt die Capability selbst an, sobald ein
      // Wert vorliegt — die Migration ist hier also nicht nur schädlich, sondern
      // auch überflüssig.
      // Bedingt verwaltet: meter_energy_heating, meter_energy_hotwater,
      // meter_energy_total, meter_electricity_heating, meter_electricity_hotwater,
      // cooling_operation_mode, cooling_release_temp_cap,
      // cooling_inlet_temp_cap, measure_hours_cooling, measure_temp_room,
      // measure_temp_room_target, measure_temp_suction_air, heating_curve_endpoint,
      // heating_curve_offset, mk1_curve_endpoint, mk1_curve_offset,
      // measure_power, meter_power, die Mischkreis- und Solar-Kacheln aus
      // _updateCircuitTiles()
    ];
    for (const cap of NEW_CAPABILITIES) {
      if (!this.hasCapability(cap)) {
        this.log(`Füge neue Capability hinzu: ${cap}`);
        try { await this.addCapability(cap); }
        catch (e) { this.error(`Capability ${cap} konnte nicht hinzugefügt werden:`, e.message); }
      }
    }
    // ── Settings-Migration: hide_cooling → cooling_visibility ───────────────────
    if (this.getSetting('hide_cooling') === true && this.getSetting('cooling_visibility') === 'auto') {
      this.log('Migriere hide_cooling → cooling_visibility: hide');
      try { await this.setSettings({ cooling_visibility: 'hide' }); } catch (e) { this.error('Settings-Migration hide_cooling fehlgeschlagen:', e.message); }
    }

    // ── Cleanup: unerwünschte Capabilities entfernen ────────────────────────────
    // cooling_enabled hing in 2.0.23 und 2.0.24 an Geräten mit Kühlfreigabe und
    // wurde am selben Tag wieder ausgebaut, aber nie von den Geräten entfernt:
    // eine Kachel "Kühlung freigegeben", die seither niemand mehr setzt. Ihre
    // Definition bleibt, bis jedes Gerät einmal mit dieser Version gestartet ist.
    const REMOVE_CAPABILITIES = ['thermal_disinfection', 'warmwater_target_temperature', 'heating_temperature_correction', 'target_temperature.tdi', 'cooling_enabled'];
    for (const cap of REMOVE_CAPABILITIES) {
      if (this.hasCapability(cap)) {
        this.log(`Entferne Capability: ${cap}`);
        try { await this.removeCapability(cap); }
        catch (e) { this.error(`removeCapability ${cap} fehlgeschlagen:`, e.message); }
      }
    }


    // ── Capability-Titel einmalig pro App-Version synchronisieren ───────────────
    // setCapabilityOptions() bei jedem Start aufzurufen führt zu Problemen (Rate-Limit).
    // Deshalb nur ausführen wenn sich die App-Version geändert hat.
    const currentVersion = this.homey.manifest && this.homey.manifest.version;
    const syncedVersion  = this.getSetting('_cap_titles_synced_version');
    if (currentVersion && syncedVersion !== currentVersion) {
      this.log(`Capability-Titel-Sync (${syncedVersion ?? 'neu'} → ${currentVersion})`);

      for (const [cap, options] of Object.entries(CAPABILITY_TITLE_FIXES)) {
        if (this.hasCapability(cap)) {
          try { await this.setCapabilityOptions(cap, options); }
          catch (e) { this.error(`setCapabilityOptions ${cap} fehlgeschlagen:`, e.message); }
        }
      }

      const manifestCaps = (this.homey.manifest && this.homey.manifest.capabilities) || {};
      // System- und Unter-Capabilities wie target_temperature.heating haben keine
      // eigene Definition, ihr Titel steht nur in den capabilitiesOptions des
      // Treibers. Ohne diesen Rückgriff blieben sie auf dem Stand der Kopplung —
      // auf Niederländisch und Französisch also englisch.
      const driverManifest = ((this.homey.manifest && this.homey.manifest.drivers) || [])
        .find((d) => d.id === this.driver.id) || {};
      const driverOptions = driverManifest.capabilitiesOptions || {};
      for (const cap of this.getCapabilities()) {
        const title = (manifestCaps[cap] && manifestCaps[cap].title) || (driverOptions[cap] && driverOptions[cap].title);
        if (!title) continue;
        await this._syncCapabilityOptions(cap, title, driverOptions[cap]);
      }

      try { await this.setSettings({ _cap_titles_synced_version: currentVersion }); }
      catch (e) { this.error('Versions-Stempel setzen fehlgeschlagen:', e.message); }
    }

    // ── Ende Migration ────────────────────────────────────────────────────────

    // ── Einmalige Initialisierung: Restore-Wert aus aktueller Hysterese befüllen ─
    if (!this.getSetting('hotwater_hysteresis_restore')) {
      const synced = this.getSetting('hotwater_hysteresis_setting');
      if (synced) {
        try { await this.setSettings({ hotwater_hysteresis_restore: synced }); }
        catch (e) { this.error('hotwater_hysteresis_restore init fehlgeschlagen:', e.message); }
      }
    }

    // Capability-Listener (UI)
    this.registerCapabilityListener('heating_operation_mode',        async (v) => this._setHeatingOperationMode(parseInt(v, 10)));
    this.registerCapabilityListener('warmwater_operation_mode',       async (v) => this._setWarmwaterOperationMode(parseInt(v, 10)));
    this.registerCapabilityListener('cooling_operation_mode',         async (v) => this._setCoolingOperationMode(parseInt(v, 10)));
    if (this.hasCapability('heating_temperature_correction')) this.registerCapabilityListener('heating_temperature_correction', async (v) => this._setHeatingTemperatureCorrection(parseFloat(v)));
    this.registerCapabilityListener('target_temperature',               async (v) => this._setWarmwaterTargetTemperature(parseFloat(v)));
    this.registerCapabilityListener('target_temperature.heating',      async (v) => this._setHeatingTemperatureCorrection(parseFloat(v)));
    if (this.hasCapability('warmwater_target_temperature')) this.registerCapabilityListener('warmwater_target_temperature',   async (v) => this._setWarmwaterTargetTemperature(parseFloat(v)));
    this.registerCapabilityListener('hotwater_boost_party',             async (v) => {
      const s = await this.getSettings();
      if (v) {
        await this._startHotwaterBoostParty(Number(s.hotwater_boost_duration) || 60);
      } else {
        // Fehlschlag weitergeben, damit Homey den Schalter nicht stillschweigend
        // als umgelegt bestätigt.
        const err = await this._stopHotwaterBoostParty();
        if (err) throw err;
      }
    });

    this.registerCapabilityListener('thermal_disinfection_continuous', async (v) => {
      await this._setThermalDisinfectionContinuous(v);
    });

    this.registerCapabilityListener('hotwater_boost',                  async (v) => {
      if (v) {
        const s = this.getSettings();
        await this._startHotwaterBoost(Number(s.hotwater_boost_duration) || 60);
      } else {
        const err = await this._stopHotwaterBoost();
        if (err) throw err;
      }
    });

    // Force-Poll Button: Capability bedingt hinzufügen und Listener registrieren
    if (this.getSetting('show_force_poll') === true) {
      if (!this.hasCapability('force_poll')) {
        try { await this.addCapability('force_poll'); } catch (e) { this.error('addCapability force_poll:', e.message); }
      }
      this._registerForcePollListener();
    } else if (this.hasCapability('force_poll')) {
      try { await this.removeCapability('force_poll'); } catch (e) { this.error('removeCapability force_poll:', e.message); }
    }

    this._ensurePump();
    await this._doPoll();
    this._firstPollDone = true;  // Ab jetzt dürfen onSettings-Handler schreiben
    this._startPolling();
    // Zweites Sicherheitsnetz hinter dem Poll-Timeout: der greift nur, wenn
    // überhaupt gepollt wird. Bleibt das Polling still stehen, merkt es sonst
    // niemand — genau dafür ist der Watchdog da.
    this._startWatchdog();
  }

  // ─── Netzwerk-Erkennung ────────────────────────────────────────────────────
  //
  // Homey meldet jedes gefundene Gerät allen Geräten dieses Treibers; hier wird
  // entschieden, ob die Meldung die eigene ist.
  //
  // Neu eingerichtete Geräte tragen die MAC im Store und erkennen sich daran
  // wieder, auch wenn sich die Adresse geändert hat — genau dafür ist die
  // Erkennung da. Ältere Geräte haben keine MAC: sie vergleichen die Adresse
  // und übernehmen die MAC beim ersten Treffer, womit auch sie ab dann
  // umziehen können.
  onDiscoveryResult(discoveryResult) {
    const knownMac = this.getStoreValue('mac');
    if (knownMac) return discoveryResult.id === knownMac;

    if (discoveryResult.address && discoveryResult.address === this.getSetting('ip')) {
      this.setStoreValue('mac', discoveryResult.id)
        .then(() => this.log(`MAC ${discoveryResult.id} übernommen — Adresse wird ab jetzt nachgeführt`))
        .catch((e) => this.error('MAC übernehmen fehlgeschlagen:', e.message));
      return true;
    }
    return false;
  }

  async onDiscoveryAvailable(discoveryResult) {
    await this._applyDiscoveredAddress(discoveryResult.address);
  }

  async onDiscoveryAddressChanged(discoveryResult) {
    this.log(`Adresse laut Netzwerk-Erkennung geändert: ${discoveryResult.address}`);
    await this._applyDiscoveredAddress(discoveryResult.address);
  }

  // Übernimmt eine geänderte Adresse: Einstellung nachziehen und neu verbinden.
  // Ohne das bliebe das Gerät nach einem DHCP-Wechsel dauerhaft offline.
  async _applyDiscoveredAddress(address) {
    if (!address || address === this._ip) return;
    this.log(`Adresse wechselt von ${this._ip} auf ${address}`);
    this._ip = address;
    try { await this.setSettings({ ip: address }); }
    catch (e) { this.error('IP-Einstellung nachführen fehlgeschlagen:', e.message); }
    // Alte Verbindung verwerfen: sie zeigt auf die frühere Adresse.
    this._resetPump();
    this._ensurePump();
    await this._doPoll();
  }

  async onDeleted() {
    this._stopPolling();
    if (this._boostTimer)           { clearTimeout(this._boostTimer);           this._boostTimer           = null; }
    if (this._boostPartyTimer)      { clearTimeout(this._boostPartyTimer);      this._boostPartyTimer      = null; }
    if (this._watchdogTimer)        { clearInterval(this._watchdogTimer);       this._watchdogTimer        = null; }
    if (this._pollTimeout)          { clearTimeout(this._pollTimeout);          this._pollTimeout          = null; }
    if (this._pollAfterWriteTimer)  { clearTimeout(this._pollAfterWriteTimer);  this._pollAfterWriteTimer  = null; }
    // Offene Sockets schliessen — sonst blockieren sie den Controller weiter,
    // obwohl das Gerät in Homey schon weg ist.
    this._resetPump();
  }

  async onSettings({ newSettings, changedKeys }) {
    this._stopPolling();
    this._ip           = newSettings.ip;
    this._port         = Number(newSettings.port) || 8889;
    this._pollInterval = (Number(newSettings.poll_interval) || 60) * 1000;

    // Hilfsfunktion: Einstellung nur schreiben wenn:
    // 1. Der erste Poll bereits abgeschlossen ist (echte Werte von der WP gelesen)
    // 2. Die Capability bereits einen Wert hat (kein Null-/Default-Zustand)
    // Verhindert dass Default-Werte oder Stale-Values aus der vorherigen Session
    // den Controller überschreiben bevor die echten Werte geladen wurden.
    // Eine Einstellung ohne eigene Kachel prüft mit `read`, ob der Regler den
    // Wert schon gemeldet hat.
    const _shouldWrite = ({ capability, read }) => this._firstPollDone
      && (read ? read() !== null : this.getCapabilityValue(capability) !== null);

    // Einstellungen, die direkt auf den Controller geschrieben werden.
    //
    // Alle 22 folgen demselben Ablauf: geändert? Wert schon gelesen? Wert im
    // erlaubten Bereich? — dann schreiben. Als Tabelle steht der
    // Wertebereich neben dem Namen, und eine neue Einstellung ist eine Zeile
    // statt eines weiteren Kopierblocks, der von den anderen abdriften kann.
    const CONTROLLER_SETTINGS = [
      { setting: 'hotwater_max_temp_setting',       read: () => hotWaterMaximum(this._rawParameters), min: 30, max: 65, write: this._setHotwaterMaxTemp, label: 'Max. Warmwassertemperatur' },
      { setting: 'tdi_setpoint_setting',            capability: 'tdi_target_temperature',   min:  50, max: 80, write: this._setTdiTargetTemperature,   label: 'TDI-Solltemperatur' },
      { setting: 'outdoor_temp_max_setting',        capability: 'outdoor_temp_max',         min:  10, max: 45, write: this._setOutdoorTempMax,         label: 'Max. Aussentemperatur' },
      { setting: 'heating_limit_setting',           capability: 'heating_limit',            min:   5, max: 30, write: this._setHeatingLimit,           label: 'Heizgrenze' },
      { setting: 'hotwater_hysteresis_setting',     capability: 'hotwater_hysteresis',      min: 0.5, max: 10, write: this._setHotwaterHysteresis,     label: 'Warmwasser-Hysterese' },
      { setting: 'return_temp_hysteresis_setting',  capability: 'return_temp_hysteresis',   min: 0.5, max: 10, write: this._setReturnTempHysteresis,   label: 'Rücklauf-Hysterese' },
      { setting: 'heating_curve_endpoint_setting',  capability: 'heating_curve_endpoint',   min:  20, max: 70, write: this._setHeatingCurveEndpoint,   label: 'Heizkurve Endpunkt' },
      { setting: 'heating_curve_offset_setting',    capability: 'heating_curve_offset',     min:   5, max: 35, write: this._setHeatingCurveOffset,     label: 'Heizkurve Parallelverschiebung' },
      { setting: 'mk1_curve_endpoint_setting',      capability: 'mk1_curve_endpoint',       min:  20, max: 70, write: this._setMk1CurveEndpoint,       label: 'MK1 Kurve Endpunkt' },
      { setting: 'mk1_curve_offset_setting',        capability: 'mk1_curve_offset',         min:   5, max: 35, write: this._setMk1CurveOffset,         label: 'MK1 Kurve Parallelverschiebung' },
      { setting: 'outdoor_temp_min_setting',        capability: 'outdoor_temp_min',         min: -30, max: 10, write: this._setOutdoorTempMin,         label: 'Min. Aussentemperatur' },
      { setting: 'temp_setback_limit_setting',      capability: 'temp_setback_limit',       min: -20, max: 10, write: this._setTempSetbackLimit,       label: 'Absenk-Temperaturgrenze' },
      { setting: 'supply_temp_limit_setting',       capability: 'supply_temp_limit',        min:  20, max: 70, write: this._setSupplyTempLimit,        label: 'Vorlauftemperatur-Grenze' },
      { setting: 'return_temp_limit_setting',       capability: 'return_temp_limit',        min:  20, max: 65, write: this._setReturnTempLimit,        label: 'Rücklauftemperatur-Grenze' },
      { setting: 'return_temp_min_setting',         capability: 'return_temp_min',          min:   5, max: 30, write: this._setReturnTempMin,          label: 'Rücklauftemperatur Minimum' },
      { setting: 'delta_heating_reduction_setting', capability: 'delta_heating_reduction',  min: -15, max: 10, write: this._setDeltaHeatingReduction,  label: 'Absenkung Heizung Delta' },
      { setting: 'delta_mk1_reduction_setting',     capability: 'delta_mk1_reduction',      min: -15, max: 10, write: this._setDeltaMk1Reduction,      label: 'Absenkung MK1 Delta' },
      { setting: 'temp_zwe_enable_setting',         capability: 'temp_zwe_enable',          min: -20, max: 20, write: this._setTempZweEnable,          label: 'ZWE Freigabe-Temperatur' },
      { setting: 'temp_2nd_comp_heating_setting',   capability: 'temp_2nd_comp_heating',    min: -20, max: 30, write: this._setTemp2ndCompHeating,     label: '2. Verdichter Aussentemp. Heizen' },
      { setting: 'temp_2nd_comp_hotwater_setting',  capability: 'temp_2nd_comp_hotwater',   min:  10, max: 70, write: this._setTemp2ndCompHotwater,    label: '2. Verdichter Vorlauftemp. Warmwasser' },
      { setting: 'cooling_release_temp_setting',    capability: 'cooling_release_temp_cap', min:  10, max: 40, write: this._setCoolingReleaseTemp,     label: 'Kühlung Freigabe-Temperatur' },
      { setting: 'cooling_inlet_temp_setting',      capability: 'cooling_inlet_temp_cap',   min:   5, max: 30, write: this._setCoolingInletTemp,       label: 'Kühlung Einlauftemperatur' },
    ];

    // Verbindung einmal sicherstellen statt vor jedem einzelnen Schreibvorgang.
    if (CONTROLLER_SETTINGS.some((s) => changedKeys.includes(s.setting))) this._ensurePump();

    // Einstellungen, deren Wert der Regler nicht übernommen hat, für die Meldung am Ende.
    const rejected = [];
    for (const entry of CONTROLLER_SETTINGS) {
      const { setting, min, max, write, label } = entry;
      if (!changedKeys.includes(setting) || !_shouldWrite(entry)) continue;
      const val = parseFloat(newSettings[setting]);
      if (!(val >= min && val <= max)) continue;
      await write.call(this, val).catch((e) => {
        this.error(`${label} Schreiben fehlgeschlagen:`, e.message);
        if (e.notAccepted) rejected.push(setting);
      });
    }

    // Leistungssensor sofort aktualisieren ohne auf den nächsten Poll zu warten
    // _lastPowerState enthält den zuletzt bekannten Leistungszustand der WP
    // (Status, bei stehendem Verdichter Stand-by), siehe powerState().
    if (newSettings.power_sensor_enabled === true && this._lastPowerState) {
      if (!this.hasCapability('measure_power')) {
        try {
          await this.addCapability('measure_power');
          await this.setCapabilityOptions('measure_power', { approximated: true });
        } catch (e) { this.error('addCapability measure_power:', e.message); }
      }
      const watts = Number(newSettings[`power_${this._lastPowerState}`]) || 0;
      await this._setIfValid('measure_power', watts);
    } else if (newSettings.power_sensor_enabled === false && this.hasCapability('measure_power')) {
      try { await this.removeCapability('measure_power'); }
      catch (e) { this.error('removeCapability measure_power:', e.message); }
    }

    // meter_power entfernen wenn Bedingungen nicht mehr erfüllt
    if (!this._meterPowerActive(newSettings) && this.hasCapability('meter_power')) {
      try { await this.removeCapability('meter_power'); }
      catch (e) { this.error('removeCapability meter_power:', e.message); }
      this._lastPollTime = null;
    }

    // Force-Poll Button: bei Einstellungsänderung Capability hinzufügen oder entfernen
    if (changedKeys.includes('show_force_poll')) {
      if (newSettings.show_force_poll === true) {
        if (!this.hasCapability('force_poll')) {
          try { await this.addCapability('force_poll'); } catch (e) { this.error('addCapability force_poll:', e.message); }
        }
        this._registerForcePollListener();
      } else {
        if (this.hasCapability('force_poll')) {
          try { await this.removeCapability('force_poll'); } catch (e) { this.error('removeCapability force_poll:', e.message); }
        }
      }
    }

    // Nur bei geänderter Adresse wirklich neu verbinden. Sonst die bestehende
    // Verbindung behalten: ein Austausch des Pump-Objekts während eines laufenden
    // Polls verwaist dessen Socket.
    if (changedKeys.includes('ip') || changedKeys.includes('port')) this._resetPump();
    this._ensurePump();
    await this._doPoll();
    this._startPolling();
    // Neu starten, damit ein geändertes Prüfintervall sofort greift.
    this._startWatchdog();

    // Den zurückgegebenen Text zeigt Homey als Meldung an. Ohne sie sähe man
    // nur, dass die Einstellung nach der nächsten Abfrage wieder den Wert des
    // Reglers zeigt.
    if (rejected.length) {
      const settings = rejected.map((id) => this._settingLabel(id)).join(', ');
      return this.homey.__('errors.settings_not_accepted', { settings })
        || `Die Wärmepumpe hat nicht übernommen: ${settings}.`;
    }
    return undefined;
  }

  // ─── Verbindung ────────────────────────────────────────────────────────────

  _connectPump() {
    try {
      this._pump = new luxtronik.createConnection(this._ip, this._port, {
        // RBE-Raumdisplay: Ist-/Soll-Raumtemperatur liegen bei neuerer Firmware auf
        // Calc-Index 227/228 (×10). Der Legacy-Key 'temperaturw_RFV' (Index 23) liefert
        // dort nur den "kein Sensor"-Platzhalter (−3.7 °C). luxtronik2 mappt 227/228 nicht,
        // daher hier per onProcessValues nachreichen.
        onProcessValues: (values) => {
          // Kopie aller Messwerte für _discardFaultyPoll()
          this._rawValues = values ? Array.from(values) : null;
          const extra = {};
          // values ist array-ähnlich (kein echtes Array → kein Array.isArray-Guard).
          // Indizes direkt prüfen; ältere Firmware ohne RBE liefert hier undefined → Skip.
          const rbeIst  = CALCULATIONS.C0227_ROOM_THERMOSTAT_TEMPERATURE;
          const rbeSoll = CALCULATIONS.C0228_ROOM_THERMOSTAT_TEMPERATURE_TARGET;
          if (values && typeof values[rbeIst] === 'number' && typeof values[rbeSoll] === 'number') {
            extra.rbe_room_temperature        = values[rbeIst] / 10;
            extra.rbe_room_temperature_target = values[rbeSoll] / 10;
          }
          // Rohwerte für den erweiterten Betriebszustand: die Bibliothek blendet
          // Abtauventil und Wärmequellenmotor je nach Visibility-Flag aus und
          // klebt den Abtau-Untertyp ohne Trennzeichen an den Zustandstext.
          // Beides umgehen wir, indem wir die Register selbst lesen.
          const rawAt = (index) => (values && typeof values[index] === 'number' ? values[index] : undefined);
          extra.raw_defrost_valve = rawAt(CALCULATIONS.C0037_DEFROST_VALVE);
          extra.raw_pump_flow     = rawAt(CALCULATIONS.C0043_PUMP_FLOW);
          extra.raw_compressor    = rawAt(CALCULATIONS.C0044_COMPRESSOR);
          // Zweiter Verdichter und Zuheizer, für die Leistungsschätzung,
          // siehe powerState() in lib/luxtronik-codes.
          extra.raw_compressor2   = rawAt(CALCULATIONS.C0045_COMPRESSOR2);
          extra.raw_additional_heater = rawAt(CALCULATIONS.C0048_ADDITIONAL_HEAT_GENERATOR);
          // Estrichprogramm: Stufe und Solltemperatur. Von der Integration
          // nicht benannt, daher die nackten Indizes wie in luxtronik2.
          extra.raw_screed_level  = rawAt(121);
          extra.raw_screed_temp   = rawAt(122);
          // Betriebsstunden Kühlung. Die Bibliothek blendet sie hinter einem
          // Visibility-Flag aus, das genau dann 0 ist, wenn die Kühlung nicht
          // erkannt wurde - als Nachweis für vorhandene Kühlung damit
          // unbrauchbar, also roh lesen. Der Zähler läuft in Sekunden und
          // sagt auch, ob gerade gekühlt wird, siehe _coolingRuns().
          extra.raw_hours_cooling = rawAt(CALCULATIONS.C0066_OPERATION_HOURS_COOLING);
          // Weitere Zähler und Fühler, die luxtronik2 nicht abbildet. Die
          // Umrechnung folgt den Datentypen von python-luxtronik, auf die sich
          // auch die Home-Assistant-Integration stützt: Seconds roh in
          // Sekunden, Pulses und Flow und Power roh, Celsius und Kelvin in
          // Zehnteln, Pressure in Hundertsteln.
          extra.raw_hours_total       = rawAt(CALCULATIONS.C0063_OPERATION_HOURS);
          extra.raw_hours_zwe         = rawAt(CALCULATIONS.C0060_ADDITIONAL_HEAT_GENERATOR_OPERATION_HOURS);
          extra.raw_hours_compressor2 = rawAt(CALCULATIONS.C0058_COMPRESSOR2_OPERATION_HOURS);
          extra.raw_starts_compressor = rawAt(CALCULATIONS.C0057_COMPRESSOR1_IMPULSES);
          extra.raw_pressure_high     = rawAt(CALCULATIONS.C0180_HIGH_PRESSURE);
          extra.raw_pressure_low      = rawAt(CALCULATIONS.C0181_LOW_PRESSURE);
          extra.raw_suction_evaporator = rawAt(CALCULATIONS.C0175_SUCTION_EVAPORATOR_TEMPERATURE);
          extra.raw_suction_compressor = rawAt(CALCULATIONS.C0176_SUCTION_COMPRESSOR_TEMPERATURE);
          extra.raw_heat_output       = rawAt(CALCULATIONS.C0257_CURRENT_HEAT_OUTPUT);
          extra.raw_flow_heat_source  = rawAt(CALCULATIONS.C0173_HEAT_SOURCE_FLOW_RATE);
          // Mischkreise 1–3 und Solaranlage, siehe _updateCircuitTiles(). Die
          // Bibliothek blendet sie hinter Visibility-Flags aus, die nicht
          // zuverlässig sagen, was eine Anlage hat.
          extra.raw_mixer1_flow     = rawAt(CALCULATIONS.C0021_FLOW_IN_CIRCUIT1_TEMPERATURE);
          extra.raw_mixer1_target   = rawAt(CALCULATIONS.C0022_FLOW_IN_CIRCUIT1_TARGET_TEMPERATURE);
          extra.raw_mixer2_flow     = rawAt(CALCULATIONS.C0024_FLOW_IN_CIRCUIT2_TEMPERATURE);
          extra.raw_mixer2_target   = rawAt(CALCULATIONS.C0025_FLOW_IN_CIRCUIT2_TARGET_TEMPERATURE);
          extra.raw_mixer3_flow     = rawAt(CALCULATIONS.C0137_FLOW_IN_CIRCUIT3_TEMPERATURE);
          extra.raw_mixer3_target   = rawAt(CALCULATIONS.C0136_FLOW_IN_CIRCUIT3_TARGET_TEMPERATURE);
          extra.raw_solar_collector = rawAt(CALCULATIONS.C0026_SOLAR_COLLECTOR_TEMPERATURE);
          extra.raw_solar_storage   = rawAt(CALCULATIONS.C0027_SOLAR_BUFFER_TEMPERATURE);
          // Warmwasserfühler roh, nur zum Vergleich mit dem Solarspeicher, siehe
          // solarStorageEvidence(). Angezeigt wird er über _hotWaterTemp().
          extra.raw_hot_water       = rawAt(CALCULATIONS.C0017_DHW_TEMPERATURE);
          // Firmware der RBE, nur für _logControllerConfig().
          extra.raw_rbe_version       = rawAt(CALCULATIONS.C0258_RBE_VERSION);
          return extra;
        },
        onProcessParameters: (parameters) => {
          // Kopie der ganzen Liste für _logParameterChanges(); die Bibliothek
          // gibt nur die Register weiter, die sie benennt.
          this._rawParameters = parameters ? Array.from(parameters) : null;
          // Typ der drei Mischkreise: sagt aus, ob überhaupt ein Kreis kühlen
          // kann, unabhängig davon ob die Kühlung gerade freigegeben ist.
          const rawAt = (index) => (parameters && typeof parameters[index] === 'number' ? parameters[index] : undefined);
          return {
            raw_mixer1_type: rawAt(PARAMETERS.P0042_MIXING_CIRCUIT1_TYPE),
            raw_mixer2_type: rawAt(PARAMETERS.P0130_MIXING_CIRCUIT2_TYPE),
            raw_mixer3_type: rawAt(PARAMETERS.P0780_MIXING_CIRCUIT3_TYPE),
            // Betriebszeit der Solaranlage in Sekunden: Nachweis für Solar,
            // siehe _updateCircuitTiles().
            raw_hours_solar: rawAt(PARAMETERS.P0882_SOLAR_OPERATION_HOURS),
            // Strom, den der Regler selbst zählt (Hundertstel-kWh), siehe
            // _updateEnergyTiles().
            raw_electricity_heating:  rawAt(PARAMETERS.P1136_HEAT_ENERGY_INPUT),
            raw_electricity_hotwater: rawAt(PARAMETERS.P1137_DHW_ENERGY_INPUT),
            // Raumeinheit und Regelungsart, nur für _logControllerConfig().
            raw_room_unit_type:       rawAt(PARAMETERS.P0033_ROOM_THERMOSTAT_TYPE),
            raw_heating_control_mode: rawAt(PARAMETERS.P0103_HEATING_CONTROL_CIRCUIT_MODE),
          };
        },
      });
      this.log(`Verbunden mit ${this._ip}:${this._port}`);
    } catch (err) {
      this.error('Verbindung fehlgeschlagen:', err.message);
      this._pump = null;
    }
  }

  // ─── Polling ───────────────────────────────────────────────────────────────

  // Gerät als nicht erreichbar markieren und "Gerät nicht erreichbar" auslösen —
  // nur beim Übergang, weitere Fehlschläge desselben Ausfalls feuern nicht
  // erneut. Poll-Fehler, Poll-Timeout und Watchdog laufen alle hierüber. Vorher
  // löste nur der Poll-Fehler den Trigger aus: ausgerechnet bei stillstehendem
  // Polling, dem Fall des Watchdogs, kam er nicht, "wieder erreichbar" aber
  // nach jeder Wiederherstellung.
  _markUnavailable(reason) {
    const wasAvailable = this.getAvailable();
    // Nach dem Ausfall ist der erste Kühlzählerstand nur Vergleichswert: Gegen
    // den Stand davor gälte als Kühlen, was während der Lücke lief.
    this._coolingCounter = coolingCounterState();
    this.setUnavailable(reason).catch(() => {});
    if (wasAvailable) this._triggerDeviceUnavailable.trigger(this, {}).catch(() => {});
  }

  _startWatchdog() {
    if (this._watchdogTimer) { clearInterval(this._watchdogTimer); this._watchdogTimer = null; }
    // Watchdog prüft alle 60s ob ein erfolgreicher Poll stattgefunden hat
    // Schwellwert: 3x Polling-Intervall
    const checkIntervalSec = Number(this.getSetting('watchdog_check_interval')) || 60;
    this._watchdogTimer = setInterval(() => {
      if (!this._lastSuccessfulPoll) return;
      const elapsed = Date.now() - this._lastSuccessfulPoll.getTime();
      const watchdogFactor = Number(this.getSetting('watchdog_threshold')) || 3;
      const threshold = this._pollInterval * watchdogFactor;
      if (elapsed > threshold) {
        const minutes = Math.round(elapsed / 60000);
        this.error(`Watchdog: Kein erfolgreicher Poll seit ${minutes} Minuten`);
        this._markUnavailable(this.homey.__('errors.watchdog') || `Keine Verbindung seit ${minutes} Min.`);
      }
    }, checkIntervalSec * 1000);
  }

  _startPolling() {
    this._stopPolling();
    this._timer = setInterval(() => this._doPoll(), this._pollInterval);
  }

  _stopPolling() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }

  // Effektiver Poll-Timeout in Sekunden. Der eingestellte Wert wird unter das
  // Poll-Intervall geklemmt: sind beide gleich (z.B. je 120s), öffnet der nächste
  // Timer-Tick eine zweite Verbindung, bevor die erste aufgegeben wurde — und der
  // Controller verträgt nur eine.
  _pollTimeoutSec() {
    const configured = Number(this.getSettings().watchdog_timeout) || 30;
    const ceiling    = Math.max(5, Math.floor(this._pollInterval / 1000) - 5);
    return Math.min(configured, ceiling);
  }

  // Verwirft das Pump-Objekt samt hängendem Socket.
  // luxtronik2 überschreibt .client und .receivy beim nächsten read() ungeprüft:
  // ein verspäteter Fehler des alten Sockets würde sonst den Callback des neuen
  // Polls abräumen. Listener vorher entfernen, damit der Callback des
  // aufgegebenen Polls nicht nachträglich noch feuert.
  _resetPump() {
    const sock = this._pump && this._pump.client;
    if (sock) {
      try { sock.removeAllListeners(); sock.destroy(); }
      catch (e) { this.error('Socket verwerfen fehlgeschlagen:', e.message); }
    }
    this._pump = null;
  }

  // Verbindung nur aufbauen wenn keine besteht. Ein Austausch des Pump-Objekts
  // während eines laufenden Polls verwaist dessen Socket — der bleibt dann für
  // immer offen und belegt den einzigen Verbindungsplatz des Controllers.
  _ensurePump() {
    if (!this._pump) this._connectPump();
    return !!this._pump;
  }

  // Setzt ein Inaktivitäts-Timeout auf den Socket, den luxtronik2 gerade geöffnet hat.
  // Die Bibliothek setzt selbst keines: antwortet die Wärmepumpe nach dem
  // Verbindungsaufbau nicht mehr, kommt weder 'data' noch 'error', der Callback
  // bleibt aus und der Socket offen. destroy(err) statt destroy() — nur mit
  // Fehlerargument emittiert der Socket 'error', worauf luxtronik2 den Callback
  // aufruft und der Poll sauber endet statt bis zum Backstop zu hängen.
  _guardSocket(sockName, timeoutMs, label) {
    const sock = this._pump && this._pump[sockName];
    if (!sock || typeof sock.setTimeout !== 'function') return;
    sock.setTimeout(timeoutMs, () => {
      this.error(`Socket-Timeout ${label} nach ${Math.round(timeoutMs / 1000)}s — Verbindung wird geschlossen`);
      try { sock.destroy(new Error(`Socket-Timeout nach ${Math.round(timeoutMs / 1000)}s`)); }
      catch (e) { this.error('Socket schliessen fehlgeschlagen:', e.message); }
    });
  }

  async _doPoll() {
    // Überlappende Polls verhindern: das Luxtronik-Protokoll verträgt keine parallelen
    // TCP-Verbindungen. Antwortet der Controller langsamer als das Poll-Intervall,
    // würde der Timer sonst eine zweite Verbindung öffnen.
    if (this._polling) {
      this.log('Poll übersprungen — vorheriger Poll läuft noch');
      return;
    }
    if (!this._ensurePump()) return;

    this._polling = true;
    const timeoutSec = this._pollTimeoutSec();
    const socketMs   = timeoutSec * 1000;
    // Backstop hinter dem Socket-Timeout: greift nur wenn selbst das Schliessen
    // des Sockets keinen Callback ausgelöst hat.
    const backstopMs = socketMs + 5000;

    return new Promise((resolve) => {
      let settled = false;
      // Gibt den Poll auf jedem Pfad frei — sonst bliebe _polling nach einem
      // ausbleibenden Callback dauerhaft true und das Polling wäre tot.
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this._pollTimeout) { clearTimeout(this._pollTimeout); this._pollTimeout = null; }
        this._polling = false;
        resolve();
      };

      if (this._pollTimeout) clearTimeout(this._pollTimeout);
      this._pollTimeout = setTimeout(() => {
        this._pollTimeout = null;
        this.error(`Poll-Timeout: Keine Antwort von der Wärmepumpe nach ${Math.round(backstopMs / 1000)}s`);
        this._markUnavailable(this.homey.__('errors.timeout') || `Keine Antwort (Timeout nach ${Math.round(backstopMs / 1000)}s)`);
        // Verbindung hart verwerfen: der Socket hängt und würde beim nächsten
        // Poll verwaisen statt geschlossen zu werden.
        this._resetPump();
        finish();
      }, backstopMs);

      this._pump.read((err, data) => {
        if (err) {
          this.error('Poll-Fehler:', err.message || err);
          this._markUnavailable(err.message || 'Verbindungsfehler');
          finish();
          return;
        }
        if (this._discardFaultyPoll()) { finish(); return; }
        const wasUnavail = !this.getAvailable();
        this.setAvailable().catch(() => {});
        if (wasUnavail) {
          this._triggerDeviceAvailable.trigger(this, {}).catch(() => {});
        }
        // Watchdog: Zeitstempel aktualisieren
        this._lastSuccessfulPoll = new Date();
        const tz = this.homey.clock.getTimezone();
        const timeStr = this._lastSuccessfulPoll.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: tz, hour12: false });
        this._setIfValid('last_poll', timeStr).catch(() => {});
        this._processData(data).then(() => {
          // Erstes erfolgreiches Lesen: ab jetzt dürfen onSettings-Handler schreiben
          if (!this._firstPollDone) {
            this._firstPollDone = true;
            this.log('Erster Poll abgeschlossen — onSettings-Schreibsperre aufgehoben');
          }
          finish();
        }).catch((e) => {
          this.error('Fehler bei Datenverarbeitung:', e.message);
          finish();
        });
      });

      // read() legt den Socket synchron an, er ist hier also bereits vorhanden.
      this._guardSocket('client', socketMs, '(Poll)');
    });
  }

  // ─── Datenverarbeitung ─────────────────────────────────────────────────────
  //
  // Echte Feldnamen des luxtronik2 npm-Pakets (snake_case):
  //   data.values.*       → Berechnete Werte / Sensoren
  //   data.parameters.*   → Einstellbare Parameter

  // Raumeinheit und Regelungsart ins Log, damit sie im Diagnosebericht stehen:
  // Davon hängt ab, ob die Heizungskorrektur (P0001) überhaupt der richtige
  // Hebel ist. Mit einer Smart- oder RBE-Plus-Raumeinheit gilt ein Raumsollwert
  // (P1148 — die Home-Assistant-Integration schreibt dann diesen statt P0001),
  // und im Festwert- oder Analog-Modus läuft keine Heizkurve, die eine
  // Korrektur verschieben könnte. Danach nur bei einer Änderung, damit das Log
  // nicht bei jedem Poll wächst.
  _logControllerConfig(p, v) {
    const line = controllerConfig(p.raw_room_unit_type, v.raw_rbe_version, p.raw_heating_control_mode);
    if (line === this._lastControllerConfig) return;
    this._lastControllerConfig = line;
    this.log(`Regler-Konfiguration: ${line}`);
  }

  // Geänderte Parameter ins Log: Ein Diagnosebericht zeigt dann, welches
  // Register eine Änderung am Bedienteil trifft und was der Regler aus einem
  // Schreibvorgang der App gemacht hat. Die erste Abfrage nach dem Start dient
  // nur als Vergleichsstand. Details und das Stummschalten laufender Zähler
  // in parameterChanges().
  _logParameterChanges() {
    const line = parameterChanges(this._lastRawParameters, this._rawParameters, this._parameterChangeState);
    this._lastRawParameters = this._rawParameters;
    if (line) this.log(`Parameteränderung: ${line}`);
  }

  async _processData(data) {
    const v = data.values     || {};
    const p = data.parameters || {};

    this._logControllerConfig(p, v);
    this._logParameterChanges();

    // Debug: vollständige Daten einmalig loggen
    if (!this._dataDumped) {
      this.log('=== Luxtronik Daten (Erstabfrage) ===');
      this.log('values:', JSON.stringify(v, null, 2));
      this.log('parameters:', JSON.stringify(p, null, 2));
      // Nach dem Dump, damit sie es in einen Diagnosebericht schafft, siehe startupSummary().
      this.log(`Zusammenfassung: ${startupSummary(v, this._rawParameters)}`);
      this._dataDumped = true;
    }

    // Debug-Daten für die Einstellungsseite speichern (Timer-Tabellen ausschliessen — zu gross)
    try {
      const debugParams = Object.fromEntries(
        Object.entries(p).filter(([k]) => !k.toLowerCase().includes('timertable'))
      );
      this.homey.settings.set('luxtronik_debug', {
        timestamp: new Date().toISOString(),
        values:     v,
        parameters: debugParams,
        // Alle Parameter roh, auch die ohne Namen — als reine Zahlenliste, die
        // Namen legt app.js einmal pro Start ab.
        rawParameters: this._rawParameters,
      });
    } catch (_e) { /* ignore */ }

    // ── Temperaturen (data.values) ───────────────────────────────────────────
    const outdoorTemp = this._n(v.temperature_outside);
    await this._triggerTemperatureChange(this._lastOutdoorTemp, outdoorTemp,
      this._triggerOutdoorTempDroppedBelow, this._triggerOutdoorTempRoseAbove);
    if (outdoorTemp !== null) this._lastOutdoorTemp = outdoorTemp;
    await this._setIfValid('measure_temp_outdoor',      outdoorTemp);
    await this._setIfValid('measure_temp_outdoor_avg',  this._n(v.temperature_outside_avg));
    const flowTemp = this._n(v.temperature_supply);
    await this._setIfValid('measure_temp_flow',         flowTemp);
    // Mirror → measure_temperature.heating (Thermostat-Widget Heizung Ist-Wert, kein Insights-Duplikat)
    await this._setIfValid('measure_temperature.heating', flowTemp);
    await this._setIfValid('measure_temp_return',       this._n(v.temperature_return));
    await this._setIfValid('measure_temp_return_target',this._n(v.temperature_target_return));
    await this._setIfValid('measure_temp_hotgas',       this._n(v.temperature_hot_gas));
    // Auf einer Anlage ohne Warmwasser null statt des Platzhalters 75 °C, siehe _hotWaterTemp()
    const hotWaterTemp = await this._hotWaterTemp(v);
    await this._showOrClear('measure_temp_hotwater', hotWaterTemp);
    // Mirror → built-in measure_temperature (Thermostat-Widget Ist-Wert, kein Insights-Duplikat)
    await this._showOrClear('measure_temperature', hotWaterTemp);
    // Thermische Desinfektion Dauerbetrieb: Wert aus Controller lesen
    if (p.thermal_desinfection_continuous_operation !== undefined) {
      const contActive = p.thermal_desinfection_continuous_operation === 1;
      await this._setIfValid('thermal_disinfection_continuous', contActive);
    }
    // Brauchwasser Schnellladung (Zuheizung): automatisch beenden wenn Zieltemperatur erreicht
    if (this._boostTimer && this.getCapabilityValue('hotwater_boost') === true) {
      const currentTemp = hotWaterTemp;
      // Für "Speicher voll?" den momentanen Zielwert des Reglers verwenden (values[18]),
      // nicht den konfigurierten Sollwert — sonst läuft der Boost bei Sperrzeit ins Leere.
      const targetTemp  = this._n(v.temperature_hot_water_target) ?? this.getCapabilityValue('target_temperature');
      if (currentTemp !== null && targetTemp !== null && currentTemp >= targetTemp) {
        this.log(`Schnelladung: Zieltemperatur ${targetTemp}°C erreicht (${currentTemp}°C) — beende automatisch`);
        // _endBoost() löst den Trigger selbst aus; ein zweiter Aufruf hier liess
        // Nutzerflows bei jedem automatischen Stopp doppelt laufen.
        this._writeFromPoll('Schnellladung beenden', () => this._stopHotwaterBoost());
      }
    }
    // Brauchwasser Schnellladung (Party): automatisch beenden wenn Zieltemperatur erreicht
    if (this._boostPartyTimer && this.getCapabilityValue('hotwater_boost_party') === true) {
      const currentTempP = hotWaterTemp;
      const targetTempP  = this._n(v.temperature_hot_water_target) ?? this.getCapabilityValue('target_temperature');
      if (currentTempP !== null && targetTempP !== null && currentTempP >= targetTempP) {
        this.log(`Schnellladung (Party): Zieltemperatur ${targetTempP}°C erreicht (${currentTempP}°C) — beende automatisch`);
        this._writeFromPoll('Schnellladung (Party) beenden', () => this._stopHotwaterBoostParty());
      }
    }
    // Thermische Desinfektion: automatisch deaktivieren wenn Zieltemperatur erreicht
    if (this.getCapabilityValue('thermal_disinfection_continuous') === true) {
      const tdiTarget = (this.getCapabilityValue('tdi_target_temperature') ?? 65) - 1;
      if (hotWaterTemp !== null && hotWaterTemp >= tdiTarget) {
        this._writeFromPoll('Desinfektion beenden', () => this._endThermalDisinfection(tdiTarget, hotWaterTemp));
      }
    }

    await this._setIfValid('measure_temp_hotwater_target', this._n(v.temperature_hot_water_target));
    const sourceIn  = this._temp(v.temperature_heat_source_in);
    const sourceOut = this._temp(v.temperature_heat_source_out);
    await this._setCapabilityConditional('measure_temp_source_in',  sourceIn,  sourceIn  !== null);
    await this._setCapabilityConditional('measure_temp_source_out', sourceOut, sourceOut !== null);
    // Ansaugluft / Zuluft (Luft-WP)
    // Ansaugluft nur bei Luft-WP vorhanden → nur anzeigen wenn Wert > 0
    const suctionAirTemp = this._n(v.Temp_Lueftung_Zuluft);
    await this._setCapabilityConditional('measure_temp_suction_air', suctionAirTemp, suctionAirTemp !== null && suctionAirTemp > 0);
    // Raumtemperatur (nur mit RBE-Raumdisplay — Capability nur anzeigen wenn Wert > 0)
    // Neuere Firmware liefert Ist/Soll auf Calc-Index 227/228 (via onProcessValues injiziert).
    // Fallback auf den Legacy-Key 'temperaturw_RFV' (Index 23, Tippfehler in luxtronik2) für
    // ältere Firmware. Index 23 liefert auf neueren Geräten nur −3.7 °C (kein Sensor).
    let roomTemp       = this._n(v.rbe_room_temperature);
    let roomTempTarget = this._n(v.rbe_room_temperature_target);
    if (roomTemp === null || roomTemp <= 0)             roomTemp       = this._n(v.temperaturw_RFV);
    if (roomTempTarget === null || roomTempTarget <= 0) roomTempTarget = this._n(v.Temperatur_RFV2);
    await this._setCapabilityConditional('measure_temp_room',        roomTemp,       roomTemp !== null && roomTemp > 0);
    await this._setCapabilityConditional('measure_temp_room_target', roomTempTarget, roomTempTarget !== null && roomTempTarget > 0);
    // Raumtemperatur-Flows: nur wenn der Raumfühler aktiv ist (Wert > 0).
    if (roomTemp !== null && roomTemp > 0) {
      await this._triggerTemperatureChange(this._lastRoomTemp, roomTemp,
        this._triggerRoomTempDroppedBelow, this._triggerRoomTempRoseAbove);
      this._lastRoomTemp = roomTemp;
    }

    // ── Volumenstrom ─────────────────────────────────────────────────────────
    // Durchfluss_WQ: Rohwert vom Controller direkt in l/h (keine Umrechnung nötig)
    // flowRate (Index 155): ebenfalls direkt in l/h
    const flowRaw = v.Durchfluss_WQ;
    if (flowRaw !== undefined && flowRaw !== 'no') {
      await this._setIfValid('measure_volume_flow', this._n(flowRaw));
    } else if (v.flowRate !== undefined && v.flowRate !== 'no' && v.flowRate !== 'inconsistent') {
      await this._setIfValid('measure_volume_flow', this._n(v.flowRate));
    }

    // ── Energie (kWh) ────────────────────────────────────────────────────────
    // Nicht jede Anlage hat einen Wärmemengenzähler. Fehlt er, meldet die
    // Steuerung dauerhaft 0 kWh, während die Betriebsstunden längst hochlaufen -
    // auf dem Gerät, an dem das geprüft wurde, 0 kWh gegen 26827 Stunden
    // Heizbetrieb. Als "0 kWh" angezeigt sieht das aus wie eine Messung.
    await this._updateEnergyTiles(v, p);

    // ── Zusätzliche Zähler und Fühler ────────────────────────────────────────
    // Zähler, die jede Steuerung führt: immer anzeigen.
    await this._setIfValid('measure_hours_total',       this._hours(v.raw_hours_total));
    await this._setIfValid('measure_hours_zwe',         this._hours(v.raw_hours_zwe));
    await this._setIfValid('measure_starts_compressor', this._n(v.raw_starts_compressor));

    // Hardware, die längst nicht jedes Gerät hat: nur anzeigen, wenn der
    // Regler etwas anderes als null meldet. Ältere Geräte ohne LIN-Bus liefern
    // für Drücke und Ansaugfühler durchgehend 0, ein zweiter Verdichter fehlt
    // auf Einverdichter-Geräten ganz.
    const optional = [
      ['measure_hours_compressor2',       this._hours(v.raw_hours_compressor2)],
      ['measure_pressure_high',           this._scaled(v.raw_pressure_high, 100)],
      ['measure_pressure_low',            this._scaled(v.raw_pressure_low, 100)],
      ['measure_temp_suction_evaporator', this._scaled(v.raw_suction_evaporator, 10)],
      ['measure_temp_suction_compressor', this._scaled(v.raw_suction_compressor, 10)],
      ['measure_heat_output',             this._n(v.raw_heat_output)],
      ['measure_flow_heat_source',        this._n(v.raw_flow_heat_source)],
    ];
    for (const [capability, value] of optional) {
      await this._setCapabilityConditional(capability, value, await this._hardwarePresent(capability, value));
    }

    // Mischkreise und Solaranlage: nur, was die Anlage hat.
    await this._updateCircuitTiles(v, p);

    // ── Betriebsstunden ──────────────────────────────────────────────────────
    // luxtronik2 liefert Stunden direkt als Zahl
    await this._setIfValid('measure_hours_compressor', this._n(v.hours_compressor1));
    await this._setIfValid('measure_hours_heating',    this._n(v.hours_heating));
    await this._setIfValid('measure_hours_hotwater',   this._n(v.hours_warmwater));

    // ── Kühlung ───────────────────────────────────────────────────────────────
    // FreigabKuehl: 0 = gesperrt, 1 = freigegeben (Controller-Flag)
    // cooling_visibility: 'auto' | 'show' | 'hide'
    // Kühlung erkennen. Die Freigabe allein reicht nicht: sie ist 0, solange
    // die Steuerung gerade nicht kühlen darf, auch auf einem Gerät das es
    // könnte - dann verschwanden die Kühl-Capabilities. Die
    // Home-Assistant-Integration wertet stattdessen aus, ob je gekühlt wurde
    // (Betriebsstundenzähler, kann nicht zurückgehen) oder ob ein Mischkreis
    // als kühlfähig konfiguriert ist. Beides kommt hier als zusätzlicher
    // Nachweis dazu; erkannt bleibt erkannt, siehe _coolingDetected().
    const coolingDetected    = await this._coolingDetected(v, p);
    const coolingVisibility  = this.getSetting('cooling_visibility') ?? 'auto';
    const showCooling =
      coolingVisibility === 'show' ||
      (coolingVisibility === 'auto' && coolingDetected);
    await this._setCapabilityConditional('measure_hours_cooling',   this._n(v.hours_cooling), showCooling);
    await this._setCapabilityConditional('cooling_release_temp_cap', this._n(p.cooling_release_temperature), showCooling);
    await this._setCapabilityConditional('cooling_inlet_temp_cap',   this._n(p.cooling_inlet_temp),          showCooling);
    if (showCooling) {
      const coolingModeRaw = this._int(p.cooling_operation_mode);
      const coolingMode = coolingModeRaw === 1 ? 1 : 0;
      const coolingModeStr = String(coolingMode);
      await this._setCapabilityConditional('cooling_operation_mode', coolingModeStr, true);
      if (this._lastCoolingMode !== null && this._lastCoolingMode !== coolingModeStr) {
        const labelEn = coolingMode === 1 ? 'Automatic' : 'Off';
        const labelDe = coolingMode === 1 ? 'Automatik' : 'Aus';
        await this._triggerCoolingModeChanged.trigger(this, { mode: labelEn }).catch(() => {});
        await this._notify(this._tl(`❄️ Kühlbetrieb: ${labelDe}`, `❄️ Cooling mode: ${labelEn}`));
      }
      this._lastCoolingMode = coolingModeStr;
    } else {
      await this._setCapabilityConditional('cooling_operation_mode', null, false);
    }

    // ── Wärmepumpen-Status ───────────────────────────────────────────────────
    // state3 = detaillierter Betriebsstatus; state1 = grober Status (für Fehler).
    // Steht state3 auf Heizbetrieb, entscheidet die Betriebsart WP_BZ_akt
    // (C0080), siehe effectiveStateCode(): Manche Regler ändern state3 nie.
    const rawState  = effectiveStateCode(v.heatpump_state3, v.WP_BZ_akt);
    const state1    = v.heatpump_state1;
    let stateSlug = (state1 === HEATPUMP_STATE1_ERROR)
      ? 'off'
      : (HEATPUMP_STATE_MAP[rawState] ?? 'unknown');
    // Kühlbetrieb-Erkennung: Manche Steuerungen (z. B. MSW2-6S) melden
    // Kühlbetrieb nicht als state3=10 ('Kühlbetrieb'), sondern als state3=0
    // ('Heizbetrieb'). Ob gekühlt wird, sagt dann der Kühlzähler, nicht die
    // Freigabe FreigabKuehl: Die stand auf einer Anlage ohne eine einzige
    // Kühlstunde dauerhaft auf 1, und der Status zeigte beim Heizen „Kühlen“.
    // Nur der generische Status state3=0 wird überschrieben; spezifische
    // Heizmodi (17 Elektr. Zusatzheizung, 18 Verdichter heizt auf) bleiben
    // 'heating'.
    const coolingRuns = this._coolingRuns(v);
    if (coolingRuns && stateSlug === 'heating' && rawState === 0) {
      stateSlug = 'cooling';
    }
    if (stateSlug !== this._lastState) {
      await this._setIfValid('heatpump_state', stateSlug);
      if (this._lastState !== null) {
        await this._triggerStateChanged.trigger(this, { state: stateSlug }).catch(() => {});
        // Fehlt die Sprache, Englisch statt des internen Namens ("heating").
        const labels = STATE_TIMELINE_LABELS[stateSlug] || {};
        const stateLabel = labels[this.homey.i18n.getLanguage()] || labels.en || stateSlug;
        // Abschaltbar (Forum, Ronald): Statuswechsel kommen bei jedem Takt.
        // Fehlt die Einstellung (Gerät älter als sie), bleibt es wie bisher an.
        if (this.getSetting('timeline_state_changes') !== false) {
          await this._notify(this._tl(`🔄 Betriebsart: ${stateLabel}`, `🔄 State: ${stateLabel}`));
        }
      }
      this._lastState = stateSlug;
    }

    // ── Wärmepumpen-Status als Emoji (Geräteanzeige / Indicator) ─────────────
    const stateStringVal = STATE_EMOJI[stateSlug] ?? '❓';
    await this._setIfValid('heatpump_state_string', stateStringVal);

    // ── Virtueller Leistungssensor ───────────────────────────────────────────
    // measure_power wird dynamisch hinzugefügt/entfernt je nach Einstellung.
    // Die Watt folgen dem Verdichter, nicht nur dem Status: Steht er beim
    // Heizen noch, gilt der Stand-by-Wert, siehe powerState().
    const powerSlug = powerState(stateSlug, {
      compressor:       v.raw_compressor,
      compressor2:      v.raw_compressor2,
      additionalHeater: v.raw_additional_heater,
    });
    this._lastPowerState = powerSlug;
    const powerEnabled = this.getSetting('power_sensor_enabled') === true;
    if (powerEnabled) {
      if (!this.hasCapability('measure_power')) {
        try {
          await this.addCapability('measure_power');
          await this.setCapabilityOptions('measure_power', { approximated: true });
        } catch (e) { this.error('addCapability measure_power:', e.message); }
      }
      const watts = Number(this.getSetting(`power_${powerSlug}`)) || 0;
      await this._setIfValid('measure_power', watts);
    } else if (this.hasCapability('measure_power')) {
      try { await this.removeCapability('measure_power'); }
      catch (e) { this.error('removeCapability measure_power:', e.message); }
    }

    // ── Kumulierter Energiezähler (meter_power) ──────────────────────────────
    // Nur aktiv wenn power_sensor_enabled=true UND Heizen/Warmwasser/Standby > 0
    const meterActive = this._meterPowerActive();
    if (meterActive) {
      if (!this.hasCapability('meter_power')) {
        try { await this.addCapability('meter_power'); }
        catch (e) { this.error('addCapability meter_power:', e.message); }
      }
      const now = Date.now();
      if (this._lastPollTime !== null) {
        // Lücke deckeln: nach einem Verbindungsausfall ist der Betriebszustand während
        // der Lücke unbekannt. Ohne Deckel würde eine 6h-Unterbrechung "6h × aktuelle Watt"
        // in den Zähler schreiben und das Energie-Dashboard dauerhaft verfälschen.
        const maxGapMs     = this._pollInterval * 2;
        const gapMs        = now - this._lastPollTime;
        const elapsedMs    = Math.min(gapMs, maxGapMs);
        // Erst ab spürbarem Überhang loggen und mit Nachkommastelle ausgeben:
        // auf ganze Minuten gerundet lasen sich Lücke und Deckel identisch
        // ("Lücke von 4 min auf 4 min begrenzt") und die Meldung sagte nichts aus.
        if (gapMs > maxGapMs * 1.1) {
          this.log(`Energiezähler: Lücke von ${(gapMs / 60000).toFixed(1)} min auf ${(maxGapMs / 60000).toFixed(1)} min begrenzt`);
        }
        const elapsedHours = elapsedMs / 3600000;
        const watts        = Number(this.getSetting(`power_${powerSlug}`)) || 0;
        const kwhIncrement = watts * elapsedHours / 1000;
        const currentKwh   = (await this.getStoreValue('meter_power_kwh')) || 0;
        const newKwh       = Math.round((currentKwh + kwhIncrement) * 10000) / 10000;
        await this.setStoreValue('meter_power_kwh', newKwh);
        await this._setIfValid('meter_power', newKwh);
      }
      this._lastPollTime = now;
    } else {
      this._lastPollTime = null;
      if (this.hasCapability('meter_power')) {
        try { await this.removeCapability('meter_power'); }
        catch (e) { this.error('removeCapability meter_power:', e.message); }
      }
    }

    // ── Fehler ───────────────────────────────────────────────────────────────
    // heatpump_state1 === 4 bedeutet: Steuerung befindet sich AKTUELL im Fehlerzustand
    // v.errors enthält die letzten 5 Fehler aus dem Protokoll (auch alte, behobene Fehler)
    // → nur state1 === 4 ist zuverlässig für einen aktiven Fehler
    const hasError = (v.heatpump_state1 === 4);
    await this._setIfValid('alarm_generic', hasError);

    // Abschaltgrund und letzter Fehler aus den Ringpuffern der Steuerung.
    // Diagnose-Werte: sie sagen, warum die Wärmepumpe gerade nicht läuft bzw.
    // was zuletzt schiefging - unabhängig von alarm_generic, das nur den
    // aktuellen Fehlerzustand abbildet.
    // Nur Einträge, die der Regler auch geschrieben haben kann — ein nie
    // beschriebenes Protokoll enthält Zufallswerte, siehe plausibleLogEntries().
    const lastSwitchoff = newestEntry(plausibleLogEntries(v.switch_off, 0, 99));
    if (!lastSwitchoff && Array.isArray(v.switch_off)) await this._showOrClear('switchoff_reason', null);
    if (lastSwitchoff) {
      // Die Bibliothek kennt nur die Codes 0-9 und nur auf Deutsch; für alles
      // darüber hinaus greift die übersetzte Tabelle aus lib/luxtronik-codes.
      const translated = switchoffReason(lastSwitchoff.code, this.homey.i18n.getLanguage());
      const reason = translated || lastSwitchoff.message;
      // Code 4 ist in der Steuerung unbelegt: Tabelle und Bibliothek liefern
      // dafür beide einen leeren Text. _setIfValid filtert leere Strings nicht,
      // die Kachel bekäme also eine leere Zeile. Lieber nichts anzeigen.
      if (reason) await this._setIfValid('switchoff_reason', reason);
    }

    // Fehlercodes des Reglers liegen zwischen 701 und 807 (Liste der
    // Home-Assistant-Integration); 700–999 lässt Platz für neuere. Den Text
    // liefert lib/luxtronik-errors in der Sprache des Nutzers: Die Bibliothek
    // kennt weniger Codes und hat nur deutsche Texte.
    const lastError = newestEntry(plausibleLogEntries(v.errors, 700, 999));
    const lastErrorText = lastError ? `${lastError.code} - ${errorText(lastError.code, this.homey.i18n.getLanguage())}` : null;
    if (lastError || Array.isArray(v.errors)) {
      await this._showOrClear('error_reason', lastErrorText);
    }
    // Heizungs-Status – über den Zustandscode (C0119, bei Heizbetrieb ergänzt
    // um C0080, siehe oben) statt über den Text der Bibliothek, siehe
    // EXTENDED_STATES in lib/luxtronik-codes.
    if (typeof rawState === 'number') {
      const lang = this.homey.i18n.getLanguage();
      const code = rawState;
      let heatingLabel = extendedState(code, lang);

      if (code === 6 && v.raw_screed_level !== undefined) {
        // Estrichprogramm: Stufe und Solltemperatur anhängen
        const levelWord = { de: 'Stufe', nl: 'Stap', fr: 'Étape' }[lang] || 'Level';
        heatingLabel += ` ${levelWord} ${v.raw_screed_level} - ${v.raw_screed_temp / 10} °C`;
      } else if (code === 7) {
        // Abtauen: Untertyp aus den Rohregistern bestimmen
        const variant = defrostVariant({
          defrostValve: v.raw_defrost_valve,
          compressor:   v.raw_compressor,
          pumpFlow:     v.raw_pump_flow,
        });
        heatingLabel = defrostState(variant, lang) || heatingLabel;
      }

      // Kühlbetrieb überschreibt 'Heizbetrieb', gleiche Regel wie bei
      // heatpump_state oben.
      if (coolingRuns && code === 0) {
        heatingLabel = extendedState(10, lang) || heatingLabel;
      }

      // Unbekannter Code: auf den Text der Bibliothek zurückfallen
      if (heatingLabel === null && v.heatpump_extendet_state_string !== undefined) {
        heatingLabel = String(v.heatpump_extendet_state_string);
      }
      await this._setIfValid('heating_state_string', heatingLabel);
    }
    // Warmwasser-Status – via HOTWATER_STATES übersetzt
    if (v.opStateHotWaterString !== undefined) {
      const raw   = String(v.opStateHotWaterString);
      const lang  = this.homey.i18n.getLanguage();
      const entry = HOTWATER_STATES[raw];
      await this._setIfValid('hotwater_state_string', entry ? (entry[lang] ?? entry.en) : raw);
    }
    await this._reportNewErrors(v);
    if (!hasError && this._lastErrorState === true) {
      await this._triggerErrorCleared.trigger(this, {}).catch(() => {});
      await this._notify(this._tl('✅ Fehler behoben', '✅ Error cleared'));
    }
    this._lastErrorState = hasError;

    // ── Firmware-Version ─────────────────────────────────────────────────────
    if (v.firmware && v.firmware !== '') {
      await this._setIfValid('firmware_version', String(v.firmware));
    }

    // ── Betriebsmodus aus data.parameters ────────────────────────────────────
    const heatingMode = this._int(p.heating_operation_mode);
    if (heatingMode !== null) {
      const modeStr = String(heatingMode);
      await this._setIfValid('heating_operation_mode', modeStr);
      if (this._lastHeatingMode !== null && this._lastHeatingMode !== modeStr) {
        await this._triggerHeatingModeChanged.trigger(this, { mode: OPERATION_MODE_LABELS[heatingMode] ?? modeStr }).catch(() => {});
        const labelEn = OPERATION_MODE_LABELS[heatingMode] ?? modeStr;
        const labelDe = OPERATION_MODE_LABELS_DE[heatingMode] ?? modeStr;
        await this._notify(this._tl(`🌡️ Heizung Betriebsart: ${labelDe}`, `🌡️ Heating mode: ${labelEn}`));
      }
      this._lastHeatingMode = modeStr;
    }

    const warmwaterMode = this._int(p.warmwater_operation_mode);
    if (warmwaterMode !== null) {
      const modeStr = String(warmwaterMode);
      await this._setIfValid('warmwater_operation_mode', modeStr);
      if (this._lastWarmwaterMode !== null && this._lastWarmwaterMode !== modeStr) {
        await this._triggerWarmwaterModeChanged.trigger(this, { mode: OPERATION_MODE_LABELS[warmwaterMode] ?? modeStr }).catch(() => {});
        const labelEn = OPERATION_MODE_LABELS[warmwaterMode] ?? modeStr;
        const labelDe = OPERATION_MODE_LABELS_DE[warmwaterMode] ?? modeStr;
        await this._notify(this._tl(`💧 Warmwasser Betriebsart: ${labelDe}`, `💧 Hot water mode: ${labelEn}`));
      }
      this._lastWarmwaterMode = modeStr;
      await this._superviseBoost(warmwaterMode);
    }

    // Heizungs-Temperaturkorrektur: p.heating_temperature (lesen), schreiben mit 'heating_target_temperature'
    const heatingCorr = this._n(p.heating_temperature);
    // Mirror → target_temperature.heating (Thermostat-Widget Heizung Soll)
    await this._setIfValid('target_temperature.heating', heatingCorr);

    // Brauchwasser-Solltemperatur: MUSS aus den Parametern kommen (symmetrisch zum Schreiben).
    // Achtung Namenskollision in luxtronik2: v.temperature_hot_water_target (values[18], Kalkulation #25)
    // ist der MOMENTANE Zielwert des Reglers und sinkt bei Sperrzeit, WW-Zeitprogramm (Parameter 405–505)
    // oder Betriebsart "Aus" — als Thermostat-Sollwert unbrauchbar.
    // Angezeigt wird das Register, das der Regler mit dieser Firmware auswertet
    // und die App auch schreibt, siehe hotWaterSetpoint().
    const ww105 = this._n(p.temperature_hot_water_target);   // Parameter 105
    const ww2   = this._n(p.warmwater_temperature);          // Parameter 2
    const wwSetpoint = hotWaterSetpoint(this.getCapabilityValue('firmware_version'), ww2, ww105);
    await this._setIfValid('target_temperature', wwSetpoint);
    await this._syncHotWaterDial(wwSetpoint);
    await this._syncSetting('hotwater_max_temp', 'hotwater_max_temp_setting', hotWaterMaximum(this._rawParameters));

    // Thermische Desinfektion Soll (TDI): parameter 47 = temperature_hot_water_limit
    const tdiVal = this._n(p.temperature_hot_water_limit);
    await this._setIfValid('tdi_target_temperature', tdiVal);
    await this._syncSetting('tdi_target_temperature', 'tdi_setpoint_setting', tdiVal);

    // Heizgrenze: parameter 700 = thresholdHeatingLimit (raw / 10)
    const heatingLimitVal = this._n(p.thresholdHeatingLimit);
    await this._setIfValid('heating_limit', heatingLimitVal);
    await this._syncSetting('heating_limit', 'heating_limit_setting', heatingLimitVal);

    // Max. Aussentemperatur: parameter 91 = temperature_outdoor_max (raw / 10)
    const outdoorTempMaxVal = this._n(p.temperature_outdoor_max);
    await this._setIfValid('outdoor_temp_max', outdoorTempMaxVal);
    await this._syncSetting('outdoor_temp_max', 'outdoor_temp_max_setting', outdoorTempMaxVal);

    // Warmwasser-Hysterese: parameter 74 = hotWaterTemperatureHysteresis (raw / 10)
    const hotwaterHystVal = this._n(p.hotWaterTemperatureHysteresis);
    await this._setIfValid('hotwater_hysteresis', hotwaterHystVal);
    await this._syncSetting('hotwater_hysteresis', 'hotwater_hysteresis_setting', hotwaterHystVal);

    // Rücklauf-Hysterese: parameter 88 = returnTemperatureHysteresis (raw / 10)
    // Nur vorhanden wenn heatpumpVisibility[93] === 1, sonst 'no'
    const returnHyst = p.returnTemperatureHysteresis;
    const returnHystVal = this._n(returnHyst);
    await this._setCapabilityConditional(
      'return_temp_hysteresis',
      returnHystVal,
      returnHyst !== undefined && returnHyst !== 'no' && returnHystVal !== null,
    );
    await this._syncSetting('return_temp_hysteresis', 'return_temp_hysteresis_setting', returnHystVal);

    // ── Heizkurve (bedingt: sichtbar wenn heatpumpVisibility[207] === 1) ────────
    // p.heating_curve_end_point gibt 'no' zurück wenn Parameter nicht verfügbar ist
    const hcEndpoint = this._n(p.heating_curve_end_point);
    await this._setCapabilityConditional('heating_curve_endpoint', hcEndpoint, hcEndpoint !== null);
    await this._syncSetting('heating_curve_endpoint', 'heating_curve_endpoint_setting', hcEndpoint);
    const hcOffset = this._n(p.heating_curve_parallel_offset);
    await this._setCapabilityConditional('heating_curve_offset', hcOffset, hcOffset !== null);
    await this._syncSetting('heating_curve_offset', 'heating_curve_offset_setting', hcOffset);
    const mk1Endpoint = this._n(p.mk1_curve_end_point);
    await this._setCapabilityConditional('mk1_curve_endpoint', mk1Endpoint, mk1Endpoint !== null);
    await this._syncSetting('mk1_curve_endpoint', 'mk1_curve_endpoint_setting', mk1Endpoint);
    const mk1Offset = this._n(p.mk1_curve_parallel_offset);
    await this._setCapabilityConditional('mk1_curve_offset', mk1Offset, mk1Offset !== null);
    await this._syncSetting('mk1_curve_offset', 'mk1_curve_offset_setting', mk1Offset);

    // ── Betriebsgrenzen Aussentemperatur ─────────────────────────────────────────
    const outdoorTempMinVal = this._n(p.temperature_outdoor_min);
    await this._setIfValid('outdoor_temp_min', outdoorTempMinVal);
    await this._syncSetting('outdoor_temp_min', 'outdoor_temp_min_setting', outdoorTempMinVal);
    const tempSetbackVal = this._n(p.thresholdTemperatureSetBack);
    await this._setIfValid('temp_setback_limit', tempSetbackVal);
    await this._syncSetting('temp_setback_limit', 'temp_setback_limit_setting', tempSetbackVal);

    // ── Heizkreis-Temperaturgrenzen ───────────────────────────────────────────────
    const supplyLimitVal = this._n(p.temperature_supply_limit);
    await this._setIfValid('supply_temp_limit', supplyLimitVal);
    await this._syncSetting('supply_temp_limit', 'supply_temp_limit_setting', supplyLimitVal);
    const returnLimitVal = this._n(p.temperature_return_limit);
    await this._setIfValid('return_temp_limit', returnLimitVal);
    await this._syncSetting('return_temp_limit', 'return_temp_limit_setting', returnLimitVal);
    const returnMinVal = this._n(p.returnTemperatureTargetMin);
    await this._setIfValid('return_temp_min', returnMinVal);
    await this._syncSetting('return_temp_min', 'return_temp_min_setting', returnMinVal);

    // ── Absenkung ─────────────────────────────────────────────────────────────────
    const deltaHeatingVal = this._n(p.deltaHeatingReduction);
    await this._setIfValid('delta_heating_reduction', deltaHeatingVal);
    await this._syncSetting('delta_heating_reduction', 'delta_heating_reduction_setting', deltaHeatingVal);
    const deltaMk1Val = this._n(p.deltaMk1Reduction);
    await this._setIfValid('delta_mk1_reduction', deltaMk1Val);
    await this._syncSetting('delta_mk1_reduction', 'delta_mk1_reduction_setting', deltaMk1Val);

    // ── Zuheizer / 2. Verdichter ──────────────────────────────────────────────────
    const tempZweVal = this._n(p.temperature_ZWE_possible);
    await this._setIfValid('temp_zwe_enable', tempZweVal);
    await this._syncSetting('temp_zwe_enable', 'temp_zwe_enable_setting', tempZweVal);
    const temp2ndHeatVal = this._n(p.heatingTemperatureOutside2ndCompressor);
    await this._setIfValid('temp_2nd_comp_heating', temp2ndHeatVal);
    await this._syncSetting('temp_2nd_comp_heating', 'temp_2nd_comp_heating_setting', temp2ndHeatVal);
    const temp2ndHwVal = this._n(p.hotwaterTemperatureForerun2ndCompressor);
    await this._setIfValid('temp_2nd_comp_hotwater', temp2ndHwVal);
    await this._syncSetting('temp_2nd_comp_hotwater', 'temp_2nd_comp_hotwater_setting', temp2ndHwVal);

    // ── Kühlung Temperaturen — Sync in Device Settings (nur wenn sichtbar) ───────
    if (showCooling) {
      await this._syncSetting('cooling_release_temp_cap', 'cooling_release_temp_setting', this._n(p.cooling_release_temperature));
      await this._syncSetting('cooling_inlet_temp_cap',   'cooling_inlet_temp_setting',   this._n(p.cooling_inlet_temp));
    }
  }

  // ─── Setzer ────────────────────────────────────────────────────────────────

  // "Betriebsart geändert" meldet die Bestätigungsabfrage nach dem Schreiben,
  // einmal und mit Timeline-Eintrag, wie bei einer Änderung am Bedienteil.
  // Lösten auch die Setzer aus, kam jede Änderung aus der App doppelt, bei
  // einer Schnellladung viermal.
  async _setHeatingOperationMode(mode) {
    if (mode < 0 || mode > 4) throw new Error(`Ungültiger Heizungs-Modus: ${mode}`);
    this._setWriteProtect('heating_operation_mode', 120000);
    await this._write('heating_operation_mode', mode);
    await this.setCapabilityValue('heating_operation_mode', String(mode));
  }

  async _setWarmwaterOperationMode(mode) {
    if (mode < 0 || mode > 4) throw new Error(`Ungültiger Brauchwasser-Modus: ${mode}`);
    this._setWriteProtect('warmwater_operation_mode', 120000);
    await this._write('warmwater_operation_mode', mode);
    await this.setCapabilityValue('warmwater_operation_mode', String(mode));
  }

  async _setCoolingOperationMode(mode) {
    if (mode !== 0 && mode !== 1) throw new Error(`Ungültiger Kühlbetrieb-Modus: ${mode}`);
    this.log(`Setze Kühlbetrieb-Betriebsart: ${mode} (${mode === 1 ? 'Automatik' : 'Aus'})`);
    this._setWriteProtect('cooling_operation_mode', 120000);
    await this._write('cooling_operation_mode', mode);
    await this.setCapabilityValue('cooling_operation_mode', String(mode)).catch(() => {});
    const label = mode === 1 ? 'Automatic' : 'Off';
    await this._triggerCoolingModeChanged.trigger(this, { mode: label }).catch(() => {});
    this._lastCoolingMode = String(mode);
  }

  // In Zehnteln, wie P0001 sie speichert. Das Bedienteil verstellt die Korrektur
  // in 0.5-K-Schritten, eine LWC mit V1.89.0 hielt aber auch -0.7 und hob das
  // Rücklauf-Soll entsprechend an. Hält ein Regler den Wert nicht, scheitert
  // _write() am Zurücklesen.
  async _setHeatingTemperatureCorrection(value) {
    const clamped = Math.min(5, Math.max(-5, Math.round(value * 10) / 10));
    this.log(`Setze Heizungs-Temperaturkorrektur: ${clamped} °C`);
    this._setWriteProtect('heating_temperature_correction', 120000);
    this._setWriteProtect('target_temperature.heating', 120000);
    await this._write('heating_target_temperature', clamped);
    await this.setCapabilityValue('heating_temperature_correction', clamped).catch(() => {});
    await this.setCapabilityValue('target_temperature.heating', clamped).catch(() => {});
  }


  // Schreibt in das Register, das der Regler mit dieser Firmware auswertet
  // (siehe hotWaterTargetParameter()), und höchstens seine "Max. WW-Temp."
  // (P0973): Einen höheren Wert setzt er selbst auf die Grenze herab, und das
  // Zurücklesen meldete dann "nicht übernommen".
  async _setWarmwaterTargetTemperature(value) {
    const maximum = hotWaterMaximum(this._rawParameters);
    const clamped = clampHotWaterTarget(value, maximum);
    const legacy = hotWaterTargetParameter(this.getCapabilityValue('firmware_version')) === PARAMETERS.P0002_DHW_TARGET_TEMPERATURE;
    if (maximum !== null && value > maximum) this.log(`Brauchwasser Soll-Temperatur ${value} °C auf Max. WW-Temp. ${maximum} °C begrenzt`);
    this.log(`Setze Brauchwasser Soll-Temperatur: ${clamped} °C (Parameter ${legacy ? '2 und 105' : '105'})`);
    await this.setCapabilityValue('target_temperature', clamped).catch(() => {});
    this._setWriteProtect('target_temperature', 120000);
    await this._write(legacy ? 'warmwater_target_temperature' : 'temperature_hot_water_target', clamped);
    // Firmware vor x.88.3 wertet P0002 aus, "Deckung WP". Senkt der Regler es
    // ab, weil die Wärmepumpe den Wert nicht erreicht, hebt er es danach nur
    // bis zum Wunschwert P0105 wieder an (Betriebsanleitung, BenPru/luxtronik
    // #793). Deshalb dort auch P0105 setzen, wie es das Bedienteil tut. Ob die
    // Aktion gelingt, entscheidet P0002; hält der Regler P0105 nicht, steht das
    // im Schreibprotokoll.
    if (legacy) {
      await this._writeChecked('temperature_hot_water_target', clamped)
        .catch((e) => this.error('Wunschwert P0105 nicht geschrieben:', e.message));
    }
    // Begrenzt: Nach der Aktion kann auf der Kachel der verlangte Wert stehen.
    // Ohne Schreibschutz zeigt die Abfrage gleich nach dem Schreiben den echten.
    if (clamped !== value) this._setWriteProtect('target_temperature', 0);
    this.log(`Brauchwasser Soll-Temperatur erfolgreich gesendet: ${clamped} °C`);
  }

  // Führt die Obergrenze des Warmwasser-Thermostats der "Max. WW-Temp." nach,
  // siehe hotWaterDialMaximum(): Der Drehregler soll nicht mehr anbieten, als
  // der Regler annimmt. setCapabilityOptions() ist teuer und baut Flow-Karten
  // neu auf, deshalb nur, wenn sich die Grenze ändert. Bereich, Schrittweite
  // und Titel bleiben, auch falls getCapabilityOptions() sie nicht mitliefert,
  // wie beim Titelabgleich in onInit().
  async _syncHotWaterDial(setpoint) {
    if (!this._rawParameters) return;
    const max = hotWaterDialMaximum(hotWaterMaximum(this._rawParameters), setpoint);
    let current = null;
    try { current = this.getCapabilityOptions('target_temperature'); } catch (e) { current = null; }
    if (this._hotWaterDialMax === undefined) this._hotWaterDialMax = current ? current.max : null;
    if (max === this._hotWaterDialMax) return;
    // Vor dem Aufruf merken: Scheitert er, nicht bei jeder Abfrage erneut.
    this._hotWaterDialMax = max;
    const driver = ((this.homey.manifest && this.homey.manifest.drivers) || []).find((d) => d.id === this.driver.id) || {};
    const defaults = (driver.capabilitiesOptions || {}).target_temperature || {};
    this.log(`Warmwasser-Thermostat: Obergrenze ${max} °C`);
    try { await this.setCapabilityOptions('target_temperature', { ...defaults, ...(current || {}), max }); }
    catch (e) { this.error('Obergrenze des Warmwasser-Thermostats nicht gesetzt:', e.message); }
  }

  // "Max. WW-Temp." (P0973, Installateur-Einstellung), in ganzen Grad wie in
  // der Windows-App. Begrenzung des Warmwasser-Solls und Ende des Thermostats
  // richten sich danach, sobald der Wert zurückgelesen ist, siehe
  // hotWaterMaximum(). Der Schreibschutz läuft unter einem eigenen Namen, da
  // die Einstellung keine Kachel hat.
  async _setHotwaterMaxTemp(value) {
    const clamped = Math.min(65, Math.max(30, Math.round(value)));
    this.log(`Setze Max. Warmwassertemperatur: ${clamped} °C (Parameter 973)`);
    this._setWriteProtect('hotwater_max_temp', 120000);
    await this._writeRaw(PARAMETERS.P0973_MAX_DHW_TEMPERATURE, clamped * 10);
    this.log(`Max. Warmwassertemperatur erfolgreich gesendet: ${clamped} °C`);
  }

  async _setTdiTargetTemperature(value) {
    // parameter 47 = temperature_hot_water_limit; kein Named-Write in luxtronik2 → _writeRaw
    const clamped = Math.min(80, Math.max(50, Math.round(value * 2) / 2));
    this.log(`Setze TDI-Solltemperatur: ${clamped} °C (parameter 47)`);
    this._setWriteProtect('tdi_target_temperature', 120000);
    await this._writeRaw(47, Math.round(clamped * 10));
    this.log(`TDI-Solltemperatur erfolgreich gesendet: ${clamped} °C`);
  }

  async _setHotwaterHysteresis(value) {
    const clamped = Math.min(10, Math.max(0.5, Math.round(value * 2) / 2));
    this.log(`Setze Warmwasser-Hysterese: ${clamped} K`);
    this._setWriteProtect('hotwater_hysteresis', 120000);
    await this._write('hotwater_temperature_hysteresis', clamped);
    this.log(`Warmwasser-Hysterese erfolgreich gesendet: ${clamped} K`);
  }

  async _setReturnTempHysteresis(value) {
    const clamped = Math.min(10, Math.max(0.5, Math.round(value * 2) / 2));
    this.log(`Setze Rücklauf-Hysterese: ${clamped} K`);
    this._setWriteProtect('return_temp_hysteresis', 120000);
    await this._write('return_temperature_hysteresis', clamped);
    this.log(`Rücklauf-Hysterese erfolgreich gesendet: ${clamped} K`);
  }

  async _setHeatingLimit(value) {
    // parameter 700 = thresholdHeatingLimit; kein Named-Write → _writeRaw
    const clamped = Math.min(30, Math.max(5, Math.round(value * 2) / 2));
    this.log(`Setze Heizgrenze: ${clamped} °C (parameter 700)`);
    this._setWriteProtect('heating_limit', 120000);
    await this._writeRaw(700, Math.round(clamped * 10));
    this.log(`Heizgrenze erfolgreich gesendet: ${clamped} °C`);
  }

  async _setOutdoorTempMax(value) {
    // parameter 91 = temperature_outdoor_max; kein Named-Write → _writeRaw
    const clamped = Math.min(45, Math.max(10, Math.round(value * 2) / 2));
    this.log(`Setze Max. Aussentemperatur: ${clamped} °C (parameter 91)`);
    this._setWriteProtect('outdoor_temp_max', 120000);
    await this._writeRaw(91, Math.round(clamped * 10));
    this.log(`Max. Aussentemperatur erfolgreich gesendet: ${clamped} °C`);
  }

  async _setHeatingCurveEndpoint(value) {
    const clamped = Math.min(70, Math.max(20, Math.round(value * 2) / 2));
    this.log(`Setze Heizkurve Endpunkt: ${clamped} °C (parameter 11)`);
    this._setWriteProtect('heating_curve_endpoint', 120000);
    await this._write('heating_curve_end_point', clamped);
    this.log(`Heizkurve Endpunkt erfolgreich gesendet: ${clamped} °C`);
  }

  async _setHeatingCurveOffset(value) {
    const clamped = Math.min(35, Math.max(5, Math.round(value * 2) / 2));
    this.log(`Setze Heizkurve Parallelverschiebung: ${clamped} °C (parameter 12)`);
    this._setWriteProtect('heating_curve_offset', 120000);
    await this._write('heating_curve_parallel_offset', clamped);
    this.log(`Heizkurve Parallelverschiebung erfolgreich gesendet: ${clamped} °C`);
  }

  async _setMk1CurveEndpoint(value) {
    const clamped = Math.min(70, Math.max(20, Math.round(value * 2) / 2));
    this.log(`Setze MK1 Kurve Endpunkt: ${clamped} °C (parameter 14)`);
    this._setWriteProtect('mk1_curve_endpoint', 120000);
    await this._write('mk1_curve_end_point', clamped);
    this.log(`MK1 Kurve Endpunkt erfolgreich gesendet: ${clamped} °C`);
  }

  async _setMk1CurveOffset(value) {
    const clamped = Math.min(35, Math.max(5, Math.round(value * 2) / 2));
    this.log(`Setze MK1 Kurve Parallelverschiebung: ${clamped} °C (parameter 15)`);
    this._setWriteProtect('mk1_curve_offset', 120000);
    await this._write('mk1_curve_parallel_offset', clamped);
    this.log(`MK1 Kurve Parallelverschiebung erfolgreich gesendet: ${clamped} °C`);
  }

  async _setOutdoorTempMin(value) {
    // parameter 92 = temperature_outdoor_min; kein Named-Write → _writeRaw
    const clamped = Math.min(10, Math.max(-30, Math.round(value * 2) / 2));
    this.log(`Setze Min. Aussentemperatur: ${clamped} °C (parameter 92)`);
    this._setWriteProtect('outdoor_temp_min', 120000);
    await this._writeRaw(92, Math.round(clamped * 10));
    this.log(`Min. Aussentemperatur erfolgreich gesendet: ${clamped} °C`);
  }

  async _setTempSetbackLimit(value) {
    // parameter 111 = thresholdTemperatureSetBack; kein Named-Write → _writeRaw
    const clamped = Math.min(10, Math.max(-20, Math.round(value * 2) / 2));
    this.log(`Setze Absenk-Temperaturgrenze: ${clamped} °C (parameter 111)`);
    this._setWriteProtect('temp_setback_limit', 120000);
    await this._writeRaw(111, Math.round(clamped * 10));
    this.log(`Absenk-Temperaturgrenze erfolgreich gesendet: ${clamped} °C`);
  }

  async _setSupplyTempLimit(value) {
    // parameter 149 = temperature_supply_limit; kein Named-Write → _writeRaw
    const clamped = Math.min(70, Math.max(20, Math.round(value * 2) / 2));
    this.log(`Setze Vorlauftemperatur-Grenze: ${clamped} °C (parameter 149)`);
    this._setWriteProtect('supply_temp_limit', 120000);
    await this._writeRaw(149, Math.round(clamped * 10));
    this.log(`Vorlauftemperatur-Grenze erfolgreich gesendet: ${clamped} °C`);
  }

  async _setReturnTempLimit(value) {
    // parameter 87 = temperature_return_limit; kein Named-Write → _writeRaw
    const clamped = Math.min(65, Math.max(20, Math.round(value * 2) / 2));
    this.log(`Setze Rücklauftemperatur-Grenze: ${clamped} °C (parameter 87)`);
    this._setWriteProtect('return_temp_limit', 120000);
    await this._writeRaw(87, Math.round(clamped * 10));
    this.log(`Rücklauftemperatur-Grenze erfolgreich gesendet: ${clamped} °C`);
  }

  async _setReturnTempMin(value) {
    // parameter 979 = returnTemperatureTargetMin; kein Named-Write → _writeRaw
    const clamped = Math.min(30, Math.max(5, Math.round(value * 2) / 2));
    this.log(`Setze Rücklauftemperatur Minimum: ${clamped} °C (parameter 979)`);
    this._setWriteProtect('return_temp_min', 120000);
    await this._writeRaw(979, Math.round(clamped * 10));
    this.log(`Rücklauftemperatur Minimum erfolgreich gesendet: ${clamped} °C`);
  }

  async _setDeltaHeatingReduction(value) {
    const clamped = Math.min(10, Math.max(-15, Math.round(value * 10) / 10));
    this.log(`Setze Absenkung Heizung Delta: ${clamped} K (parameter 13)`);
    this._setWriteProtect('delta_heating_reduction', 120000);
    await this._write('deltaHeatingReduction', clamped);
    this.log(`Absenkung Heizung Delta erfolgreich gesendet: ${clamped} K`);
  }

  async _setDeltaMk1Reduction(value) {
    const clamped = Math.min(10, Math.max(-15, Math.round(value * 10) / 10));
    this.log(`Setze Absenkung MK1 Delta: ${clamped} K (parameter 16)`);
    this._setWriteProtect('delta_mk1_reduction', 120000);
    await this._write('deltaMk1Reduction', clamped);
    this.log(`Absenkung MK1 Delta erfolgreich gesendet: ${clamped} K`);
  }

  async _setTempZweEnable(value) {
    // parameter 90 = temperature_ZWE_possible; kein Named-Write → _writeRaw
    const clamped = Math.min(20, Math.max(-20, Math.round(value * 2) / 2));
    this.log(`Setze ZWE Freigabe-Temperatur: ${clamped} °C (parameter 90)`);
    this._setWriteProtect('temp_zwe_enable', 120000);
    await this._writeRaw(90, Math.round(clamped * 10));
    this.log(`ZWE Freigabe-Temperatur erfolgreich gesendet: ${clamped} °C`);
  }

  async _setTemp2ndCompHeating(value) {
    const clamped = Math.min(30, Math.max(-20, Math.round(value * 2) / 2));
    this.log(`Setze 2. Verdichter Aussentemp. Heizen: ${clamped} °C (parameter 95)`);
    this._setWriteProtect('temp_2nd_comp_heating', 120000);
    await this._write('heating_temperature_outside_2nd_compressor', clamped);
    this.log(`2. Verdichter Aussentemp. Heizen erfolgreich gesendet: ${clamped} °C`);
  }

  async _setTemp2ndCompHotwater(value) {
    const clamped = Math.min(70, Math.max(10, Math.round(value * 2) / 2));
    this.log(`Setze 2. Verdichter Vorlauftemp. Warmwasser: ${clamped} °C (parameter 96)`);
    this._setWriteProtect('temp_2nd_comp_hotwater', 120000);
    await this._write('hotwater_temperature_forerun_2nd_compressor', clamped);
    this.log(`2. Verdichter Vorlauftemp. Warmwasser erfolgreich gesendet: ${clamped} °C`);
  }

  async _setCoolingReleaseTemp(value) {
    const clamped = Math.min(40, Math.max(10, Math.round(value * 2) / 2));
    this.log(`Setze Kühlung Freigabe-Temperatur: ${clamped} °C (parameter 110)`);
    this._setWriteProtect('cooling_release_temp_cap', 120000);
    await this._write('cooling_release_temp', clamped);
    this.log(`Kühlung Freigabe-Temperatur erfolgreich gesendet: ${clamped} °C`);
  }

  async _setCoolingInletTemp(value) {
    const clamped = Math.min(30, Math.max(5, Math.round(value * 2) / 2));
    this.log(`Setze Kühlung Einlauftemperatur: ${clamped} °C (parameter 132)`);
    this._setWriteProtect('cooling_inlet_temp_cap', 120000);
    await this._write('cooling_inlet_temp', clamped);
    this.log(`Kühlung Einlauftemperatur erfolgreich gesendet: ${clamped} °C`);
  }

  // Rohregister schreiben, über dieselbe Warteschlange und dieselben Schutznetze
  // wie _write(). Vorher lief das an allem vorbei: keine Warteschlange, kein
  // Timeout, kein Socket-Wächter. Antwortete der Regler nicht — Firmware
  // V1.90.0/V2.90.0 quittiert Schreibvorgänge gar nicht —, startete das zuvor
  // angehaltene Polling nie wieder.
  _writeRaw(parameterIndex, setValue) {
    return this._write(parameterIndex, setValue);
  }

  // ─── Schnelladung ─────────────────────────────────────────────────────────────
  //
  // Eine Schnellladung stellt die Warmwasser-Betriebsart auf Zuheizer (1) oder
  // Party (2) und am Ende auf die Betriebsart davor zurück. Art, Ende und
  // Betriebsart davor stehen im Store ('hotwater_boost'): Nur im Speicher ging
  // eine Ladung mit jedem App-Neustart verloren, und die Wärmepumpe blieb im
  // Zuheizer- oder Party-Betrieb, bis jemand eingriff. Es läuft höchstens eine
  // Ladung; startet die andere Art, endet die laufende.

  _boostConfig(kind) {
    return kind === 'party'
      ? {
        mode: 2, timer: '_boostPartyTimer', capability: 'hotwater_boost_party', label: 'Schnellladung (Party)',
        started: this._triggerBoostPartyStarted, ended: this._triggerBoostPartyEnded,
        startMessage: (d) => this._tl(`🎉 Schnellladung (Party) gestartet (${d} min)`, `🎉 Hot water boost (party) started (${d} min)`),
        endMessage: () => this._tl('🎉 Schnellladung (Party) beendet', '🎉 Hot water boost (party) ended'),
      }
      : {
        mode: 1, timer: '_boostTimer', capability: 'hotwater_boost', label: 'Schnellladung',
        started: this._triggerBoostStarted, ended: this._triggerBoostEnded,
        startMessage: (d) => this._tl(`💧 Schnellladung gestartet (${d} min)`, `💧 Hot water boost started (${d} min)`),
        endMessage: () => this._tl('💧 Schnellladung beendet', '💧 Hot water boost ended'),
      };
  }

  async _startBoost(kind, durationMinutes) {
    const cfg = this._boostConfig(kind);
    const duration = Math.min(480, Math.max(5, durationMinutes || 60));
    this.log(`${cfg.label} starten: ${duration} Minuten`);
    this._boostBusy++;
    try {
      // Zurückgeschaltet wird auf die Betriebsart vor der ersten Ladung, auch
      // wenn eine Ladung die andere ablöst oder sich selbst verlängert.
      const running = this.getStoreValue('hotwater_boost');
      const previousMode = running ? running.previousMode : this._int(this.getCapabilityValue('warmwater_operation_mode'));
      await this._setWarmwaterOperationMode(cfg.mode);
      // Die andere Art endet, ohne zurückzuschalten: Die neue Betriebsart steht schon.
      await this._endBoost(kind === 'party' ? 'aux' : 'party', { switchBack: false });
      // Timer vor dem Store: Eine Abfrage dazwischen fände sonst eine Ladung
      // ohne Timer und nähme sie für eine vom letzten Neustart.
      this._armBoost(kind, duration * 60 * 1000);
      await this.setStoreValue('hotwater_boost', { kind, until: Date.now() + duration * 60 * 1000, previousMode });
    } finally {
      this._boostBusy--;
    }
    await this.setCapabilityValue(cfg.capability, true);
    await cfg.started.trigger(this, { duration }).catch(() => {});
    await this._notify(cfg.startMessage(duration));
  }

  _armBoost(kind, ms) {
    const cfg = this._boostConfig(kind);
    if (this[cfg.timer]) clearTimeout(this[cfg.timer]);
    this[cfg.timer] = setTimeout(() => {
      this.log(`${cfg.label}: Dauer abgelaufen`);
      // _endBoost() löscht den (bereits abgelaufenen) Timer selbst und weiss
      // dadurch, dass eine Ladung lief — Trigger und Meldung kommen genau einmal.
      this._endBoost(kind);
    }, Math.max(0, ms));
  }

  async _startHotwaterBoost(durationMinutes) {
    return this._startBoost('aux', durationMinutes);
  }

  async _startHotwaterBoostParty(durationMinutes) {
    return this._startBoost('party', durationMinutes);
  }

  // Beendet eine Schnellladung — die einzige Stelle, an der das passiert.
  //
  // Vorher gab es diese Logik doppelt: im Auto-Reset-Timer sorgfältig
  // abgesichert, in _stopHotwaterBoost() ohne jedes catch. Schlug dort das
  // Zurückschalten fehl — Write-Timeouts kommen an diesem Controller vor —,
  // war der Timer bereits gelöscht, die Capability blieb auf true und die
  // Wärmepumpe im Zuheizer-Modus. Nichts schaltete sie je zurück. Aufgerufen
  // aus _processData brach die Ablehnung zusätzlich den restlichen Poll ab.
  //
  // Gibt den Schreibfehler zurück statt ihn zu werfen: der Poll soll
  // weiterlaufen, eine Flow-Aktion den Fehlschlag aber melden können. Die
  // Ladung bleibt dann als beendet im Store, und _superviseBoost() versucht
  // das Zurückschalten später noch einmal, ohne die Flows erneut auszulösen.
  async _endBoost(kind, { switchBack = true } = {}) {
    const cfg = this._boostConfig(kind);
    const stored = this.getStoreValue('hotwater_boost');
    const own = stored && stored.kind === kind ? stored : null;
    const wasRunning = this[cfg.timer] !== null || (own !== null && !own.ended);
    if (this[cfg.timer]) { clearTimeout(this[cfg.timer]); this[cfg.timer] = null; }

    this._boostBusy++;
    let writeError = null;
    try {
      if (switchBack) {
        const mode = own && Number.isInteger(own.previousMode) ? own.previousMode : 0;
        await this._setWarmwaterOperationMode(mode).catch((e) => {
          writeError = e;
          this._boostRetryAt = Date.now() + AUTO_OFF_RETRY_MS;
          this.error(`${cfg.label}: Zurückschalten auf Betriebsart ${mode} fehlgeschlagen:`, e.message);
        });
      }
      if (own && writeError) await this.setStoreValue('hotwater_boost', { ...own, ended: true }).catch(() => {});
      else if (own) await this.unsetStoreValue('hotwater_boost').catch(() => {});
    } finally {
      this._boostBusy--;
    }
    await this.setCapabilityValue(cfg.capability, false).catch(() => {});

    // Trigger und Benachrichtigung nur wenn tatsächlich eine Ladung lief — und
    // genau einmal. Beim automatischen Stopp löste _processData den Trigger
    // nach dem Aufruf noch ein zweites Mal aus.
    if (wasRunning) {
      await cfg.ended.trigger(this, {}).catch(() => {});
      await this._notify(cfg.endMessage());
    }
    return writeError;
  }

  async _stopHotwaterBoost() {
    this.log('Schnelladung gestoppt');
    return this._endBoost('aux');
  }

  async _stopHotwaterBoostParty() {
    this.log('Schnellladung (Party) gestoppt');
    return this._endBoost('party');
  }

  // Bei jeder Abfrage, mit der Warmwasser-Betriebsart des Reglers: Eine
  // Ladung im Store ohne laufenden Timer stammt von vor einem App-Neustart oder
  // wartet auf ein erneutes Zurückschalten. Sie läuft mit der Restzeit weiter
  // oder endet, wenn ihre Zeit um ist; ein gescheitertes Zurückschalten kommt
  // nach AUTO_OFF_RETRY_MS wieder. Steht der Regler nicht mehr im Modus der
  // Ladung, hat jemand umgestellt, am Bedienteil oder per Flow: Dann bleibt
  // nur aufzuräumen.
  async _superviseBoost(mode) {
    if (this._boostBusy > 0) return;
    const stored = this.getStoreValue('hotwater_boost');
    if (!stored) {
      await this._clearStaleBoostTiles(mode);
      return;
    }
    const cfg = this._boostConfig(stored.kind);
    if (this[cfg.timer]) return;
    if (mode !== cfg.mode) {
      this.log(`${cfg.label}: Betriebsart steht auf ${mode}, die Ladung ist vorbei`);
      await this.unsetStoreValue('hotwater_boost').catch(() => {});
      await this.setCapabilityValue(cfg.capability, false).catch(() => {});
      if (!stored.ended) {
        await cfg.ended.trigger(this, {}).catch(() => {});
        await this._notify(cfg.endMessage());
      }
      return;
    }
    const remaining = stored.until - Date.now();
    if (!stored.ended && remaining > 0) {
      this.log(`${cfg.label} läuft nach dem Neustart weiter: noch ${Math.round(remaining / 60000)} min`);
      this._armBoost(stored.kind, remaining);
      if (this.getCapabilityValue(cfg.capability) !== true) await this.setCapabilityValue(cfg.capability, true).catch(() => {});
      return;
    }
    if (Date.now() < this._boostRetryAt) return;
    this._writeFromPoll(`${cfg.label} beenden`, () => this._endBoost(stored.kind));
  }

  // Kachel an, aber weder Store noch Timer: eine Ladung aus einer Version ohne
  // Store, die ein Neustart abgehängt hat. Steht der Regler noch in ihrem
  // Modus, wird sie beendet wie damals, auf Automatik; sonst nur die Kachel.
  async _clearStaleBoostTiles(mode) {
    for (const kind of ['aux', 'party']) {
      const cfg = this._boostConfig(kind);
      if (this[cfg.timer] || this.getCapabilityValue(cfg.capability) !== true) continue;
      if (mode === cfg.mode) this._writeFromPoll(`${cfg.label} beenden`, () => this._endBoost(kind));
      else await this.setCapabilityValue(cfg.capability, false).catch(() => {});
    }
  }

  async _setThermalDisinfectionContinuous(enabled) {
    const value = enabled ? 1 : 0;
    this.log(`Thermische Desinfektion Dauerbetrieb: ${enabled ? 'ein' : 'aus'}`);
    this._setWriteProtect('thermal_disinfection_continuous', 120000);
    await this._writeRaw(27, value);
    await this.setCapabilityValue('thermal_disinfection_continuous', enabled);
    this.log(`Thermische Desinfektion Dauerbetrieb erfolgreich gesetzt: ${value}`);
  }

  // Schaltet den Desinfektions-Dauerbetrieb ab, wenn der Speicher die
  // Zieltemperatur erreicht hat. "Abgeschlossen" melden Auslöser und Timeline
  // erst, wenn der Regler das Abschalten übernommen hat: Vorher kamen sie auch
  // nach einem Fehlschlag, und mit jeder Abfrage wieder, solange der
  // Dauerbetrieb lief. Ein gescheiterter Versuch kommt nach AUTO_OFF_RETRY_MS
  // wieder, einer, der noch läuft, nicht doppelt.
  async _endThermalDisinfection(target, temperature) {
    if (this._disinfectionEnding || Date.now() < this._disinfectionRetryAt) return;
    this._disinfectionEnding = true;
    this.log(`Thermische Desinfektion: ${target}°C erreicht (${temperature}°C) — deaktiviere Dauerbetrieb`);
    try {
      await this._setThermalDisinfectionContinuous(false);
    } catch (e) {
      this._disinfectionRetryAt = Date.now() + AUTO_OFF_RETRY_MS;
      this.error('Desinfektion abschalten fehlgeschlagen:', e.message);
      return;
    } finally {
      this._disinfectionEnding = false;
    }
    await this._triggerThermalDisinfEnded.trigger(this, {}).catch(() => {});
    await this._notify(this._tl(
      `🧫 Thermische Desinfektion abgeschlossen (${temperature} °C)`,
      `🧫 Thermal disinfection completed (${temperature} °C)`
    ));
  }

  // ─── Force Poll ────────────────────────────────────────────────────────────

  _registerForcePollListener() {
    if (!this.hasCapability('force_poll')) return;
    try {
      this.registerCapabilityListener('force_poll', async () => {
        this.log('Force-Poll ausgelöst via Capability');
        await this._doPoll();
      });
    } catch (e) {
      // Listener bereits registriert — ignorieren
    }
  }

  // ─── Low-level Write ───────────────────────────────────────────────────────

  // Gibt true zurück wenn meter_power aktiv sein soll:
  // power_sensor_enabled=true UND Heizen, Warmwasser und Standby alle > 0
  _meterPowerActive(settings) {
    const s = settings || this.getSettings();
    return s.power_sensor_enabled === true
      && Number(s.power_heating) > 0
      && Number(s.power_hotwater) > 0
      && Number(s.power_standby) > 0;
  }

  // Debounced Poll nach Write: mehrere schnelle Writes lösen nur einen Poll aus.
  // Dient auch der erneuten Abfrage nach einer verworfenen, mit eigenem Logtext.
  _schedulePollAfterWrite(delayMs = 3000, reason = 'Bestätigungs-Poll nach Write') {
    if (this._pollAfterWriteTimer) clearTimeout(this._pollAfterWriteTimer);
    this._pollAfterWriteTimer = setTimeout(() => {
      this._pollAfterWriteTimer = null;
      this.log(reason);
      this._doPoll();
    }, delayMs);
  }

  // Verwirft eine gestörte Abfrage, siehe faultyReading(): keine Kachel, kein
  // Auslöser, kein Abgleich der Einstellungen. Sie zählt auch nicht als
  // gelungener Poll; hält die Störung an, meldet der Watchdog das Gerät
  // irgendwann als nicht erreichbar. Nach der ersten verworfenen Abfrage in
  // Folge wird nach 5 s erneut gefragt, danach erst wieder im Takt: Ein
  // dauerhaft gestörter Regler soll nicht alle paar Sekunden abgefragt werden.
  _discardFaultyPoll() {
    if (!faultyReading(this._lastGoodValues, this._rawValues || [], this._rawParameters || [])) {
      this._faultyPolls = 0;
      this._lastGoodValues = this._rawValues;
      return false;
    }
    this._faultyPolls++;
    this.error(`Abfrage verworfen: Messwerte bzw. Zähler auf einmal 0 (${this._faultyPolls}. in Folge)`);
    if (this._faultyPolls === 1) this._schedulePollAfterWrite(5000, 'Erneute Abfrage nach verworfener Abfrage');
    return true;
  }

  // Startet einen Schreibvorgang aus _processData heraus, ohne auf ihn zu
  // warten. Sein Zurücklesen braucht die Verbindung, und die gibt die Abfrage
  // erst nach _processData frei: Abgewartet hing beides, bis der Notstopp der
  // Abfrage nach rund 35 s das Gerät als nicht erreichbar meldete — bei jedem
  // automatischen Ende einer Schnellladung oder Desinfektion.
  _writeFromPoll(label, action) {
    Promise.resolve().then(action).catch((e) => this.error(`${label} fehlgeschlagen:`, e.message));
  }

  // Schreibt einen Wert und prüft, ob der Regler ihn übernommen hat. Wirft,
  // wenn nicht: Eine Flow-Aktion scheitert dann sichtbar, statt Erfolg zu
  // melden. Vorher stand ein verworfener Wert dank Schreibschutz zwei Minuten
  // auf der Kachel und sprang danach kommentarlos zurück.
  async _write(parameter, value) {
    const result = await this._writeChecked(parameter, value);
    if (result.accepted === false) throw this._notAccepted(result.parameter);
    return result;
  }

  // Wie _write(), wirft aber nicht, wenn der Regler den Wert verwirft, sondern
  // liefert das Ergebnis { parameter, value, accepted, actual }, siehe
  // readBack(). Schreibvorgänge laufen nacheinander: nie zwei parallele
  // TCP-Verbindungen. `parameter` ist ein Schreibname der Bibliothek oder eine
  // Registernummer, siehe _writeRaw(). _writeQueue bekommt nur die gecatchte
  // Version, damit die Kette nach einem Fehler nicht abbricht und der nächste
  // Write trotzdem ausgeführt wird.
  _writeChecked(parameter, value) {
    const result = this._writeQueue.then(() => this._writeAndReadBack(parameter, value));
    this._writeQueue = result.catch(() => {});
    return result;
  }

  // Schreiben und Zurücklesen als ein Schritt der Warteschlange, solange das
  // Polling pausiert: Auch das Zurücklesen braucht die einzige Verbindung des
  // Reglers.
  async _writeAndReadBack(parameter, value) {
    try {
      const sent = await this._writeNow(parameter, value);
      // Stand vor dem Schreiben aus der letzten Lesung, fürs Protokoll.
      const before = this._rawParameters ? this._rawParameters[sent.parameter] : undefined;
      const check = await readBack(() => this._readParameters(), sent.parameter, sent.value, (ms) => this._sleep(ms));
      this._recordWrite(sent.parameter, before, sent.value, check);
      return { parameter: sent.parameter, value: sent.value, ...check };
    } finally {
      this._startPolling();
      this._schedulePollAfterWrite();
    }
  }

  // Liest die Parameterliste einmal, zum Zurücklesen nach einem Schreibvorgang.
  // Anders als ein Poll fasst das keine Kachel an und macht das Gerät bei einem
  // Fehler nicht unerreichbar: Geschrieben ist geschrieben, nur die Kontrolle
  // fehlt dann. Eine laufende Abfrage wartet es ab, denn der Regler verträgt
  // nur eine Verbindung.
  async _readParameters() {
    const waitUntil = Date.now() + (this._pollTimeoutSec() + 5) * 1000;
    while (this._polling && Date.now() < waitUntil) await this._sleep(250);
    if (this._polling) throw new Error('Abfrage läuft noch');
    if (!this._ensurePump()) throw new Error('Nicht verbunden');
    const timeoutMs = Math.min(this._pollTimeoutSec(), 10) * 1000;
    this._polling = true;
    try {
      const parameters = await new Promise((resolve, reject) => {
        // Backstop wie beim Poll: greift, wenn selbst das Schliessen des
        // Sockets keinen Callback auslöst.
        const backstop = setTimeout(() => {
          this._resetPump();
          reject(new Error(`Keine Antwort nach ${Math.round(timeoutMs / 1000) + 5}s`));
        }, timeoutMs + 5000);
        this._pump.readRaw((err, data) => {
          clearTimeout(backstop);
          if (err) { reject(err instanceof Error ? err : new Error(String(err))); return; }
          try {
            const read = JSON.parse(data.parameters);
            // Eine gestörte Abfrage beweist nichts und zählt wie ein Lesefehler.
            if (faultyReading(null, JSON.parse(data.values), read)) reject(new Error('Abfrage verworfen: alle Werte 0'));
            else resolve(read);
          } catch (e) { reject(e); }
        });
        this._guardSocket('client', timeoutMs, '(Zurücklesen)');
      });
      // Neuester Stand, auch als "vorher" für den nächsten Schreibvorgang.
      this._rawParameters = parameters;
      return parameters;
    } finally {
      this._polling = false;
    }
  }

  _sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Änderungsprotokoll: eine Zeile im App-Log, damit ein Diagnosebericht
  // zeigt, was die App geschrieben hat und ob der Regler es behielt, und die
  // letzten Einträge für den Debug-Tab der Einstellungsseite.
  _recordWrite(parameter, before, sent, check) {
    const line = writeLogLine(parameter, before, sent, check);
    if (check.accepted === false) this.error(`Schreiben: ${line}`);
    else this.log(`Schreiben: ${line}`);
    try {
      const entries = this.homey.settings.get('luxtronik_writes') || [];
      entries.unshift({
        time: new Date().toISOString(),
        device: this.getName(),
        parameter,
        before: before ?? null,
        sent,
        actual: check.actual ?? null,
        accepted: check.accepted,
      });
      this.homey.settings.set('luxtronik_writes', entries.slice(0, WRITE_LOG_ENTRIES));
    } catch (_e) { /* ignore */ }
  }

  // Fehler für einen Wert, den der Regler nicht übernommen hat. Hebt den
  // Schreibschutz auf, damit die nächste Abfrage sofort wieder zeigt, was der
  // Regler wirklich hat. Am Kennzeichen notAccepted erkennt onSettings den Fall.
  _notAccepted(parameter) {
    this._writeProtectUntil = {};
    const error = new Error(this.homey.__('errors.not_accepted', { parameter })
      || `Die Wärmepumpe hat den Wert nicht übernommen (Parameter ${parameter}).`);
    error.notAccepted = true;
    return error;
  }

  // Beschriftung einer Geräteeinstellung in der Sprache des Nutzers, für Meldungen.
  _settingLabel(id) {
    const flat = (items) => items.flatMap((item) => (item.children ? flat(item.children) : [item]));
    const driver = ((this.homey.manifest && this.homey.manifest.drivers) || []).find((d) => d.id === this.driver.id) || {};
    const setting = flat(driver.settings || []).find((s) => s.id === id);
    const label = (setting && setting.label) || {};
    return label[this.homey.i18n.getLanguage()] || label.en || id;
  }

  _writeNow(parameter, value) {
    // Zahl = Rohregister (writeRaw der Bibliothek), Text = Schreibname (write).
    // Löst mit der Quittung der Bibliothek auf, die Register und Rohwert des
    // Schreibvorgangs enthält. Das Polling startet _writeAndReadBack() wieder,
    // erst nach dem Zurücklesen.
    const raw = typeof parameter === 'number';
    const label = raw ? parameterLabel(parameter) : parameter;
    return new Promise((resolve, reject) => {
      if (!this._pump) { reject(new Error('Nicht verbunden')); return; }

      // Polling stoppen damit keine konkurrierende TCP-Verbindung offen ist.
      // Auch den Bestätigungs-Poll eines vorigen Schreibvorgangs: Er käme
      // sonst womöglich während dieses Schreibvorgangs.
      this._stopPolling();
      if (this._pollAfterWriteTimer) { clearTimeout(this._pollAfterWriteTimer); this._pollAfterWriteTimer = null; }
      this.log(`_write: ${label} = ${value} (Polling pausiert)`);

      let settled = false;
      const done = (err, res) => {
        if (settled) return;
        settled = true;
        clearTimeout(writeTimeout);
        if (err) {
          const msg = (err && err.message) ? err.message : String(err);
          this.error(`Write-Fehler (${label}=${value}): ${msg}`);
          reject(new Error(msg));
        } else {
          this.log(`Write OK: ${label}=${value}`, JSON.stringify(res));
          resolve(res);
        }
      };

      // Sicherheits-Backstop: wenn selbst das Schliessen des Sockets keinen
      // Callback ausgelöst hat, den Write hart abbrechen und die Verbindung
      // verwerfen — ein hängender Write-Socket blockiert den Controller genauso
      // wie ein hängender Poll-Socket.
      const writeTimeout = setTimeout(() => {
        this.error(`Write-Timeout (${label}=${value})`);
        this._resetPump();
        done(new Error(`Write-Timeout: ${label}`));
      }, 13000);

      // Kurz warten bis eine laufende Poll-Verbindung geschlossen ist
      setTimeout(() => {
        if (!this._pump) { done(new Error('Nicht verbunden')); return; }
        const callback = (err, res) => done(err, res);
        if (raw) this._pump.writeRaw(parameter, value, callback);
        else this._pump.write(parameter, value, callback);
        // luxtronik2 nutzt für Writes einen eigenen Socket (.writeClient) und setzt
        // auch dort kein Timeout.
        this._guardSocket('writeClient', 8000, `(Write ${label})`);
      }, 1500);
    });
  }

  // ─── Hilfsfunktionen ───────────────────────────────────────────────────────

  async _setCapabilityConditional(capability, value, condition) {
    if (condition) {
      // Wert vorhanden → Capability hinzufügen falls noch nicht da, dann setzen
      if (!this.hasCapability(capability)) {
        this.log(`Aktiviere Capability (Wert vorhanden): ${capability}`);
        try { await this.addCapability(capability); }
        catch (e) { this.error(`addCapability ${capability} fehlgeschlagen:`, e.message); return; }
        // Titel nach addCapability() explizit setzen – Homey speichert den Titel beim ersten
        // Hinzufügen; ohne diesen Aufruf könnte ein veralteter/falscher Titel gespeichert werden.
        const titleFix = CAPABILITY_TITLE_FIXES[capability];
        if (titleFix) {
          try { await this.setCapabilityOptions(capability, titleFix); }
          catch (e) { this.error(`setCapabilityOptions ${capability} fehlgeschlagen:`, e.message); }
        }
      }
      await this._setIfValid(capability, value);
    } else {
      // Bedingung nicht erfüllt → Capability entfernen falls vorhanden.
      // Die Bedingung ist nicht immer "kein Wert": bei den Kühl-Capabilities
      // liefert der Controller durchaus Werte, sie werden nur ohne Kühlfreigabe
      // ausgeblendet. Die Meldung darf das nicht als fehlenden Wert ausgeben.
      if (this.hasCapability(capability)) {
        this.log(`Deaktiviere Capability (Bedingung nicht erfüllt): ${capability}`);
        try { await this.removeCapability(capability); }
        catch (e) { this.error(`removeCapability ${capability} fehlgeschlagen:`, e.message); }
      }
    }
  }

  async _setIfValid(capability, value) {
    if (value === null || value === undefined || value === 'no' || Number.isNaN(value)) return;
    if (!this.hasCapability(capability)) return;
    // Write-Schutz: nach einem manuellen Schreiben kurz nicht überschreiben
    if (this._writeProtectUntil[capability] && Date.now() < this._writeProtectUntil[capability]) return;
    // Unveränderte Werte gar nicht erst schreiben. Ein Poll setzt rund 65
    // Capabilities, davon sind die meisten Konfigurationswerte und Zähler, die
    // sich über Stunden nicht ändern — das spart den Grossteil der Aufrufe.
    if (this.getCapabilityValue(capability) === value) return;
    try { await this.setCapabilityValue(capability, value); }
    catch (e) { this.error(`Fehler beim Setzen von ${capability}:`, e.message); }
  }

  // Wie _setIfValid(), aber ohne Wert wird die Kachel geleert, statt beim
  // letzten Wert stehen zu bleiben. Für Werte, die sich als Platzhalter oder
  // Unsinn herausstellen, nachdem eine frühere Version sie schon angezeigt hat.
  async _showOrClear(capability, value) {
    if (value !== null && value !== undefined) return this._setIfValid(capability, value);
    if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === null) return undefined;
    return this.setCapabilityValue(capability, null)
      .catch((e) => this.error(`${capability} leeren fehlgeschlagen:`, e.message));
  }

  _setWriteProtect(capability, ms = 120000) {
    this._writeProtectUntil[capability] = Date.now() + ms;
  }

  /**
   * Synchronisiert den Wert einer Einstellung mit dem aktuell gelesenen Controller-Wert.
   * Wird nach jedem Poll aufgerufen damit die Einstellungs-UI den echten Controller-Wert
   * anzeigt (nicht den Default aus driver.compose.json).
   * Schreibt NICHT wenn Write-Schutz aktiv ist (= Nutzer hat gerade manuell geändert).
   * Hinweis: Device.setSettings() löst onSettings() NICHT aus, daher keine Schleife.
   */
  async _syncSetting(capabilityId, settingKey, value) {
    if (value === null || value === undefined) return;
    if (this._writeProtectUntil[capabilityId] && Date.now() < this._writeProtectUntil[capabilityId]) return;
    try { await this.setSettings({ [settingKey]: value }); } catch (e) { /* ignore */ }
  }

  _n(val) {
    if (val === null || val === undefined || val === 'no') return null;
    const n = parseFloat(val);
    return Number.isNaN(n) ? null : n;
  }

  // Hat die Anlage einen Wärmemengenzähler für diesen Kreis?
  //
  // Ein Wert über null beweist ihn. Steht er auf null, entscheidet der
  // zugehörige Betriebsstundenzähler: lief der Kreis schon lange und es kam
  // trotzdem nichts zusammen, gibt es keinen Zähler. Sind die Betriebsstunden
  // unbekannt - die Bibliothek blendet sie je nach Visibility-Flag aus - wird
  // im Zweifel angezeigt, statt eine vorhandene Kachel zu entfernen.
  _energyMetered(energy, hours) {
    if (energy === null) return false;
    if (energy > 0) return true;
    const runtime = this._n(hours);
    if (runtime === null) return true;
    return runtime <= ENERGY_METER_MIN_HOURS;
  }

  // Titel einer Capability an das Manifest angleichen, einmal pro App-Version
  // aus onInit(). Die Treiberoptionen zuerst: Bereich und Schrittweite (−5…+5 K
  // bei der Heizungskorrektur) dürfen nicht verloren gehen, falls
  // getCapabilityOptions() sie nicht mitliefert. Die gespeicherten Optionen
  // gewinnen aber – ein preventTag, das der Treiber nicht mehr setzt, bliebe so
  // für immer. Die Wärmemengenzähler hatten es bis 2.1.23 und waren deshalb
  // nicht als Flow-Tag verfügbar; darum wird es hier mit aufgehoben.
  async _syncCapabilityOptions(cap, title, driverOption = {}) {
    let current = null;
    try { current = this.getCapabilityOptions(cap); } catch (e) { current = null; }
    const titleStale = !(current && current.title) || JSON.stringify(current.title) !== JSON.stringify(title);
    const tagStale = !!current && current.preventTag === true && !(driverOption && driverOption.preventTag === true);
    if (!titleStale && !tagStale) return;
    const options = { ...(driverOption || {}), ...(current || {}), title };
    if (tagStale) options.preventTag = false;
    try { await this.setCapabilityOptions(cap, options); }
    catch (e) { this.error(`Titel-Sync ${cap} fehlgeschlagen:`, e.message); }
  }

  // Kacheln der Wärmemengenzähler, siehe _energyMetered(). Ein Zähler, der
  // schon einmal gezählt hat, bleibt aber, gemerkt wie optionale Hardware: Ein
  // späteres 0 – zurückgesetzt oder eine einzelne gestörte Lesung – entfernte
  // sonst die Kachel und mit ihr den Insights-Verlauf.
  async _updateEnergyTiles(v, p = {}) {
    const energy = [
      ['meter_energy_heating',  this._n(v.thermalenergy_heating),   v.hours_heating],
      ['meter_energy_hotwater', this._n(v.thermalenergy_warmwater), v.hours_warmwater],
      ['meter_energy_total',    this._n(v.thermalenergy_total),     v.hours_compressor1],
    ];
    for (const [capability, value, hours] of energy) {
      const counted = await this._hardwarePresent(capability, value !== null && value > 0 ? value : 0);
      await this._setCapabilityConditional(capability, value, counted || this._energyMetered(value, hours));
    }

    // Strom, den der Regler selbst zählt (P1136/P1137, Hundertstel-kWh).
    // Regler der ersten Serie führen die Register, lassen sie aber auf 0 (LWC
    // V1.89.0); ältere senden so viele Parameter gar nicht (LWD90V: 1126).
    // Erst ein Wert über 0 zeigt die Kachel, danach bleibt sie.
    const electricity = [
      ['meter_electricity_heating',  this._scaled(p.raw_electricity_heating, 100)],
      ['meter_electricity_hotwater', this._scaled(p.raw_electricity_hotwater, 100)],
    ];
    for (const [capability, value] of electricity) {
      const counted = await this._hardwarePresent(capability, value !== null && value > 0 ? value : 0);
      await this._setCapabilityConditional(capability, value, counted);
    }
  }

  // Kann die Anlage kühlen? Nachweise: die Kühlfreigabe, ein Kühlstundenzähler
  // über null oder ein kühlfähiger Mischkreis. Einmal erkannt, bleibt es
  // dabei, gemerkt wie optionale Hardware: Ohne das kamen und gingen die
  // Kühl-Kacheln samt Insights-Verlauf mit der Freigabe.
  async _coolingDetected(v, p) {
    const everRan = (this._n(v.raw_hours_cooling) ?? 0) > 0;
    const circuit = [p.raw_mixer1_type, p.raw_mixer2_type, p.raw_mixer3_type].some(mixerCanCool);
    return this._hardwarePresent('cooling', v.FreigabKuehl === 1 || everRan || circuit ? 1 : 0);
  }

  // Kacheln der Mischkreise 1–3 und der Solaranlage, nur auf Anlagen, die sie
  // haben (Issue #25). Weder die Werte noch die Visibility-Flags, hinter
  // denen die Bibliothek sie ausblendet, taugen dafür: Eine LWC (V1.89.0)
  // ohne Mischkreis und ohne Solaranlage meldet 75,0 °C an allen drei
  // Vorläufen, rechnet Sollwerte für MK2 und MK3 aus und hat die
  // Solar-Flags auf 1.
  //
  // Ein Mischkreis ist da, wenn sein Typ eingestellt ist, siehe
  // mixerPresent(). Solar weisen der Speicherfühler oder die Betriebszeit
  // nach, siehe solarStorageEvidence(). Die Kollektor-Kachel braucht
  // zusätzlich eine echte Messung an ihrem eigenen Fühler: Eine Anlage mit
  // Solar meldete dort laut Home-Assistant-Integration nur den Platzhalter
  // 5,0 °C. Alles einmal Erkannte bleibt, wie bei der übrigen optionalen
  // Hardware.
  async _updateCircuitTiles(v, p) {
    const mixers = [
      ['mixer1', p.raw_mixer1_type, 'measure_temp_mixer1_flow', v.raw_mixer1_flow, 'measure_temp_mixer1_target', v.raw_mixer1_target],
      ['mixer2', p.raw_mixer2_type, 'measure_temp_mixer2_flow', v.raw_mixer2_flow, 'measure_temp_mixer2_target', v.raw_mixer2_target],
      ['mixer3', p.raw_mixer3_type, 'measure_temp_mixer3_flow', v.raw_mixer3_flow, 'measure_temp_mixer3_target', v.raw_mixer3_target],
    ];
    for (const [circuit, type, flowCapability, flow, targetCapability, target] of mixers) {
      const present = await this._hardwarePresent(circuit, mixerPresent(type) ? 1 : 0);
      await this._setCapabilityConditional(flowCapability,   this._temp(this._scaled(flow, 10)), present);
      await this._setCapabilityConditional(targetCapability, this._scaled(target, 10),           present);
    }

    const collector = this._temp(this._scaled(v.raw_solar_collector, 10));
    const storage   = this._temp(this._scaled(v.raw_solar_storage, 10));
    const storageMeasured = await this._hardwarePresent('measure_temp_solar_storage',
      solarStorageEvidence(storage, this._scaled(v.raw_hot_water, 10)) ? 1 : 0);
    const solarRan = (this._n(p.raw_hours_solar) ?? 0) > 0;
    const solar = await this._hardwarePresent('solar', storageMeasured || solarRan ? 1 : 0);
    const collectorMeasured = solar
      && await this._hardwarePresent('measure_temp_solar_collector', solarReading(collector) ? 1 : 0);
    await this._setCapabilityConditional('measure_temp_solar_collector', collector, collectorMeasured);
    await this._setCapabilityConditional('measure_temp_solar_storage',   storage,   storageMeasured);

    // „stieg über“ und „fiel unter“ melden nur, was die Kachel zeigt. Den
    // Vergleichswert erst ab der Erkennung merken, sonst würde der erste
    // echte Wert mit einem Platzhalter von davor verglichen.
    if (collectorMeasured && collector !== null) {
      await this._triggerTemperatureChange(this._lastSolarCollectorTemp, collector,
        this._triggerSolarCollectorTempDroppedBelow, this._triggerSolarCollectorTempRoseAbove);
      this._lastSolarCollectorTemp = collector;
    }
    if (storageMeasured && storage !== null) {
      await this._triggerTemperatureChange(this._lastSolarStorageTemp, storage,
        this._triggerSolarStorageTempDroppedBelow, this._triggerSolarStorageTempRoseAbove);
      this._lastSolarStorageTemp = storage;
    }
  }

  // Temperatur wie _n(), liefert aber null für den Wert eines nicht
  // angeschlossenen Fühlers, damit daraus keine Messung wird.
  _temp(val) {
    const n = this._n(val);
    return n === UNWIRED_SENSOR_TEMPERATURE ? null : n;
  }

  // Sekundenzähler der Steuerung in Stunden (Datentyp Seconds).
  _hours(val) {
    const n = this._n(val);
    return n === null ? null : Math.round((n / 3600) * 10) / 10;
  }

  // Rohwert durch den Faktor des Datentyps teilen (Celsius/Kelvin 10,
  // Pressure 100), auf eine Nachkommastelle mehr als die Anzeige gerundet.
  _scaled(val, divisor) {
    const n = this._n(val);
    return n === null ? null : Math.round((n / divisor) * 100) / 100;
  }

  // Warmwasser-Temperatur, oder null auf einer Anlage ohne Warmwasser: Deren
  // Fühlereingang meldet einen Platzhalter, auf einem LWD90V dauerhaft 75 °C,
  // siehe hotWaterEvidence(). Einmal nachgewiesen bleibt Warmwasser vorhanden,
  // auch wenn ein echter Speicher einmal genau 75,0 °C hat.
  async _hotWaterTemp(v) {
    const temp = this._n(v.temperature_hot_water);
    const evidence = hotWaterEvidence(temp, this._n(v.hours_warmwater));
    return (await this._hardwarePresent('hot_water', evidence ? 1 : 0)) ? temp : null;
  }

  // Kühlt die Anlage gerade? Das entscheidet der Kühlzähler, siehe
  // coolingCounterRunning(). Fehlt noch ein Vergleichswert, bei der ersten
  // Abfrage nach dem Start oder nach einem Ausfall, bleibt die bisherige
  // Anzeige stehen: Ein Sprung auf „Heizen“ für eine Abfrage löste „Status
  // geändert“ und die Meldung zweimal aus.
  _coolingRuns(v) {
    const running = coolingCounterRunning(this._coolingCounter, v.raw_hours_cooling, Date.now());
    return running ?? (this.getCapabilityValue('heatpump_state') === 'cooling');
  }

  // Meldet jeden neuen Eintrag im Fehlerspeicher über "Fehler aufgetreten" und
  // die Timeline, siehe newErrors(). Vorher löste nur der Wechsel von
  // Statuszeile 1 auf 4 aus: Eine Störung, die sich bis zur nächsten Abfrage
  // von selbst erledigte oder während eines Neustarts auftrat, ging verloren,
  // und eine anstehende kam nach jedem Neustart erneut. Den Stand hält der
  // Store über Neustarts hinweg.
  async _reportNewErrors(v) {
    if (!Array.isArray(v.errors)) return;
    const { fresh, knownUntil } = newErrors(plausibleLogEntries(v.errors, 700, 999), this._errorsKnownUntil);
    const lang = this.homey.i18n.getLanguage();
    for (const entry of fresh) {
      const error = `${entry.code} - ${errorText(entry.code, lang)}`;
      const hint = errorHint(entry.code, lang) || '';
      await this._triggerErrorOccurred.trigger(this, { error, hint }).catch(() => {});
      await this._notify(this._tl(`⚠️ Fehler aufgetreten: ${error}`, `⚠️ Error occurred: ${error}`) + (hint ? `. ${hint}` : ''));
    }
    if (knownUntil !== this._errorsKnownUntil) {
      this._errorsKnownUntil = knownUntil;
      await this.setStoreValue('errors_known_until', knownUntil)
        .catch((e) => this.error('Stand des Fehlerspeichers speichern fehlgeschlagen:', e.message));
    }
  }

  // Ist die Hardware hinter dieser Capability vorhanden?
  //
  // Ein Wert ungleich null beweist sie — und ab dann bleibt es dabei, wie bei
  // der Kühlungserkennung. Ohne dieses Merken wäre "0" für Momentanwerte
  // fatal: Heizleistung ist im Leerlauf 0 W, der Durchfluss der Wärmequelle
  // bei stehender Pumpe 0 l/h, und eine Ansaugtemperatur von 0,0 °C ist am
  // Verdampfer ein völlig realistischer Messwert. Die Capability würde dann
  // bei jedem Verdichtertakt entfernt und neu angelegt — und jedes Entfernen
  // löscht die Insights-Historie, die diese Sensoren gerade interessant macht.
  //
  // Nur beim erstmaligen Nachweis wird geschrieben; der Merker liegt im Store,
  // damit er einen App-Neustart überlebt und die Kachel nicht bis zum nächsten
  // Anlauf der Wärmepumpe verschwindet.
  async _hardwarePresent(capability, value) {
    if (value !== null && value !== 0) {
      if (!this._hardwareSeen[capability]) {
        this._hardwareSeen[capability] = true;
        try { await this.setStoreValue('hardware_seen', this._hardwareSeen); }
        catch (e) { this.error('hardware_seen speichern fehlgeschlagen:', e.message); }
      }
      return true;
    }
    return this._hardwareSeen[capability] === true;
  }

  _int(val) {
    if (val === null || val === undefined) return null;
    const n = parseInt(val, 10);
    return Number.isNaN(n) ? null : n;
  }

  // ─── Benachrichtigungen ────────────────────────────────────────────────────

  // Meldet eine Temperaturänderung an die Flows "fiel unter" bzw. "stieg
  // über", mit vorigem und neuem Wert. Ob eine Schwelle überschritten wurde,
  // prüft jeder Flow selbst, siehe droppedBelow().
  async _triggerTemperatureChange(previous, current, droppedTrigger, roseTrigger) {
    if (previous === null || current === null || previous === current) return;
    const trigger = current < previous ? droppedTrigger : roseTrigger;
    await trigger.trigger(this, {}, { temperature: current, previous }).catch(() => {});
  }

  /** Sendet eine Push-Benachrichtigung via Homey Notifications */
  _notify(excerpt) {
    return this.homey.notifications.createNotification({ excerpt })
      .catch((e) => this.error('Benachrichtigungs-Fehler:', e.message));
  }

  /** Gibt den deutschen oder englischen Text zurück je nach Homey-Sprache */
  _tl(de, en) {
    return this.homey.i18n.getLanguage() === 'de' ? de : en;
  }

}

module.exports = LuxtronikHeatpumpDevice;
