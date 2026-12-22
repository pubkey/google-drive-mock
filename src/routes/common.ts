import { Request } from 'express';
import { ApiError, ApiVersion, fileNotFound, invalidParameter } from '../errors';
import { APP_DATA_FOLDER_ALIAS, DriveFile, NO_PROPAGATION_DELAYS, PropagationDelays, SPACES, Space, driveStore } from '../store';
import { PROPAGATION_TIMES } from '../simulate-delay';
import { AppConfig } from '../types';

export function getFileOrThrow(req: Request, version: ApiVersion): DriveFile {
    const fileId = String(req.params.fileId);
    const file = fileId === APP_DATA_FOLDER_ALIAS ? driveStore.getAppDataFolder() : driveStore.getFile(fileId);
    if (!file) throw fileNotFound(version, fileId);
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
    if (spaces.length === 0) return version === 'v2' ? SPACES : ['drive'];
    if (spaces.some(space => space !== 'photos' && !SPACES.includes(space as Space))) {
        throw invalidParameter('space');
    }
    if (spaces.includes('photos')) {
        throw new ApiError(403, 'The granted scopes do not give access to all of the requested spaces.', version === 'v2' ? 'forbidden' : 'insufficientScopes', {
            location: 'spaces', locationType: 'parameter'
        });
    }
    return spaces as Space[];
}

/** generateIds knows only one space */
export function parseGeneratedIdsSpace(req: Request): Space {
    const space = String(req.query.space ?? 'drive');
    if (!SPACES.includes(space as Space)) throw invalidParameter('space');
    return space as Space;
}
