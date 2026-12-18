import { Request, Response } from 'express';
import { DriveFile } from './store';

/**
 * Response helpers that return the same headers and bodies as the real Google Drive API.
 */

const NO_STORE = 'no-cache, no-store, max-age=0, must-revalidate';
const REVALIDATE = 'private, max-age=0, must-revalidate';

/**
 * The real API only lists the ETag in Access-Control-Expose-Headers when the response has one.
 * Must run before the routes, the header is set when the response is sent.
 */
export function setCorsAndCacheHeaders(res: Response) {
    const originalWriteHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: unknown[]) {
        if (res.statusCode === 304) {
            // The real API never sends the ETag header on a 304
            res.removeHeader('ETag');
        }
        const exposed = ['Content-Length', 'Content-Encoding', 'Date', 'Server', 'Vary'];
        if (res.getHeader('ETag')) {
            exposed.push('ETag');
        }
        res.setHeader('Access-Control-Expose-Headers', exposed.join(', '));
        if (!res.getHeader('Cache-Control')) {
            res.setHeader('Cache-Control', res.statusCode >= 400 ? 'private, max-age=0' : NO_STORE);
        }
        return (originalWriteHead as (...a: unknown[]) => Response).apply(res, args);
    } as typeof res.writeHead;
}

/**
 * Answers with a 304 if the If-None-Match header contains the given etag.
 * Returns true if the response was sent.
 */
export function sendNotModifiedIfMatches(req: Request, res: Response, etag: string): boolean {
    const ifNoneMatch = req.headers['if-none-match'];
    if (!ifNoneMatch) {
        return false;
    }
    const matches = ifNoneMatch.split(',').map(e => e.trim()).some(e => e === '*' || e === etag);
    if (matches) {
        res.status(304).end();
        return true;
    }
    // Express would also compare the header, but it accepts weak etags, which the real API does not.
    delete req.headers['if-none-match'];
    return false;
}

/**
 * Sends the content of a file for alt=media.
 * Only v2 has an ETag here. It identifies the content and is a different
 * value than the etag of the file, so it cannot be used for If-Match.
 */
export function sendMedia(req: Request, res: Response, file: DriveFile, withEtag: boolean) {
    res.setHeader('Cache-Control', REVALIDATE);
    if (withEtag) {
        if (sendNotModifiedIfMatches(req, res, file.mediaEtag)) {
            return;
        }
        res.setHeader('ETag', file.mediaEtag);
    }
    let content: Buffer;
    if (file.content === undefined || file.content === null) {
        content = Buffer.from('');
    } else if (Buffer.isBuffer(file.content)) {
        content = file.content;
    } else if (typeof file.content === 'object') {
        content = Buffer.from(JSON.stringify(file.content));
    } else {
        content = Buffer.from(String(file.content));
    }
    if (file.mimeType) {
        res.setHeader('Content-Type', file.mimeType);
    }
    // Send a buffer so that express does not add a charset to the content type
    res.send(content);
}

type ErrorLocation = { location: string; locationType: string };

function errorBody(code: number, message: string, reason: string, location: ErrorLocation) {
    return {
        error: {
            code,
            message,
            errors: [{ message, domain: 'global', reason, ...location }]
        }
    };
}

export function fileNotFoundV3Body(fileId: string) {
    return errorBody(404, `File not found: ${fileId}.`, 'notFound', { location: 'fileId', locationType: 'parameter' });
}

export function sendFileNotFoundV3(res: Response, fileId: string) {
    res.status(404).json(fileNotFoundV3Body(fileId));
}

// v2 has no dot at the end of the message and a different location
export function sendFileNotFoundV2(res: Response, fileId: string) {
    res.status(404).json(errorBody(404, `File not found: ${fileId}`, 'notFound', { location: 'file', locationType: 'other' }));
}

export function sendPreconditionFailed(res: Response, header: 'If-Match' | 'If-None-Match' = 'If-Match') {
    res.status(412).json(errorBody(412, 'Precondition Failed', 'conditionNotMet', { location: header, locationType: 'header' }));
}

export function sendInvalidCredentials(res: Response) {
    res.status(401).json({
        error: {
            code: 401,
            message: 'Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential. See https://developers.google.com/identity/sign-in/web/devconsole-project.',
            errors: [{
                message: 'Invalid Credentials',
                domain: 'global',
                reason: 'authError',
                location: 'Authorization',
                locationType: 'header'
            }],
            status: 'UNAUTHENTICATED'
        }
    });
}

export function sendMissingCredentials(res: Response) {
    const message = 'Permission denied on the service.';
    res.status(403).json({
        error: {
            code: 403,
            message,
            errors: [{ message, domain: 'global', reason: 'forbidden' }],
            status: 'PERMISSION_DENIED'
        }
    });
}
