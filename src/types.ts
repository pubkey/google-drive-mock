export interface AppConfig {
    serverLagBefore?: number;
    apiEndpoint?: string;
    serverLagAfter?: number;
    /**
     * If true, each response takes about as long as the same operation
     * takes on the real Google Drive API.
     * @default false
     */
    simulateDelay?: boolean;
    /**
     * The accepted tokens and their OAuth scopes, like
     * { 'my-token': ['https://www.googleapis.com/auth/drive.file'] }.
     * Known scopes are drive.file and drive.appdata.
     * @default the tokens of DEFAULT_TOKENS in scopes.ts
     */
    tokens?: Record<string, string[]>;
}

declare global {
    // eslint-disable-next-line @typescript-eslint/no-namespace
    namespace Express {
        interface Request {
            rawBody?: Buffer;
            /** The If-None-Match header, which is hidden from express because it would also accept weak etags */
            ifNoneMatch?: string;
        }
    }
}
