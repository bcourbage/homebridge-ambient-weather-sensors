/** One request budget per platform, including discovery and safe mode. */
export declare class StationClient {
    private readonly controller;
    private busy;
    private nextAllowed;
    get stopped(): boolean;
    stop(): void;
    sleep(ms: number): Promise<void>;
    read(url: string, warn: (message: string) => void): Promise<unknown>;
}
