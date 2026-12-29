import type { Characteristic, PlatformAccessory } from 'homebridge';
export declare const MAX_AGE: number;
export declare function observationTime(data: Record<string, unknown>): number | undefined;
/** A cached value is not evidence of a new observation. */
export declare class Freshness {
    private readonly types;
    private readonly warn;
    private readonly readings;
    private stopped;
    private readonly measurements;
    constructor(types: typeof Characteristic, warn: (message: string) => void);
    watch(id: string, accessory: PlatformAccessory): void;
    rejectExpired(id: string, at: number | undefined): boolean;
    private schedule;
    private expire;
    publish(id: string, at: number | undefined, valid: boolean, update: () => void): void;
    remove(id: string): void;
    stop(): void;
}
