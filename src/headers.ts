import { NextFunction, Request, Response } from 'express';
import { CacheKind } from './errors';

const NO_STORE = 'no-cache, no-store, max-age=0, must-revalidate';
const PRIVATE = 'private, max-age=0';
const UPLOAD_HEADERS = ['Content-Length', 'Date', 'Server', 'Transfer-Encoding', 'X-GUploader-UploadID', 'X-Google-Trace'];

/**
 * Browsers can only read the headers that are listed in Access-Control-Expose-Headers.
 * The real API has different lists for metadata, uploads, downloads and batches.
 */
function getExposedHeaders(req: Request, res: Response): string {
    const hasEtag = !!res.getHeader('ETag');
    if (res.statusCode === 304 && req.query.alt !== 'media') {
        return 'vary,date,server';
    }
    const isDownload = req.query.alt === 'media';
    const isUpload = req.path.startsWith('/upload/');
    if (res.locals.isUploadServer) {
        // The resumable sessions and the plain text errors of the upload server
        const hasRange = !!res.getHeader('Range');
        return [
            'Access-Control-Allow-Credentials', 'Access-Control-Allow-Origin', 'Access-Control-Expose-Headers',
            'Content-Length', 'Content-Type', 'Date', ...(hasRange ? ['Range'] : []), 'Server', 'Transfer-Encoding',
            'X-GUploader-UploadID', ...(hasRange ? ['X-Goog-Running-Hash'] : []), 'X-Google-Trace', ...(hasRange ? ['X-Range-MD5'] : [])
        ].join(', ');
    }
    if (res.statusCode === 401) {
        return isUpload
            ? [...UPLOAD_HEADERS, 'date', 'server', 'vary', 'www-authenticate'].join(', ')
            : 'www-authenticate,content-encoding,date,server,content-length,vary';
    }
    if (res.statusCode === 416) {
        return 'Cache-Control, Content-Length, Content-Range, Date, Expires, Server, Transfer-Encoding, X-GUploader-UploadID, X-Google-Trace, server, vary';
    }
    if (isDownload || isUpload) {
        const hasLocation = !!res.getHeader('Location');
        return [
            ...(res.getHeader('Content-Disposition') ? ['Content-Disposition'] : []),
            'Content-Length',
            ...(hasLocation ? ['Content-Type'] : []),
            'Date',
            ...(hasLocation ? ['Location'] : []),
            'Server', 'Transfer-Encoding', 'X-GUploader-UploadID', 'X-Google-Trace',
            'date', ...(hasEtag ? ['etag'] : []), 'server', 'vary'
        ].join(', ');
    }
    if (req.path.startsWith('/batch/') && res.statusCode === 200) {
        return 'vary,date,content-encoding,transfer-encoding,server';
    }
    if (res.statusCode === 204) {
        return `${hasEtag ? 'etag,' : ''}vary,date,server,content-length`;
    }
    return `${hasEtag ? 'etag,' : ''}vary,date,content-encoding,server,content-length`;
}

/**
 * Cache-Control, Expires and Pragma, see CacheKind
 */
function setCacheHeaders(res: Response) {
    let cacheControl = res.getHeader('Cache-Control');
    if (!cacheControl) {
        const kind: CacheKind = res.locals.cache || (res.statusCode >= 400 ? 'private' : 'noStore');
        if (kind === 'none') return;
        if (kind === 'noCache') {
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Pragma', 'no-cache');
            return;
        }
        cacheControl = kind === 'noStore' ? NO_STORE : PRIVATE;
        res.setHeader('Cache-Control', cacheControl);
    }
    if (cacheControl === NO_STORE) {
        res.setHeader('Expires', 'Mon, 01 Jan 1990 00:00:00 GMT');
        res.setHeader('Pragma', 'no-cache');
    } else if (!res.getHeader('Expires')) {
        res.setHeader('Expires', new Date().toUTCString());
    }
}

/**
 * The upload server allows credentials when content is transferred.
 * Not for errors of the frontend or the metadata backend, and not for requests without content.
 */
function sendsCredentials(req: Request, res: Response): boolean {
    if (res.locals.isUploadServer) return true;
    if (res.locals.cache === 'none' || res.statusCode === 304 || res.locals.isWithoutMedia) return false;
    if (req.query.alt === 'media') return res.statusCode < 400 || res.statusCode === 416;
    const isResumableStart = req.query.uploadType === 'resumable' && req.query.upload_id === undefined;
    return req.path.startsWith('/upload/') && !isResumableStart && (res.statusCode < 400 || res.statusCode === 412);
}

/**
 * Must run before the routes, the headers are set when the response is sent.
 */
export function setCorsAndCacheHeaders(req: Request, res: Response, next: NextFunction) {
    const originalWriteHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: unknown[]) {
        // Some errors of the real API have no CORS headers at all
        if (res.getHeader('Access-Control-Allow-Origin')) {
            if (sendsCredentials(req, res)) res.setHeader('Access-Control-Allow-Credentials', 'true');
            res.setHeader('Access-Control-Expose-Headers', getExposedHeaders(req, res));
        }
        setCacheHeaders(res);
        return (originalWriteHead as (...a: unknown[]) => Response).apply(res, args);
    } as typeof res.writeHead;
    next();
}
