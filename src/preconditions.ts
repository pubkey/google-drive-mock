import { Request } from 'express';
import { ApiVersion, preconditionFailed } from './errors';
import { DriveFile, getEtag } from './store';

/**
 * Etags must be equal including the quotes, weak etags never match.
 */
export function matchesEtag(header: string | undefined, etag: string): boolean {
    return !!header && header.split(',').map(part => part.trim()).some(part => part === '*' || part === etag);
}

/**
 * Only v2 knows the If-Match and If-None-Match headers, v3 ignores them.
 */
export function checkPreconditions(req: Request, version: ApiVersion, file: DriveFile | undefined) {
    if (version === 'v3') return;
    const ifMatch = req.get('if-match');
    if (file && ifMatch !== undefined && !matchesEtag(ifMatch, getEtag(file))) {
        throw preconditionFailed();
    }
    if (req.method !== 'GET' && matchesEtag(req.ifNoneMatch, file ? getEtag(file) : '')) {
        throw preconditionFailed();
    }
}
