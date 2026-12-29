import { Freshness, MAX_AGE, observationTime } from './freshness.js';
import { StationClient } from './stationClient.js';
import * as path from 'path';
import { promises as fs } from 'node:fs';
import { batteryFieldForSensor, readBatteryLow } from './batteryFields.js';
import { RealtimeSource } from './realtimeSource.js';
import { bindSafeMode } from './safeModeBinding.js';
import { inferForCachedAccessory } from './sensorMap/bootstrap.js';
import { coerceValue } from './sensorMap/coerceValue.js';
import { legacyRowFilterState } from './sensorMap/compat.js';
import { detectConfigMode } from './sensorMap/configMode.js';
import { composeRowDisplayName, hapClean as sharedHapClean, } from './sensorMap/displayName.js';
import { legacyTypeForWrapperId } from './sensorMap/legacyDeviceType.js';
import { DISCOVERY_FILE, DiscoveryTracker, cleanupStaleTempFiles, loadDiscoveryStore, } from './sensorMap/persistence/discoveryStore.js';
import { NOTICES_FILE, appendNotice, loadNoticeStore, } from './sensorMap/persistence/noticesStore.js';
import { UI_STATE_FILE, loadUiStateStore } from './sensorMap/persistence/uiStateStore.js';
import { buildPlatformEffectiveMap, sensorMapShapeError, } from './sensorMap/platformEffectiveMap.js';
import { buildWrapperRouting, distributeViaRouting, routingKey, } from './sensorMap/routing.js';
import { resolveBatteryField } from './sensorMap/resolveBatteryField.js';
import { computeStructuralSignature } from './sensorMap/structuralSignature.js';
import { wrapperById } from './sensorMap/wrappers.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
/**
 * Re-export of the HAP Name sanitizer. Kept exported here for tests
 * that were written against `platform.hapClean` before the helper
 * moved to `sensorMap/displayName.ts`. The compat layer uses the
 * shared module directly.
 */
export const hapClean = sharedHapClean;
// normalizeMatchKey / toMatcherSet moved to sensorMap/stationMatch.ts
// (shared with the editor save pipeline since beta.17); re-exported
// here so existing importers and tests keep working.
import { filterStationInventory, indeterminateFilterStations, latestDiscoveryStationNames, normalizeMatchKey, toMatcherSet } from './sensorMap/stationMatch.js';
import { cachedPairFromUniqueId } from './sensorMap/cachedInventory.js';
export { normalizeMatchKey, toMatcherSet };
// Polling cadence for the AWN REST API. AWN's documented rate limit is
// 1 req/sec per apiKey, so any cadence above that is safe; 2 minutes
// matches the previous behavior and avoids surprising users.
const POLL_INTERVAL_MS = 2 * 60 * 1000;
/**
 * Normalize a `${mac}-${dataPoint}` uniqueId so its MAC prefix is
 * uppercase, leaving the dataPoint untouched. Cached uniqueIds
 * preserve whatever MAC casing the AWN API returned at registration
 * time; safe-mode value distribution uppercases the response MAC
 * before lookup, so the binding map must be keyed with a normalized
 * MAC to match. A MAC is `HH:HH:HH:HH:HH:HH` — 17 chars, hyphen at
 * index 17. Anything malformed is returned unchanged.
 */
