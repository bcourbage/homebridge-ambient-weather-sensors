import type { Characteristic, PlatformAccessory } from 'homebridge';
export declare function observationTime(data: Record<string, unknown>): number | undefined | null;
/** A cached value is not evidence of a new observation. */
export declare class Freshness {
    private readonly types;
    private readonly warn;
    private readonly readings;
    private stopped;
    private readonly measurements;
    constructor(types: typeof Characteristic, warn: (message: string) => void);
    watch(id: string, accessory: PlatformAccessory): void;
    private schedule;
    private expire;
    publish(id: string, at: number | undefined | null, valid: boolean, update: () => void): void;
    acceptBattery(id: string, at: number | undefined | null): boolean;
    remove(id: string): void;
    stop(): void;
}
