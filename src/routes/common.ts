import { Request } from 'express';
import { ApiVersion, fileNotFound } from '../errors';
import { DriveFile, NO_PROPAGATION_DELAYS, PropagationDelays, driveStore } from '../store';
import { PROPAGATION_TIMES } from '../simulate-delay';
import { AppConfig } from '../types';

export function getFileOrThrow(req: Request, version: ApiVersion): DriveFile {
    const fileId = String(req.params.fileId);
    const file = driveStore.getFile(fileId);
    if (!file) throw fileNotFound(version, fileId);
    return file;
}

export const propagationDelays = (config: AppConfig): PropagationDelays =>
    config.simulateDelay ? PROPAGATION_TIMES : NO_PROPAGATION_DELAYS;
