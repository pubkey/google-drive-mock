import { Request } from 'express';
import { ApiVersion, fileNeverWritable, fileNotFound, invalidParameter } from '../errors';
import { appDataFolderNotAllowed, canUseSpace, checkReadable, checkWritable, spacesNotAllowed } from '../scopes';
import { APP_DATA_FOLDER_ALIAS, DriveFile, NO_PROPAGATION_DELAYS, PropagationDelays, SPACES, Space, driveStore } from '../store';
import { PROPAGATION_TIMES } from '../simulate-delay';
import { AppConfig } from '../types';

export function getFileOrThrow(req: Request, version: ApiVersion): DriveFile {
    const fileId = String(req.params.fileId);
    const file = fileId === APP_DATA_FOLDER_ALIAS ? driveStore.getAppDataFolder() : driveStore.getFile(fileId);
    if (!file) throw fileNotFound(version, fileId);
    if (driveStore.isAppDataFolder(file.id)) {
        if (req.method === 'PATCH' || req.method === 'PUT') throw fileNeverWritable(version);
        if (req.method === 'DELETE') {
            // Without the scope, the real API does not find the folder, but only when deleting it
            checkReadable(file, version);
            throw fileNeverWritable(version);
        }
        if (!canUseSpace('appDataFolder')) throw appDataFolderNotAllowed(version);
        return file;
    }
    if (req.method === 'PATCH' || req.method === 'PUT') {
        checkWritable(file, version);
    } else {
        checkReadable(file, version);
    }
    return file;
}

export const propagationDelays = (config: AppConfig): PropagationDelays =>
    config.simulateDelay ? PROPAGATION_TIMES : NO_PROPAGATION_DELAYS;

/**
 * Parses the spaces parameter of the list and changes endpoints.
 * Without spaces, v3 uses only the drive space and v2 uses all spaces.
 */
export function parseSpaces(req: Request, version: ApiVersion): Space[] {
    const value = String(req.query.spaces ?? '');
    const spaces = value.split(',').map(space => space.trim()).filter(Boolean);
    // v2 uses all spaces that the token can use
    if (spaces.length === 0 && version === 'v2') return SPACES.filter(canUseSpace);
    if (spaces.some(space => space !== 'photos' && !SPACES.includes(space as Space))) {
        throw invalidParameter('space');
    }
    const requested = spaces.length === 0 ? ['drive'] : spaces;
    // The mock knows no scope for photos
    if (requested.some(space => space === 'photos' || !canUseSpace(space as Space))) {
        throw spacesNotAllowed(version);
    }
    return requested as Space[];
}

/** generateIds knows only one space */
export function parseGeneratedIdsSpace(req: Request): Space {
    const space = String(req.query.space ?? 'drive');
    if (!SPACES.includes(space as Space)) throw invalidParameter('space');
    return space as Space;
}
