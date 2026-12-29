import type { Characteristic, PlatformAccessory } from 'homebridge';
import { VALUE_CHARACTERISTIC_UUID, INTENSITY_CHARACTERISTIC_UUID } from './extendedSensors/customCharacteristics.js';

export const MAX_AGE = 10 * 60_000;

export function observationTime(data: Record<string, unknown>): number | undefined {
  const raw = data.dateutc ?? data.date;
  if (raw === undefined) {
    return undefined;
  }
  const ms = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw))
    ? Number(raw) : typeof raw === 'string' ? Date.parse(raw) : NaN;
  // Do not allow clock skew to extend the deadline beyond ten minutes.
  return Number.isFinite(ms) && ms <= Date.now() + 60_000 ? ms : 0;
}

interface Reading {
  accessory: PlatformAccessory;
  observed?: number;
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
    this.schedule(reading, MAX_AGE);
  }

  rejectExpired(id: string, at: number | undefined): boolean {
    if (at === undefined || at + MAX_AGE > Date.now()) {
      return false;
    }
    const reading = this.readings.get(id);
    if (reading && reading.observed === undefined) {
      this.expire(reading);
    }
    return true;
  }

  private schedule(reading: Reading, delay: number): void {
    clearTimeout(reading.timer);
    reading.timer = setTimeout(() => this.expire(reading), delay);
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

  publish(id: string, at: number | undefined, valid: boolean, update: () => void): void {
    const reading = this.readings.get(id);
    if (!reading || this.stopped) {
      return;
    }
    if (at !== undefined && reading.observed !== undefined && at <= reading.observed) {
      return;
    }
    if (this.rejectExpired(id, at) || (!valid && reading.stale)) {
      return;
    }
    const now = Date.now();
    at ??= now;
    const remaining = MAX_AGE - Math.max(0, now - at);
    update();
    if (valid) {
      reading.observed = at;
      reading.stale = false;
      this.schedule(reading, remaining);
    }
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
