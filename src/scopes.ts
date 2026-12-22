import { AsyncLocalStorage } from 'async_hooks';
import { ApiError, ApiVersion, fileNotFound } from './errors';
import { DriveFile, Space } from './store';

/**
 * The OAuth scopes of a token. The mock has only one app, so all files of the drive space
 * were created by it and drive.file gives access to all of them.
 */
export type Scope = 'drive.file' | 'drive.appdata';
export const SCOPES: Scope[] = ['drive.file', 'drive.appdata'];

/** The tokens that the mock accepts by default, they can be replaced with the config option tokens */
export const DEFAULT_TOKENS: Record<string, Scope[]> = {
    'valid-token': SCOPES,
    'another-valid-token': SCOPES,
    'drive-file-token': ['drive.file'],
    'app-data-token': ['drive.appdata']
};

/** Accepts the full scope URLs and the short names */
export function parseScopes(scopes: string[]): Scope[] {
    return scopes.map(scope => scope.replace(/^https:\/\/www\.googleapis\.com\/auth\//, '')).map(scope => {
        if (!SCOPES.includes(scope as Scope)) throw new Error(`google-drive-mock: unknown scope ${scope}, known are ${SCOPES.join(', ')}`);
        return scope as Scope;
    });
}

const storage = new AsyncLocalStorage<Scope[]>();

export const runWithScopes = <T>(scopes: Scope[], run: () => T): T => storage.run(scopes, run);

/** The scopes of the current request */
export const getScopes = (): Scope[] => storage.getStore() ?? SCOPES;

const SCOPE_OF_SPACE: Record<Space, Scope> = { drive: 'drive.file', appDataFolder: 'drive.appdata' };

export const canUseSpace = (space: Space) => getScopes().includes(SCOPE_OF_SPACE[space]);

/** The ID of the app in the messages of the real API */
const APP_ID = '000000000000';

/** Without drive.appdata, the appDataFolder can not be used */
export const appDataFolderNotAllowed = (version: ApiVersion) => version === 'v2'
    ? new ApiError(403, 'The current scope does not allow use of the appdata folder', 'forbidden', { location: 'scopes.appfolder', locationType: 'other' })
    : new ApiError(403, 'The granted scopes do not allow use of the Application Data folder.', 'insufficientScopes');

/** Files can not be created in a space without its scope */
export function checkCreateInSpace(space: Space, version: ApiVersion) {
    if (canUseSpace(space)) return;
    if (space === 'appDataFolder') throw appDataFolderNotAllowed(version);
    throw version === 'v2'
        ? new ApiError(403, 'Insufficient permissions for this file', 'forbidden', { location: 'file.permissions', locationType: 'other' })
        : new ApiError(403, 'The user does not have sufficient permissions for this file.', 'insufficientFilePermissions');
}

/** The files of a space without its scope are not found */
export function checkReadable(file: DriveFile, version: ApiVersion) {
    if (!canUseSpace(file.space)) throw fileNotFound(version, file.id);
}

/** Changing the metadata of a file of a space without its scope */
export function checkWritable(file: DriveFile, version: ApiVersion) {
    if (canUseSpace(file.space)) return;
    throw version === 'v2'
        ? new ApiError(403, `The authenticated user has not granted the app ${APP_ID} write access to the file ${file.id}`, 'fileAccess', {
            location: 'Authorization', locationType: 'header'
        })
        : new ApiError(403, `The user has not granted the app ${APP_ID} write access to the file ${file.id}.`, 'appNotAuthorizedToFile', {
            location: 'Authorization', locationType: 'header'
        });
}

export const spacesNotAllowed = (version: ApiVersion) =>
    new ApiError(403, 'The granted scopes do not give access to all of the requested spaces.', version === 'v2' ? 'forbidden' : 'insufficientScopes', {
        location: 'spaces', locationType: 'parameter'
    });