function normalizeUniqueId(uniqueId) {
    if (uniqueId.length <= 18 || uniqueId[17] !== '-') {
        return uniqueId;
    }
    return uniqueId.slice(0, 17).toUpperCase() + uniqueId.slice(17);
}
export class AmbientWeatherSensorsPlatform {
    /**
     * The catalog version the BATTERY DECODER runs at (§19.6, PR #67
     * review F6). Only safe mode uses the frozen version 1 decoder.
     */
    decoderAdopted() {
        // Conversion must preserve the adopted battery polarity.
        return this.configMode !== 'safe-mode' ? this.catalogAdopted : 1;
    }
    constructor(log, config, api) {
        this.log = log;
        this.config = config;
        this.api = api;
        this.Service = this.api.hap.Service;
        this.Characteristic = this.api.hap.Characteristic;
        // this is used to track restored cached accessories
        this.accessories = [];
        // Same per-session-once log policy for stationFilter drops. The key
        // is the station MAC address (stable, present on every AWN payload)
        // so we surface one info-level line per dropped station per
        // Homebridge restart and stay quiet thereafter.
        this.loggedStationFilterDrops = new Set();
        // Tripped if stationFilter is set but matches zero stations in the
        // AWN response. Warn once per session — this is a config error the
        // user has to fix, not a transient situation.
        this.warnedStationFilterEmpty = false;
        // Tripped once we've emitted the "stationFilter active" confirmation
        // line for this session. Without this, users who configure a filter
        // that matches all available stations have no visible signal the
        // filter is working — they see the same accessories they had
        // before and assume it's broken. One line at startup is enough.
        this.loggedStationFilterSummary = false;
        // Tracks which stations we've already announced at startup. The
        // first time parseDevices sees a station MAC, we info-log its name
        // + MAC + sensor count so users can identify exactly which string
        // to put in their `stationFilter` config. Subsequent ticks stay
        // quiet. Logged BEFORE filtering so users running the plugin to
        // discover station names see every station their AWN account has,
        // not just the filtered subset.
        this.loggedDiscoveredStations = new Set();
        // Safe-mode bindings — populated by `safeModeStart()` only when
        // configMode === 'safe-mode'. Each binding pushes AWN values to
        // an EXISTING characteristic on a cached accessory via the
        // retained characteristic instance's `updateValue()` — never
        // `Service.updateCharacteristic` (which attaches a missing
        // characteristic on demand), never addService/removeService.
        // Distinct from `this.wrappers` because wrapper constructors
        // mutate the HAP graph, which safe mode forbids per
        // sensor-map.md §17.2. Keyed by normalized uniqueId (MAC
        // uppercased). See src/safeModeBinding.ts for the mapping.
        this.safeModeBindings = new Map();
        // Per-session log-once set for preserve-cached accessories (review
        // P1-2 / sensor-map §17.3): cached accessories whose kind/measurement
        // can't be inferred are kept, not unregistered, and announced once.
        this.loggedPreservedAccessories = new Set();
        // Sensor-map v2.0 configVersion detection outcome, computed once at
        // startup and never re-evaluated. Drives which startup pipeline
        // runs:
        //
        //   'legacy' / 'v2' — normal operation via `discoverDevices()`.
        //   'safe-mode'    — safe mode is contractually reconciliation-free
        //                     per sensor-map.md §17.2. `discoverDevices()`
        //                     is NOT called; `safeModeStart()` runs the
        //                     reduced pipeline instead — it binds existing
        //                     services/characteristics on cached
        //                     accessories (no register/deregister/rename/
        //                     updatePlatformAccessories, no HAP graph
        //                     mutation) and starts POLLING (realtime
        //                     disabled) to push fresh values through
        //                     `safeModePollAndDistribute()`. Accessories
        //                     it can't bind (extended-sensor / unknown /
        //                     custom-dataPoint / missing-characteristic)
        //                     stay frozen at last-known values. This keeps
        //                     live values flowing to identifiable native
        //                     sensors while never destroying user-critical
        //                     HomeKit state under an uninterpretable config.
        this.configMode = 'legacy';
        // Adoption stamps from mode detection (§18.3). (1, 1) covers legacy
        // mode and every unstamped v2 config; safe mode never reads them.
        this.catalogBaseline = 1;
        this.catalogAdopted = 1;
        this.freshness = new Freshness(message => this.log.warn(message));
        this.client = new StationClient();
        this.sleep = (delay) => this.client.sleep(delay);
        const C = this.Characteristic;
        this.freshness.include(C.CurrentTemperature, C.CurrentRelativeHumidity, C.CurrentAmbientLightLevel, C.AirQuality, C.PM10Density, C.PM2_5Density, C.CarbonDioxideLevel, C.CarbonDioxideDetected, C.LeakDetected, C.ContactSensorState, C.OccupancyDetected, C.SmokeDetected, C.MotionDetected);
        this.log.debug('Finished initializing platform:', this.config.platform);
        if (this.config._sensorMapV2 !== undefined || process.env.SENSOR_MAP_V2 !== undefined) {
            this.log.warn('The _sensorMapV2 and SENSOR_MAP_V2 switches are ignored since 2.1. Legacy settings are still supported.');
        }
        this.api.on('didFinishLaunching', () => {
            log.debug('Executed didFinishLaunching callback');
            // Detect config mode ONCE at startup. This is the authoritative
            // gate: in safe mode `discoverDevices()` is skipped and
            // `safeModeStart()` runs the reduced, reconciliation-free
            // pipeline instead. See the `configMode` field comment for the
            // full contract.
            const detected = detectConfigMode(this.config);
            this.configMode = detected.mode;
            this.catalogBaseline = detected.catalogBaseline ?? 1;
            this.catalogAdopted = detected.catalogAdopted ?? 1;
            for (const w of detected.warnings) {
                this.log.warn(w);
            }
            if (detected.safeModeBanner) {
                this.log.error(`SAFE MODE: ${detected.safeModeBanner}`);
            }
            // Load persisted discovery state + log detected config mode.
            // Non-blocking: swallow errors so a broken persistence store
            // never prevents the plugin from starting.
            // The dynamic-schema mechanism retired with the schema form
            // (beta.17, GA #56): the settings page never renders the form,
            // so no reduced schema is maintained. Remove any file a
            // pre-beta.17 install left behind — stale reduced schemas would
            // otherwise silently govern the unsaved-settings gate's
            // tolerance forever.
            if (typeof this.api.user?.storagePath === 'function') {
                const staleDynamicSchema = path.join(this.api.user.storagePath(), `.${PLUGIN_NAME}-v1.schema.json`);
                fs.rm(staleDynamicSchema, { force: true }).catch(() => { });
            }
            if (this.configMode === 'safe-mode') {
                // Per docs/architecture/sensor-map.md §17.2, safe mode is not a
                // hard freeze — it's "reconciliation skipped, updates
                // continue." Cached accessories keep running, polling /
                // realtime keeps pushing fresh values to their wrappers,
                // but there is NO register / deregister / rename /
                // updatePlatformAccessories / persistence write.
                // safeModeStart() runs that reduced pipeline; the full
                // register-and-reconcile discoverDevices() path is
                // deliberately not called.
                this.safeModeStart();
                return;
            }
            // run the method to discover / register your devices as accessories
            this.discoverDevices();
        });
        // Clean shutdown — stop the realtime websocket so its reconnect
        // backoff doesn't fire after Homebridge has begun tearing down.
        this.api.on('shutdown', () => {
            log.debug('Executed shutdown callback');
            this.freshness.stop();
            this.client.stop();
            this.realtimeSource?.stop();
            if (this.pollTimer) {
                clearInterval(this.pollTimer);
                this.pollTimer = undefined;
            }
            // Force-flush any pending discovery writes before Homebridge
            // finishes tearing down.
            this.v2Tracker?.flush(true).catch(e => this.log.warn(`[sensor-map v2] shutdown discovery flush failed: ${e.message}`));
        });
    }
    configureAccessory(accessory) {
        this.log.info('Loading accessory from cache:', accessory.displayName);
        this.accessories.push(accessory);
        const id = accessory.context?.device?.uniqueId;
        if (typeof id === 'string') {
            this.freshness.watch(normalizeUniqueId(id), accessory);
        }
    }
    async discoverDevices() {
        return this.discoverDevicesV2();
    }
    /**
     * Choose how to keep the registered wrappers updated. Two data-source
     * options:
     *
     *   "polling"  (default) — one platform-level setInterval, REST
     *                          fetch every 2 minutes.
     *   "realtime"           — opt-in; subscribe to AWN's socket.io
     *                          endpoint and push updates as they arrive
     *                          (~30s cadence indoors).
     *
     * CONSTRAINT (added in 1.6.0): embed display mode is incompatible with
     * the realtime data source. The combination produces a flood of HAP
     * Name-characteristic update notifications to every paired iOS
     * controller, which has been observed to drain phone battery ~5×-7×
     * faster than normal idle (solmssen, 2026-06-18, ~15 extended sensors
     * active). Polling caps the notification volume to roughly one batch
     * per 2 minutes, which keeps the drain negligible while still
     * delivering live-ish tile values. If the user has selected both, we
     * coerce to polling and warn — the user's intent ("live value in
     * tile") is preserved at a slightly slower cadence, which is the right
     * trade-off for an invisible side effect like battery drain.
     */
    startDataSource() {
        let dataSource = this.config.dataSource === 'realtime' ? 'realtime' : 'polling';
        if (dataSource === 'realtime' && this.config.extendedDisplayMode === 'embed') {
            this.log.warn('Embed display mode is incompatible with the realtime data source — '
                + 'the combination causes elevated iOS battery drain from HAP name-update '
                + 'notifications. Forcing polling for this run. To silence this warning, '
                + 'either switch the display mode to "Show generic names" or set the data '
                + 'source explicitly to "polling".');
            dataSource = 'polling';
        }
        this.log.info(`Data source: ${dataSource}`);
        if (dataSource === 'realtime') {
            this.startRealtime();
        }
        else {
            this.startPolling();
        }
    }
    /**
     * Reconcile both legacy and converted configurations.
     *
     * Pipeline:
     *   1. Fetch the raw AWN station payloads; apply stationFilter.
     *   2. Initialize persistence under
     *      `storagePath()/plugin-data/ambient-weather/` (NEVER
     *      `persistPath()` — HAP-scan / EISDIR hazard): stale-temp
     *      cleanup, ui-state load, and the platform-owned
     *      DiscoveryTracker (review P1-4) fed with this snapshot's
     *      post-filter observations.
     *   3. Assemble the effective sensor map (pure) from the tracker's
     *      merged discovery view — compat overrides for legacy configs,
     *      `config.sensorMap` for v2.
     *   4. Reconcile the cache (review P1-2): orphans are unregistered
     *      EXCEPT preserve-cached accessories (kind/measurement not
     *      inferable — kept with last-known values per §17.3); restored
     *      accessories have their cached structural signature (stored, or
     *      derived via `inferForCachedAccessory` + Battery-service
     *      presence) compared against the row's frozen signature — a
     *      mismatch re-registers the accessory and records a
     *      structural-change notice (§8.4/§9) instead of mutating the HAP
     *      graph in place.
     *   5. For every enabled, KNOWN, AWN-reported row: build a
     *      v1.7-compatible `context.device` carrying `type` (downgrade
     *      cache recognition) plus `kind`/`measurement`/
     *      `structuralSignature`, restore-or-create its accessory reusing
     *      the v1.7 UUID, instantiate the row-driven wrapper, and register
     *      it. Build the `(mac, dataPoint) → wrapper` routing map and seed
     *      each wrapper's current value.
     *   6. Start the poll / realtime data source; both fan out through
     *      `distributeViaRouting` (see distributeViaV2Routing).
     *
     * Custom (non-default) dataPoints register through the RESTORED
     * resolution table (Stage 4's table-restoration commit): a custom row
     * declaring a `(kind, measurement)` with a concrete wrapper class
     * resolves, registers, and routes like any known row. Kinds without a
     * wrapper class (co, leak, contact, occupancy) still resolve
     * `no-wrapper` and never register.
     *
     * Safe mode never reaches here — `didFinishLaunching` routes to
     * `safeModeStart()` first, before any persistence read that could
     * quarantine or write a file.
     */
    async discoverDevicesV2() {
        try {
            // Malformed v2 sensorMap (review finding 6): a PRESENT non-array
            // value is a hand-edit mistake. Treating it as empty would
            // register the FULL default exposure off a config error —
            // instead, freeze: no fetch, no persistence, no reconciliation,
            // cached accessories preserved. Checked before any side effect.
            const shapeError = sensorMapShapeError(this.config, this.configMode);
            if (shapeError) {
                this.log.error(shapeError);
                return;
            }
            let fetched = await this.fetchRawStations();
            while (!fetched && !this.client.stopped) {
                this.log.debug('No devices returned from the AWN API. Retrying in 60 seconds');
                await this.sleep(60000);
                if (this.client.stopped) {
                    return;
                }
                fetched = await this.fetchRawStations();
            }
            if (!fetched || this.client.stopped) {
                return;
            }
            const { uiState } = await this.initV2Persistence();
            // Telemetry determines what can be CREATED, not whether an existing
            // accessory is still configured. Retain a factual station/pair inventory
            // from discovery and HomeKit cache when AWN temporarily omits data.
            const rawStations = this.applyStationFilterV2(fetched);
            const inventory = new Map();
            for (const s of fetched) {
                inventory.set(s.macAddress.toUpperCase(), {
                    macAddress: s.macAddress, name: typeof s.info?.name === 'string' ? s.info.name : '',
                });
            }
            const discoveryNames = latestDiscoveryStationNames(this.v2Tracker.snapshot().entries);
            for (const entry of this.v2Tracker.snapshot().entries) {
                const mac = entry.stationMac.toUpperCase();
                const prior = inventory.get(mac);
                if (!prior) {
                    inventory.set(mac, { macAddress: entry.stationMac, name: discoveryNames.get(mac) ?? '' });
                }
                else if (!normalizeMatchKey(prior.name) && discoveryNames.has(mac)) {
                    prior.name = discoveryNames.get(mac);
                }
            }
            const cachedByPair = new Map();
            const cachedPairs = [];
            for (const accessory of this.accessories) {
                const uniqueId = accessory.context?.device?.uniqueId;
                const pair = cachedPairFromUniqueId(uniqueId);
                if (!pair) {
                    continue;
                }
                const rawMac = uniqueId.slice(0, 17);
                const { stationMac: mac, dataPoint } = pair;
                cachedByPair.set(`${mac}-${dataPoint}`, accessory);
                cachedPairs.push({ stationMac: mac, dataPoint });
                if (!inventory.has(mac)) {
                    inventory.set(mac, { macAddress: rawMac, name: '' });
                }
            }
            // A name filter cannot decide an unnamed cache-only station. Keep its
            // cache frozen rather than interpreting missing metadata as exclusion.
            const unknownFilterMacs = new Set(indeterminateFilterStations([...inventory.values()], this.config.stationFilter)
                .map(s => s.macAddress.toUpperCase()));
            const stations = filterStationInventory([...inventory.values()], this.config.stationFilter);
            const includedMacs = new Set(stations.map(s => s.macAddress.toUpperCase()));
            const resolutionStations = [...stations, ...[...inventory.values()]
                    .filter(s => unknownFilterMacs.has(s.macAddress.toUpperCase()))];
            if (unknownFilterMacs.size > 0) {
                this.log.warn(`Station filter membership is unknown for ${[...unknownFilterMacs].join(', ')}. `
                    + 'Keeping configured cached accessories unchanged. Restore station discovery or use MAC addresses in stationFilter.');
            }
            const isMultiStation = stations.length > 1;
            this.observeV2Stations(rawStations);
            const discovery = this.v2Tracker.snapshot();
            // Assemble the effective map (pure).
            const effectiveMap = buildPlatformEffectiveMap({
                config: this.config,
                configMode: this.configMode,
                stations: resolutionStations,
                cachedPairs,
                discovery,
                uiState,
                catalogBaseline: this.catalogBaseline,
                catalogAdopted: this.catalogAdopted,
            });
            this.logEffectiveMapDiagnostics(effectiveMap);
            const uncertainLegacyPairs = new Set();
            if (this.configMode === 'legacy') {
                for (const row of effectiveMap.rows) {
                    const station = inventory.get(row.stationMac);
                    if (station && legacyRowFilterState(this.config, row.dataPoint, station, isMultiStation) === 'unknown') {
                        uncertainLegacyPairs.add(`${row.stationMac}-${row.dataPoint}`);
                    }
                }
            }
            if (uncertainLegacyPairs.size > 0) {
                this.log.warn('Legacy includeOnly/excludeSensors cannot be evaluated without station names. '
                    + 'Affected cached accessories are kept unchanged. Restore station discovery and restart Homebridge.');
            }
            // Index raw stations by uppercased MAC for value/battery reads and
            // reported-field gating.
            const rawByMac = new Map();
            for (const s of rawStations) {
                rawByMac.set(s.macAddress.toUpperCase(), s);
            }
            const reconciled = [];
            for (const row of effectiveMap.rows) {
                if (row.kind === 'unrecognized' || !row.enabled || !includedMacs.has(row.stationMac)
                    || uncertainLegacyPairs.has(`${row.stationMac}-${row.dataPoint}`)) {
                    continue;
                }
                const raw = rawByMac.get(row.stationMac);
                const cached = cachedByPair.get(`${row.stationMac}-${row.dataPoint}`);
                const reported = raw !== undefined && Object.prototype.hasOwnProperty.call(raw.lastData, row.dataPoint);
                if (!reported && !cached) {
                    continue;
                }
                // The cache's original MAC casing owns the existing UUID even if AWN
                // changes its presentation or the station is absent this boot.
                const uniqueId = cached?.context.device.uniqueId ?? `${raw.macAddress}-${row.dataPoint}`;
                const macAddress = uniqueId.slice(0, uniqueId.indexOf('-'));
                // Initial value (review finding 7 + round 6): an uncoercible
                // reading must never fabricate a REAL zero observation (false
                // temperature / air-quality / trigger state). Seed only from a
                // successful coercion; otherwise leave the value UNSET — no
                // seed fires (every seed path guards on `typeof === 'number'`),
                // so a restored accessory's RETAINED HAP characteristic — which
                // can be newer than any context snapshot, since poll/realtime
                // update the characteristic without rewriting context — is what
                // the user keeps seeing (R6-3: a cached-context fallback here
                // re-seeded stale values over newer retained readings).
                //
                // The single v1.7-parity exception (R6-2): an invalid lastRain
                // STRING parsed to 0 in v1.7 ("never"). Only that dataPoint and
                // only the string shape — other timestamp rows (lightning_time,
                // future customs) had no such special case and stay unset.
                const rawReading = reported ? raw.lastData[row.dataPoint] : undefined;
                let value = reported ? coerceValue(row, rawReading) : undefined;
                if (value === undefined && row.dataPoint === 'lastRain' && typeof rawReading === 'string') {
                    value = 0;
                }
                const observed = raw && observationTime(raw.lastData);
                if (observed !== undefined && observed + MAX_AGE <= Date.now()) {
                    value = undefined;
                }
                // uniqueId keeps AWN's original MAC casing so the generated UUID
                // matches what v1.7 registered — cached accessories are reused,
                // not orphaned. The routing lookup key uses the row's uppercased
                // MAC (distributeViaRouting uppercases the payload MAC too).
                const device = {
                    macAddress,
                    uniqueId,
                    // Row-driven naming (review P1-1): the label comes from
                    // `row.name` — default-map name, or the user's rename override
                    // — composed with the same station-prefix/truncation recipe as
                    // v1.7. Keeps the platform displayName consistent with the
                    // extended wrappers' service labels, which also read row.name.
                    // Use the preview's same factual inventory and MAC fallback when
                    // discovery names are unavailable. Reusing an old cached name here
                    // would silently ignore an explicitly saved rename while offline.
                    displayName: composeRowDisplayName({ macAddress: row.stationMac, name: inventory.get(row.stationMac)?.name ?? '' }, row.name, isMultiStation),
                    type: legacyTypeForWrapperId(row.wrapperId),
                    value,
                    // Bootstrap battery seed resolves through the SAME shared
                    // reader as polling/realtime (review R17-1) — the invariant
                    // is every runtime battery read, including this first one,
                    // so the initial context/HAP seed can never drift from what
                    // later ticks resolve.
                    batteryLow: raw ? readBatteryLow(raw.lastData, resolveBatteryField(effectiveMap, row.stationMac, row.dataPoint) ?? undefined, this.decoderAdopted()) : undefined,
                };
                reconciled.push({ row, device, routingUid: `${row.stationMac}-${row.dataPoint}` });
            }
            // Unregister cached accessories no longer backed by a reconciled
            // row (matches by uniqueId — stable across renames) — EXCEPT
            // preserve-cached accessories (review P1-2 / §17.3): a cached
            // accessory whose kind + measurement can't be inferred stays in
            // HomeKit with last-known values rather than being destroyed. It
            // re-enters normal reconciliation once it becomes inferable (e.g.
            // AWN starts reporting its dataPoint again) on a later reconcile.
            const currentUniqueIds = new Set(reconciled.map(r => r.device.uniqueId));
            const configuredByPair = new Map(effectiveMap.rows.map(row => [`${row.stationMac}-${row.dataPoint}`, row]));
            const orphans = this.accessories.filter((accessory) => {
                const uniqueId = accessory.context?.device?.uniqueId;
                return !uniqueId || !currentUniqueIds.has(uniqueId);
            });
            for (const orphan of orphans) {
                const uid = orphan.context?.device?.uniqueId;
                const pair = cachedPairFromUniqueId(uid);
                if (pair && (includedMacs.has(pair.stationMac) || unknownFilterMacs.has(pair.stationMac))
                    && uncertainLegacyPairs.has(`${pair.stationMac}-${pair.dataPoint}`)) {
                    continue;
                }
                if (typeof uid === 'string' && unknownFilterMacs.has(uid.slice(0, uid.indexOf('-')).toUpperCase())) {
                    const row = configuredByPair.get(`${uid.slice(0, uid.indexOf('-')).toUpperCase()}-${uid.slice(uid.indexOf('-') + 1)}`);
                    if (row && row.kind !== 'unrecognized' && row.enabled) {
                        continue;
                    }
                }
                if (inferForCachedAccessory(orphan, { trustV2Cache: this.configMode === 'v2' }).status === 'preserve-cached') {
                    const uid = orphan.context?.device?.uniqueId ?? orphan.displayName;
                    if (!this.loggedPreservedAccessories.has(uid)) {
                        this.loggedPreservedAccessories.add(uid);
                        this.log.info(`Preserving cached accessory [${orphan.displayName}]: its sensor kind/measurement `
                            + 'cannot be inferred yet. It stays in HomeKit with last-known values (sensor-map §17.3).');
                    }
                    continue;
                }
                this.log.info(`De-registering accessory [${orphan.displayName}]. Its mapping was removed, disabled, `
                    + 'or excluded by the station filter.');
                this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [orphan]);
                if (typeof orphan.context?.device?.uniqueId === 'string') {
                    this.freshness.remove(normalizeUniqueId(orphan.context.device.uniqueId));
                }
                const idx = this.accessories.indexOf(orphan);
                if (idx >= 0) {
                    this.accessories.splice(idx, 1);
                }
            }
            // Restore-or-create each accessory. New accessories are registered
            // AFTER wrapper construction (below) so HAP sees the full service
            // graph, matching the v1.6.0 ordering.
            const accessoryByRoutingUid = new Map();
            const deviceByRoutingUid = new Map();
            const newAccessories = [];
            const stagedReplacements = [];
            for (const { row, device, routingUid } of reconciled) {
                const uuid = this.api.hap.uuid.generate(device.uniqueId);
                const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);
                // The v2 context retains the legacy `type` (downgrade cache
                // recognition) ALONGSIDE the row identity fields: `kind`,
                // `measurement`, and the frozen `structuralSignature` (review
                // P1-2), so subsequent boots compare signatures instead of
                // re-deriving from the HAP graph.
                const v2Context = {
                    ...device,
                    kind: row.kind,
                    measurement: row.measurement,
                    structuralSignature: row.structuralSignature,
                };
                let accessory;
                if (existingAccessory) {
                    const cachedSignature = this.cachedSignatureFor(existingAccessory, row);
                    if (cachedSignature !== undefined && cachedSignature !== row.structuralSignature) {
                        // Structural change (§9): the cached HAP graph no longer
                        // matches the row's frozen signature (e.g. the user set
                        // `batteryField: null`, detaching the Battery sub-service).
                        // Mutating the graph in place leaves HomeKit clients with a
                        // stale accessory shape — stage a replacement; the swap
                        // happens after wrapper construction proves out (R6-1).
                        const candidate = new this.api.platformAccessory(device.displayName, uuid);
                        candidate.context.device = v2Context;
                        stagedReplacements.push({
                            old: existingAccessory,
                            candidate,
                            row,
                            cachedSignature,
                            displayName: device.displayName,
                        });
                        accessory = candidate;
                    }
                    else {
                        this.log.info('Restoring existing accessory from cache:', existingAccessory.displayName);
                        if (existingAccessory.displayName !== device.displayName) {
                            this.log.info(`Renaming accessory: "${existingAccessory.displayName}" -> "${device.displayName}"`);
                            existingAccessory.displayName = device.displayName;
                        }
                        existingAccessory.getService(this.Service.AccessoryInformation)
                            ?.updateCharacteristic(this.Characteristic.Name, device.displayName);
                        existingAccessory.context.device = v2Context;
                        this.api.updatePlatformAccessories([existingAccessory]);
                        accessory = existingAccessory;
                    }
                }
                else {
                    this.log.info('Adding new accessory:', device.displayName);
                    accessory = new this.api.platformAccessory(device.displayName, uuid);
                    accessory.context.device = v2Context;
                    newAccessories.push({ accessory, row });
                }
                accessoryByRoutingUid.set(routingUid, accessory);
                deviceByRoutingUid.set(routingUid, device);
            }
            // Instantiate row-driven wrappers + build the routing map. A single
            // bad row is isolated inside buildWrapperRouting (logged + dropped).
            const reconciledMap = {
                rows: reconciled.map(r => r.row),
                errors: [], warnings: [], notes: [],
            };
            this.v2Routing = buildWrapperRouting(this, reconciledMap, (uid) => accessoryByRoutingUid.get(uid));
            // Retain the reconciled map for the shared battery-field reader —
            // every routing entry's row is in it, so runtime resolution always
            // finds the same adjudicated row the wrapper was built from.
            this.v2EffectiveMap = reconciledMap;
            // Seed each freshly-constructed wrapper with its current value so
            // HomeKit has something to display before the first poll/realtime
            // tick. This is the ONLY seed path for extended wrappers — their
            // constructors deliberately don't self-seed (subclass formatter
            // state isn't ready until after super() returns). Battery seeds from
            // context at construction time (batteryOptionsFor), so no
            // setBatteryLow here — matching the v1.6.0 discovery seed.
            for (const entry of this.v2Routing.values()) {
                const routingUid = `${entry.row.stationMac}-${entry.row.dataPoint}`;
                const accessory = accessoryByRoutingUid.get(routingUid);
                this.freshness.watch(routingUid, accessory);
                const station = rawByMac.get(entry.row.stationMac);
                const observed = station && observationTime(station.lastData);
                if (this.freshness.rejectExpired(routingUid, observed)) {
                    continue;
                }
                const device = deviceByRoutingUid.get(routingUid);
                if (!device || typeof device.value !== 'number') {
                    continue;
                }
                try {
                    const value = device.value;
                    const valid = entry.row.kind !== 'unrecognized' && (entry.row.measurement !== 'boolean' || value === 0 || value === 1);
                    this.freshness.publish(routingUid, observed, valid, () => entry.wrapper.setValue(value));
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    this.log.warn(`Initial value seed failed for ${device.displayName}: ${message}`);
                }
            }
            // Register the new accessories now that their service graphs
            // exist — but ONLY those whose wrapper actually constructed
            // (review finding 8). buildWrapperRouting isolates a throwing
            // constructor by dropping that row from the routing map; the
            // matching new accessory must be dropped too, or it would be
            // registered with an incomplete HAP graph and no way to ever
            // receive a value. (RESTORED accessories with a failed wrapper
            // stay registered — they're already in HomeKit with a full cached
            // graph; v1.7 behaved the same when createSensorWrapper returned
            // undefined.)
            for (const { accessory, row } of newAccessories) {
                if (!this.v2Routing.has(routingKey(row.stationMac, row.dataPoint))) {
                    this.log.warn(`Not registering new accessory [${accessory.displayName}]: its wrapper failed to `
                        + 'construct (see the [routing] error above), so its HAP graph is incomplete.');
                    continue;
                }
                this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
            }
            // Complete the STAGED structural replacements (review R6-1). The
            // candidate's wrapper has now either constructed (its routing
            // entry exists) or failed. Success: unregister the old accessory,
            // record the structural-change notice, register the candidate.
            // Failure: the OLD accessory stays registered with its full
            // cached graph (frozen at last-known values — no routing entry),
            // and NO notice is written; a throwing replacement wrapper never
            // costs the user the accessory.
            for (const staged of stagedReplacements) {
                const key = routingKey(staged.row.stationMac, staged.row.dataPoint);
                if (!this.v2Routing.has(key)) {
                    this.log.warn(`Keeping cached accessory [${staged.old.displayName}]: its structural replacement's `
                        + 'wrapper failed to construct (see the [routing] error above). The accessory stays '
                        + 'registered with last-known values; no structural change was applied.');
                    continue;
                }
                this.log.warn(`Structural change for [${staged.displayName}]: `
                    + `"${staged.cachedSignature}" -> "${staged.row.structuralSignature}". Re-registering the accessory.`);
                // The destructive swap is BACK-TO-BACK (review R7): no awaited
                // filesystem I/O between unregister and register, so the
                // no-accessory window is as narrow as HAP allows — a process
                // exit mid-notice can no longer strand the user with neither
                // accessory registered.
                this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staged.old]);
                const idx = this.accessories.indexOf(staged.old);
                if (idx >= 0) {
                    this.accessories.splice(idx, 1);
                }
                try {
                    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staged.candidate]);
                }
                catch (error) {
                    // Registration failed after the unregister: drop the
                    // candidate's routing entry (its wrapper must not receive
                    // values for an unregistered accessory) and try to put the
                    // old accessory back so the user isn't left with nothing.
                    // NO notice is written — a notice must only ever describe a
                    // change that actually completed.
                    const message = error instanceof Error ? error.message : String(error);
                    this.log.error(`Failed to register the replacement for [${staged.displayName}]: ${message}. `
                        + 'Attempting to restore the previous accessory.');
                    this.v2Routing.delete(key);
                    // Best-effort candidate cleanup FIRST (review R8): a throwing
                    // registerPlatformAccessories is not side-effect-free —
                    // Homebridge adds the accessory to cachedPlatformAccessories
                    // before bridging it, so the candidate can remain partially
                    // cached/bridged under the SAME UUID and silently block the
                    // old accessory's re-registration (which would then log a
                    // false "Restored" success). Unregistering the candidate
                    // clears any partial state; when nothing actually registered
                    // it is a harmless no-op, and its own throw is swallowed.
                    try {
                        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staged.candidate]);
                    }
                    catch (cleanupError) {
                        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
                        this.log.debug(`Candidate cleanup after the failed registration reported: ${cleanupMessage}`);
                    }
                    try {
                        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [staged.old]);
                        this.accessories.push(staged.old);
                        this.log.warn(`Restored previous accessory [${staged.old.displayName}] after the replacement failed to register.`);
                    }
                    catch (restoreError) {
                        const restoreMessage = restoreError instanceof Error ? restoreError.message : String(restoreError);
                        this.log.error(`Could not restore previous accessory [${staged.old.displayName}]: ${restoreMessage}. `
                            + 'Restart Homebridge to re-run reconciliation.');
                    }
                    continue;
                }
                // Auxiliary persistence strictly AFTER the swap completed: the
                // notice describes a change that actually happened.
                await this.appendStructuralNoticeV2(staged.row, staged.cachedSignature);
            }
            if (!this.client.stopped) {
                this.startDataSource();
            }
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.error('ERROR:', message);
        }
    }
    /**
     * v2 twin of parseDevices' station-level filtering. Announces each
     * discovered station once per restart (users learn the exact
     * `stationFilter` strings from these lines), then applies the filter
     * with v1's matching rules (info.name OR MAC, case-insensitive,
     * whitespace-trimmed). Log strings and the per-session log-once sets
     * are shared with the v1 path verbatim — only one path runs per boot,
     * so the sets never collide. `stationFilter` is applied uniformly in
     * legacy AND v2 config modes: it's a platform-instance concern (multi-
     * Home child bridges), not a sensor-map concern, and configMode
     * detection deliberately doesn't classify it as a legacy toggle.
     */
    applyStationFilterV2(stations) {
        // A partial live payload may omit info.name. Last observed station metadata
        // still settles name filters and naming, without fabricating sensor data.
        const names = latestDiscoveryStationNames(this.v2Tracker?.snapshot().entries ?? []);
        stations = stations.map(station => normalizeMatchKey(station.info?.name) ? station : {
            ...station, info: { ...station.info, name: names.get(station.macAddress.toUpperCase()) ?? '' },
        });
        for (const station of stations) {
            if (!this.loggedDiscoveredStations.has(station.macAddress)) {
                const sensorCount = Object.keys(station.lastData ?? {}).length;
                this.log.info(`Discovered station "${station.info?.name ?? '(unnamed)'}" `
                    + `(MAC: ${station.macAddress}) — ${sensorCount} sensor fields reported`);
                this.loggedDiscoveredStations.add(station.macAddress);
            }
        }
        const stationMatchers = toMatcherSet(this.config.stationFilter);
        if (stationMatchers.size === 0) {
            return stations;
        }
        const matched = [];
        for (const station of stations) {
            const nameKey = normalizeMatchKey(station.info?.name ?? '');
            const macKey = normalizeMatchKey(station.macAddress ?? '');
            const hit = (nameKey.length > 0 && stationMatchers.has(nameKey))
                || (macKey.length > 0 && stationMatchers.has(macKey));
            if (hit) {
                matched.push(station);
            }
            else if (!this.loggedStationFilterDrops.has(station.macAddress)) {
                this.log.info(`Station "${station.info?.name ?? '(unnamed)'}" (MAC: ${station.macAddress}) `
                    + 'filtered out by stationFilter');
                this.loggedStationFilterDrops.add(station.macAddress);
            }
        }
        if (matched.length === 0 && !this.warnedStationFilterEmpty) {
            this.log.warn(`stationFilter is set but matched zero stations in the AWN response. `
                + `Filter values: [${[...stationMatchers].join(', ')}]. No accessories will be exposed by this platform instance.`);
            this.warnedStationFilterEmpty = true;
        }
        else if (matched.length > 0 && !this.loggedStationFilterSummary) {
            this.log.info(`stationFilter active: [${[...stationMatchers].join(', ')}] — `
                + `${matched.length} of ${stations.length} station(s) passed`);
            this.loggedStationFilterSummary = true;
        }
        return matched;
    }
    /**
     * Reject malformed snapshots before reconciliation or safe-mode updates.
     */
    async fetchRawStations() {
        this.log.debug('Fetching sensors from Ambient Weather API');
        try {
            const url = `https://rt.ambientweather.net/v1/devices?applicationKey=${this.config.applicationKey}&apiKey=${this.config.apiKey}`;
            const data = await this.client.read(url, message => this.log.warn(message));
            if (data === undefined) {
                return undefined;
            }
            if (!Array.isArray(data)) {
                // Non-array body with a JSON content-type: a malformed snapshot,
                // not an empty inventory. v1.7's parseDevices treated non-array
                // input as zero stations, but v2's reconciler DEREGISTERS from
                // its inventory — so treat it as a failed fetch and retry rather
                // than wiping the cache off a transient API glitch.
                this.log.warn('AWN response is not a station array; treating as a failed snapshot (no reconciliation this attempt).');
                return undefined;
            }
            const stations = [];
            for (const s of data) {
                // ANY invalid station entry in a non-empty response marks the
                // whole snapshot as failed. Silently skipping the bad entry
                // would let a transiently malformed payload (e.g. `[{}]` during
                // an AWN incident) masquerade as an authoritative inventory —
                // and the reconciler would unregister every cached accessory,
                // destroying HomeKit rooms/automations. v1.7's parseDevices
                // THREW on the same input (Object.entries(undefined)) and
                // preserved the cache via the retry path; match that outcome.
                // A genuinely empty array is a valid observation, not permission to
                // remove configured cached accessories; reconciliation retains them.
                if (!s || typeof s !== 'object') {
                    this.log.warn('AWN response contains a non-object station entry; treating as a failed snapshot (no reconciliation this attempt).');
                    return undefined;
                }
                const rec = s;
                if (typeof rec.macAddress !== 'string' || rec.macAddress.length === 0) {
                    this.log.warn('AWN response contains a station without a macAddress; treating as a failed snapshot (no reconciliation this attempt).');
                    return undefined;
                }
                if (!rec.lastData || typeof rec.lastData !== 'object' || Array.isArray(rec.lastData)) {
                    this.log.warn(`AWN response station ${rec.macAddress} has no lastData object; treating as a failed snapshot (no reconciliation this attempt).`);
                    return undefined;
                }
                stations.push({
                    macAddress: rec.macAddress,
                    info: rec.info,
                    lastData: rec.lastData,
                });
            }
            return stations;
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.error('ERROR:', message);
            return undefined;
        }
    }
    /**
     * Initialize v2 persistence: clean stale temp files, load the
     * discovery store into a platform-owned DiscoveryTracker (review
     * P1-4 — the live pipeline is the producer of the plugin's discovery
     * registry, a role the retired shadow observer used to fill), and
     * load the ui-state store. Idempotent — the tracker is created once
     * and survives the discover-retry recursion.
     *
     * The persist dir is `storagePath()/plugin-data/ambient-weather/` — we
     * deliberately avoid `persistPath()` because HAP-NodeJS scans that tree
     * and a subdirectory there crashes it with EISDIR (v2.0.0-beta.1).
     * Never called in safe mode (didFinishLaunching routes to
     * safeModeStart first), so safe mode still performs zero persistence
     * reads or writes.
     */
    v2PersistDir() {
        return path.join(this.api.user.storagePath(), 'plugin-data', 'ambient-weather');
    }
    v2PersistLog() {
        return {
            info: (m) => this.log.info(m),
            warn: (m) => this.log.warn(m),
            debug: (m) => this.log.debug(m),
        };
    }
    async initV2Persistence() {
        const persistDir = this.v2PersistDir();
        const persistLog = this.v2PersistLog();
        if (!this.v2Tracker) {
            await cleanupStaleTempFiles(persistDir, persistLog);
            const initial = await loadDiscoveryStore(path.join(persistDir, DISCOVERY_FILE), persistLog);
            this.v2Tracker = new DiscoveryTracker({
                filePath: path.join(persistDir, DISCOVERY_FILE),
                log: persistLog,
                initial,
            });
        }
        // ui-state.json is UI-SERVER-owned (§8.5): the platform is a
        // read-only consumer here, so a corrupt file is read as empty and
        // left in place — quarantine-rename belongs to the owning writer,
        // never to this process (review #43 round 3).
        const uiState = await loadUiStateStore(path.join(persistDir, UI_STATE_FILE), persistLog, undefined, { quarantineCorrupt: false });
        return { uiState };
    }
    /**
     * Feed every post-filter (station, dataPoint) pair into the discovery
     * tracker and kick a throttled flush. Called at discovery and on
     * each v2 poll tick, so discovery.json keeps accumulating.
     */
    observeV2Stations(stations) {
        if (!this.v2Tracker) {
            return;
        }
        for (const s of stations) {
            for (const dp of Object.keys(s.lastData)) {
                this.v2Tracker.observe(s.macAddress, s.info?.name ?? '', dp);
            }
        }
        // Fire-and-forget; the tracker throttles lastSeen-only writes and
        // logs its own failures.
        this.v2Tracker.flush().catch(() => { });
    }
    /**
     * Resolve the structural signature of a CACHED accessory for
     * comparison against its row's frozen signature (review P1-2 / §9).
     *
     * v2-written caches carry the signature verbatim in
     * `context.device.structuralSignature`. v1.7-written caches don't —
     * derive one from the same inputs the signature hashes: inferred
     * kind + measurement, Battery sub-service presence on the actual HAP
     * graph, and the row's wrapper descriptor. Derivation necessarily
     * uses the CURRENT wrapper schemaVersion (the old one is unknowable),
     * so a schemaVersion bump re-registers only v2-written caches —
     * v1.7 caches adopt the current version silently. Returns undefined
     * when nothing can be derived (uninferable cache) — the caller then
     * adopts the row's signature without re-registration.
     */
    cachedSignatureFor(accessory, row) {
        const stored = accessory.context?.device?.structuralSignature;
        if (typeof stored === 'string' && stored.length > 0) {
            return stored;
        }
        const inference = inferForCachedAccessory(accessory);
        if (inference.status !== 'inferred') {
            return undefined;
        }
        const hasBattery = accessory.getService(this.Service.Battery) !== undefined;
        const derived = computeStructuralSignature(inference.kind, inference.measurement, hasBattery, wrapperById(row.wrapperId));
        // Legacy-normalization exception (review R3-4): v1.7 attached the
        // Battery sub-service only when telemetry happened to report the
        // batt* field on the discovery tick, so a perfectly valid canonical
        // cache can lack `battery:1` through no configuration change of the
        // user's. When a SIGNATURE-LESS cache differs from the row ONLY by
        // that missing battery, adopt the row's signature and let the
        // row-driven wrapper attach the Battery service in place — exactly
        // what v1.7 itself would have done on the next battery-reporting
        // tick. Applies strictly to the derived (v1.7-cache) path and the
        // missing→present direction: stored v2 signatures and battery
        // REMOVAL (`batteryField: null`) still re-register.
        if (!hasBattery
            && derived.replace('|battery:0|', '|battery:1|') === row.structuralSignature) {
            this.log.debug(`Adopting signature-less cache for [${accessory.displayName}]: differs only by the `
                + 'telemetry-conditioned Battery sub-service, which the wrapper attaches in place.');
            return row.structuralSignature;
        }
        return derived;
    }
    /**
     * Record a structural-change notice (sensor-map §8.4) so the UI can
     * explain why an accessory was re-registered (and its HomeKit room /
     * automations detached). Best-effort: a persistence failure logs and
     * never blocks reconciliation.
     */
    async appendStructuralNoticeV2(row, oldSignature) {
        try {
            const persistLog = this.v2PersistLog();
            const file = path.join(this.v2PersistDir(), NOTICES_FILE);
            const current = await loadNoticeStore(file, persistLog);
            await appendNotice(file, current, row.stationMac, row.dataPoint, oldSignature, row.structuralSignature, persistLog);
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.log.warn(`Failed to record structural-change notice for ${row.stationMac}|${row.dataPoint}: ${message}`);
        }
    }
    /**
     * Surface effective-map diagnostics. Config-attributable errors (e.g.
     * a custom row's `no-wrapper` for a kind without a concrete wrapper
     * class) log at info so the user learns their sensor was rejected;
     * warnings and attribution-free notes stay at debug.
     */
    logEffectiveMapDiagnostics(map) {
        for (const e of map.errors) {
            this.log.info(`[sensor-map v2] override error (${e.code})${e.dataPoint ? ` for ${e.dataPoint}` : ''}: ${e.message}`);
        }
        for (const w of map.warnings) {
            this.log.debug(`[sensor-map v2] override warning (${w.code}): ${w.message}`);
        }
        for (const n of map.notes) {
            // Config-attributable notes (source 'override' — e.g. the Stage-4
            // battery-ownership pass's duplicate-battery-owner and
            // orphan-battery-field) are user-actionable: surface at info per
            // the design doc. Internal-invariant default-map notes stay at
            // debug.
            if (n.source === 'override') {
                this.log.info(`[sensor-map v2] note (${n.code}): ${n.message}`);
            }
            else {
                this.log.debug(`[sensor-map v2] note (${n.code}/${n.source}): ${n.message}`);
            }
        }
    }
    /**
     * v2 value distribution — the single boundary BOTH transports
     * converge on: polling delivers raw station payloads here directly,
     * and realtime reconstructs its per-update stream back into the same
     * payload shape (`updatesToStationPayloads`) first.
     *
     * Sensor VALUES go through the Stage-3 routing mechanism
     * (`distributeViaRouting`); the standalone batt* datapoints the
     * router deliberately ignores are read per routing entry through the
     * shared `resolveBatteryField(effectiveMap, mac, dp)` reader — the
     * same ownership-adjudicated authority the wrapper's Battery
     * sub-service was built from — and pushed as HomeKit's `true = low`
     * boolean.
     */
    distributeViaV2Routing(stations) {
        const routing = this.v2Routing;
        if (!routing) {
            return;
        }
        distributeViaRouting(this, routing, stations, this.freshness);
        const lastDataByMac = new Map();
        for (const s of stations) {
            lastDataByMac.set(s.macAddress.toUpperCase(), s.lastData);
        }
        for (const entry of routing.values()) {
            if (!entry.wrapper.setBatteryLow) {
                continue;
            }
            const row = entry.row;
            const field = resolveBatteryField(this.v2EffectiveMap, row.stationMac, row.dataPoint);
            if (!field) {
                continue;
            }
            const lastData = lastDataByMac.get(row.stationMac.toUpperCase());
            if (!lastData) {
                continue;
            }
            const low = readBatteryLow(lastData, field, this.decoderAdopted());
            if (low !== undefined) {
                entry.wrapper.setBatteryLow(low);
            }
        }
    }
    /**
     * Reshape the realtime source's pre-digested `(uniqueId, value)`
     * updates back into raw per-station payloads so the v2 path routes them
     * through the SAME `distributeViaRouting` boundary the poll path uses.
     * The realtime source now forwards every PRESENT field — including the
     * batt* fields — as its own update, so the reconstructed `lastData`
     * carries the battery datapoints the shared battery reader consumes.
     *
     * The reconstruction uses a NULL-PROTOTYPE record (PR #67 review
     * R3-F1): a forwarded field literally named `__proto__` (a
     * prototype-safe own key on the JSON-parsed source) would, on a plain
     * `{}`, invoke the prototype setter and make an UNRELATED sensor's
     * value appear as an inherited property — e.g. a crafted
     * `{"leak1":0,"__proto__":{"batleak1":0}}` could synthesize a healthy
     * battery reading. A null-prototype record makes every assignment an
     * own data property with no inheritance, so a battery/state lookup
     * sees only genuinely reported own fields.
     */
    updatesToStationPayloads(updates) {
        const byMac = new Map();
        for (const u of updates) {
            const norm = normalizeUniqueId(u.uniqueId);
            if (norm.length <= 18 || norm[17] !== '-') {
                continue;
            }
            const mac = norm.slice(0, 17);
            const dataPoint = norm.slice(18);
            let lastData = byMac.get(mac);
            if (!lastData) {
                lastData = Object.create(null);
                byMac.set(mac, lastData);
            }
            lastData[dataPoint] = u.value;
        }
        return [...byMac.entries()].map(([macAddress, lastData]) => ({ macAddress, lastData }));
    }
    /**
     * Safe-mode entrypoint — the reduced pipeline for
     * `configMode === 'safe-mode'` per sensor-map.md §17.2. Reads
     * cached accessories that HAP already restored (via
     * `configureAccessory`), and for each KNOWN native default-map
     * accessory whose primary service + value characteristic(s) are
     * already attached, builds a `SafeModeBinding` (see
     * `src/safeModeBinding.ts`) that pushes fresh values through the
     * RETAINED `Characteristic` instance's `updateValue()`. It does
     * NOT construct v1.6.0 wrapper objects — those mutate the HAP
     * graph via `addService` / `removeService` in their constructors.
     * Bindings are keyed by normalized uniqueId (MAC uppercased) so
     * the value-distribution lookup matches regardless of cache
     * casing.
     *
     * What safe mode explicitly does NOT do:
     *   - construct wrapper objects or otherwise mutate the HAP graph
     *     (no `addService` / `removeService`; no attaching a missing
     *     characteristic via `updateCharacteristic`);
     *   - call `registerPlatformAccessories` / `unregisterPlatformAccessories`;
     *   - call `updatePlatformAccessories` (no displayName rewrites);
     *   - write to any plugin persistence file;
     *   - reconcile against `parseDevices`'s "orphan" set;
     *   - run realtime — transport is polling ONLY (realtime would
     *     require interpreting apiKey/applicationKey semantics from the
     *     unsupported config).
     *
     * Value distribution runs through `safeModePollAndDistribute()`
     * (NOT the normal `distribute()` / `parseDevices()` path — those
     * apply config-derived sensor toggles / include-exclude / station
     * filters we can't safely interpret in safe mode). It reads the
     * raw AWN JSON and pushes each bound sensor's value + battery by
     * uniqueId. Accessories that couldn't be bound — extended-sensor
     * types, unrecognized cached types, custom dataPoints, or missing
     * characteristics — stay frozen at their cached HAP values.
     */
    safeModeStart() {
        this.log.error(`SAFE MODE ACTIVE: reconciliation disabled. ${this.accessories.length} cached `
            + `accessor${this.accessories.length === 1 ? 'y stays' : 'ies stay'} available; polling continues `
            + 'to push fresh values. Fix your config and restart Homebridge to resume normal operation.');
        // Bind to existing services + characteristics on each cached
        // accessory. `bindSafeMode` NEVER calls addService or removeService
        // — accessories whose expected primary service is absent get
        // skipped, keeping their cached HAP values intact.
        for (const accessory of this.accessories) {
            const uniqueId = accessory.context?.device?.uniqueId;
            if (typeof uniqueId !== 'string' || uniqueId.length === 0) {
                continue;
            }
            const binding = bindSafeMode(this, accessory);
            if (!binding) {
                // Extended-sensor types, unrecognized cached types, or
                // native types whose expected primary service is missing:
                // Preserve unbound services without changing their HAP status.
                this.freshness.remove(normalizeUniqueId(uniqueId));
                continue;
            }
            // Key by normalized uniqueId (MAC prefix uppercased). Cached
            // uniqueIds preserve whatever MAC casing the AWN API returned
            // at registration time, but `safeModePollAndDistribute`
            // uppercases the response MAC before lookup — so a lower-case
            // cache would never match. Normalizing at both ends fixes it.
            this.safeModeBindings.set(normalizeUniqueId(uniqueId), binding);
            // Seed from cached numeric value so the first-tick reading
            // has something to display until AWN's next payload arrives.
            const value = accessory.context?.device?.value;
            if (typeof value === 'number') {
                try {
                    binding.setValue(value);
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    this.log.debug(`safe-mode seed failed for ${accessory.displayName}: ${message}`);
                }
            }
        }
        const bound = this.safeModeBindings.size;
        const frozen = this.accessories.length - bound;
        this.log.info(`Safe-mode bound ${bound} cached accessor${bound === 1 ? 'y' : 'ies'} for value updates.`);
        if (frozen > 0) {
            this.log.warn(`Safe-mode: ${frozen} cached accessor${frozen === 1 ? 'y' : 'ies'} will stay frozen at last-known values `
                + '(extended-sensor types, unrecognized cached types, or missing HAP characteristics — safe mode does not '
                + 'attempt value updates on these to avoid interpreting the unsupported config).');
        }
        // Safe-mode transport is polling only. Realtime would require
        // us to trust the user's apiKey/applicationKey + interpret
        // realtime payload shapes, and complicates the "no config
        // interpretation" contract. Polling reads the same REST endpoint
        // v1.6.0 uses, hands the raw JSON to `safeModePollAndDistribute`,
        // and pushes values by uniqueId — no `parseDevices`, no config
        // filters, no toggle interpretation.
        this.log.info('Safe-mode data source: polling (realtime disabled in safe mode).');
        if (this.pollTimer) {
            return;
        }
        this.pollTimer = setInterval(() => {
            this.safeModePollAndDistribute().catch((error) => {
                const message = error instanceof Error ? error.message : String(error);
                this.log.warn('Safe-mode poll tick failed:', message);
            });
        }, POLL_INTERVAL_MS);
    }
    /**
     * Fetch the raw AWN payload and push each (station, dataPoint)
     * value directly to the matching safe-mode binding — bypassing
     * `parseDevices()` entirely so config filters (sensor toggles,
     * include/exclude lists, station filters) never touch the flow.
     *
     * Safe mode's contract: the config version is unsupported, so we
     * cannot interpret its filters safely. We CAN still identify
     * cached accessories by their uniqueId (`${mac}-${dataPoint}`),
     * so this path just looks each AWN field up in the binding map
     * and pushes if we recognize it. Anything else — including
     * fields that the config's filters would have dropped in normal
     * mode — is silently ignored.
     */
    async safeModePollAndDistribute() {
        if (!this.config.apiKey || !this.config.applicationKey) {
            this.log.debug('safe-mode: apiKey/applicationKey not set; skipping fetch.');
            return;
        }
        const stations = await this.fetchRawStations();
        if (!stations || this.client.stopped) {
            return;
        }
        for (const s of stations) {
            const mac = s.macAddress.toUpperCase();
            const lastData = s.lastData;
            // Iterate BOUND sensor uniqueIds only, not every raw field.
            // For each bound (mac, dataPoint) sensor: push its value AND
            // (if the sensor's probe reports battery) push battery-low
            // from the corresponding batt* field on the same payload.
            for (const [uniqueId, binding] of this.safeModeBindings) {
                if (!uniqueId.startsWith(`${mac}-`)) {
                    continue;
                }
                const dp = uniqueId.slice(mac.length + 1);
                // Sensor value.
                const rawValue = lastData[dp];
                if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
                    try {
                        this.freshness.publish(uniqueId, observationTime(lastData), true, () => binding.setValue(rawValue));
                    }
                    catch (error) {
                        const message = error instanceof Error ? error.message : String(error);
                        this.log.debug(`safe-mode setValue failed for ${uniqueId}: ${message}`);
                    }
                }
                // Battery. Look up the AWN battery field for this sensor's
                // probe via v1.6.0's `batteryFieldForSensor` (safe because
                // it's a static lookup by sensorKey, not a config-driven
                // decision). Read that field off the same payload and push
                // AWN's `0 = low` convention through as a boolean.
                const batteryField = batteryFieldForSensor(dp);
                if (batteryField !== undefined) {
                    const battRaw = lastData[batteryField];
                    if (typeof battRaw === 'number') {
                        binding.setBatteryLow(battRaw === 0);
                    }
                }
            }
        }
    }
    /**
     * Start the platform-level poll timer. One timer covers every
     * accessory: on each tick we fetch the full devices payload from AWN
     * once and fan the values out to wrappers via setValue(). Previously
     * every wrapper owned its own setInterval, which meant N accessories
     * triggered N parallel fetches per cycle — racing AWN's 1 req/s
     * rate limit and getting "saved" only by the disk cache.
     */
    startPolling() {
        if (this.pollTimer) {
            return;
        }
        this.pollTimer = setInterval(() => {
            this.pollAndDistribute().catch((error) => {
                const message = error instanceof Error ? error.message : String(error);
                this.log.warn('Poll tick failed:', message);
            });
        }, POLL_INTERVAL_MS);
    }
    /**
     * Open a long-lived websocket subscription to AWN's realtime endpoint.
     * Sensor updates arrive as they happen (typically ~30s cadence
     * indoors), feed through the same `distribute` fanout the poll path
     * uses, and end up calling setValue() on the matching wrapper.
     */
    startRealtime() {
        if (this.realtimeSource) {
            return;
        }
        if (!this.config.apiKey || !this.config.applicationKey) {
            this.log.error('Realtime data source requested but apiKey/applicationKey is not configured; falling back to polling.');
            this.startPolling();
            return;
        }
        this.realtimeSource = new RealtimeSource({
            apiKey: this.config.apiKey,
            applicationKey: this.config.applicationKey,
            log: this.log,
            // Realtime forwards every PRESENT sensor field (not only numeric
            // ones) so the shared row-aware coercer/decoder handles state
            // faults and legacy drops uniformly (§19.1, PR #67 review R2-F1).
            onUpdates: (updates) => this.distribute(updates),
            // Shared battery-field reader (lazy: reads the member at each
            // resolution, so a reconcile that rebuilds the effective map is
            // picked up without reconstructing the socket). Flag off →
            // undefined map → the reader IS the legacy static lookup.
            resolveBatteryField: (mac, dp) => resolveBatteryField(this.v2EffectiveMap, mac, dp),
            catalogAdopted: this.decoderAdopted(),
        });
        this.realtimeSource.start();
    }
    /**
     * Fetch fresh values once and push each one into the matching wrapper.
     * Wrappers not present in the response are simply left untouched on
     * this tick — HomeKit will keep showing the last known value.
     */
    async pollAndDistribute() {
        // v2 path: fetch raw stations and route them straight through
        // distributeViaRouting (which needs the un-parsed lastData — including
        // the batt* fields parseDevices drops — for the battery reads).
        if (this.v2Routing) {
            const stations = await this.fetchRawStations();
            if (stations) {
                // Filter every tick, like v1's parseDevices does: announces
                // stations that appear mid-session and keeps a filtered-out
                // station's payload from ever reaching the router (its rows
                // aren't in the routing map anyway — defense in depth).
                const filtered = this.applyStationFilterV2(stations);
                // Keep the discovery registry accumulating (review P1-4): a
                // field AWN starts reporting mid-session lands in
                // discovery.json so the UI can surface it.
                this.observeV2Stations(filtered);
                this.distributeViaV2Routing(filtered.map(s => ({ macAddress: s.macAddress, lastData: s.lastData })));
            }
            return;
        }
    }
    distribute(updates) {
        // v2 path (realtime): reshape the pre-digested updates into raw
        // station payloads and route them through the SAME distributeViaRouting
        // boundary the poll path uses.
        if (this.v2Routing) {
            this.distributeViaV2Routing(this.updatesToStationPayloads(updates));
            return;
        }
    }
}
//# sourceMappingURL=platform.js.map