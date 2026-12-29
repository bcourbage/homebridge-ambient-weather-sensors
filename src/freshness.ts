import type { Characteristic, PlatformAccessory } from 'homebridge';
import { VALUE_CHARACTERISTIC_UUID, INTENSITY_CHARACTERISTIC_UUID } from './extendedSensors/customCharacteristics.js';

const MAX_AGE = 10 * 60_000;

// Missing timestamps use arrival order. Malformed timestamps must not renew a deadline.
export function observationTime(data: Record<string, unknown>): number | undefined | null {
  const raw = data.dateutc ?? data.date;
  if (raw === undefined) {
    return undefined;
  }
  const ms = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))
    ? Number(raw) : typeof raw === 'string' ? Date.parse(raw) : NaN;
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 8640000000000000 ? ms : null;
}

interface Reading {
  accessory: PlatformAccessory;
  observed?: number;
  correctionCandidate?: number;
  batteryObserved?: number;
  timer?: ReturnType<typeof setTimeout>;
  stale: boolean;
}

/** A cached value is not evidence of a new observation. */
export class Freshness {
  private readonly readings = new Map<string, Reading>();
  private stopped = false;

  private readonly measurements = new Set([VALUE_CHARACTERISTIC_UUID, INTENSITY_CHARACTERISTIC_UUID]);

  constructor(private readonly types: typeof Characteristic, private readonly warn: (message: string) => void) {
    const C = types;
    for (const type of [C.CurrentTemperature, C.CurrentRelativeHumidity, C.CurrentAmbientLightLevel,
      C.AirQuality, C.PM10Density, C.PM2_5Density, C.CarbonDioxideLevel, C.CarbonDioxideDetected,
      C.LeakDetected, C.ContactSensorState, C.OccupancyDetected, C.SmokeDetected, C.MotionDetected]) {
      if (type?.UUID) {
        this.measurements.add(type.UUID);
      }
    }
  }

  watch(id: string, accessory: PlatformAccessory): void {
    if (this.stopped) {
      return;
    }
    const existing = this.readings.get(id);
    if (existing?.accessory === accessory) {
      return;
    }
    this.remove(id);
    const reading = { accessory, stale: false };
    this.readings.set(id, reading);
    this.schedule(reading);
  }

  private schedule(reading: Reading): void {
    clearTimeout(reading.timer);
    reading.timer = setTimeout(() => this.expire(reading), MAX_AGE);
    reading.timer?.unref?.();
  }

  private expire(reading: Reading): void {
    clearTimeout(reading.timer);
    if (reading.stale) {
      return;
    }
    reading.stale = true;
    this.warn(`No fresh reading for ${reading.accessory.displayName} in 10 minutes.`);
    // Only touch existing readings. Never add services, change names,
    // synthesize motion or alter battery and last-update metadata.
    for (const service of reading.accessory.services) {
      if (!service.characteristics.some(c => this.measurements.has(c.UUID))) {
        continue;
      }
      // State sensors already expose StatusFault. Notify subscribers too,
      // leaving the original alarm value untouched until a valid update.
      const fault = this.types.StatusFault;
      service.characteristics.find(c => c.UUID === fault.UUID)?.updateValue(fault.GENERAL_FAULT);
      for (const characteristic of service.characteristics) {
        if (this.measurements.has(characteristic.UUID)) {
          characteristic.updateValue(new Error('Stale Ambient Weather reading'));
        }
      }
    }
  }

  publish(id: string, at: number | undefined | null, valid: boolean, update: () => void): void {
    const reading = this.readings.get(id);
    if (!reading || this.stopped || at === null) {
      return;
    }
    if (at !== undefined && reading.observed !== undefined && at <= reading.observed) {
      // Track a possible clock correction without refreshing a live sensor.
      // A repeated high point or an offline report breaks the sequence.
      if (at === reading.observed || !valid) {
        reading.correctionCandidate = undefined;
        return;
      }
      const previous = reading.correctionCandidate;
      reading.correctionCandidate = at;
      if (!reading.stale || previous === undefined || at <= previous) {
        return;
      }
      // Sensor routing precedes battery routing. Allow this same sample's
      // battery field, but reject older packets even if it has no battery.
      reading.batteryObserved = at - 1;
    }
    reading.correctionCandidate = undefined;
    // An offline state is newer evidence too. An older healthy sample
    // must not undo it, but only valid readings renew the local timer.
    if (at !== undefined) {
      reading.observed = at;
    }
    if (!valid && reading.stale) {
      return;
    }
    update();
    if (valid) {
      reading.stale = false;
      this.schedule(reading);
    }
  }

  // Battery fields arrive independently and never extend a sensor deadline.
  acceptBattery(id: string, at: number | undefined | null): boolean {
    const reading = this.readings.get(id);
    if (!reading || this.stopped || at === null) {
      return false;
    }
    if (at !== undefined) {
      if (reading.batteryObserved !== undefined && at <= reading.batteryObserved) {
        return false;
      }
      reading.batteryObserved = at;
    }
    return true;
  }

  remove(id: string): void {
    clearTimeout(this.readings.get(id)?.timer);
    this.readings.delete(id);
  }

  stop(): void {
    this.stopped = true;
    for (const id of this.readings.keys()) {
      this.remove(id);
    }
  }
}
