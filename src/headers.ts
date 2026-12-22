import { NextFunction, Request, Response } from 'express';

const NO_STORE = 'no-cache, no-store, max-age=0, must-revalidate';

/**
 * Browsers can only read the headers that are listed in Access-Control-Expose-Headers.
 * The real API has different lists for metadata, uploads, downloads and batches.
 */
function getExposedHeaders(req: Request, res: Response): string {
    const hasEtag = !!res.getHeader('ETag');
    if (res.statusCode === 304 && req.query.alt !== 'media') {
        return 'vary,date,server';
    }
    if (res.statusCode === 401) {
        return 'www-authenticate,content-encoding,date,server,content-length,vary';
    }
    if (res.statusCode === 416) {
        return 'Cache-Control, Content-Length, Content-Range, Date, Expires, Server, Transfer-Encoding, X-GUploader-UploadID, X-Google-Trace, server, vary';
    }
    if (res.statusCode === 308) {
        const range = res.getHeader('Range') ? ' Range,' : '';
        return `Content-Length, Content-Type, Date,${range} Server, Transfer-Encoding, X-GUploader-UploadID, X-Google-Trace`;
    }
    const isDownload = req.query.alt === 'media';
    if (isDownload || req.path.startsWith('/upload/')) {
        return [
            ...(res.getHeader('Content-Disposition') ? ['Content-Disposition'] : []),
            'Content-Length',
            ...(res.getHeader('Location') ? ['Content-Type', 'Location'] : []),
            'Date', 'Server', 'Transfer-Encoding', 'X-GUploader-UploadID', 'X-Google-Trace',
            ...(hasEtag ? ['etag'] : []),
            'vary'
        ].join(', ');
    }
    if (req.path.startsWith('/batch/') && res.statusCode === 200) {
        return 'vary,date,content-encoding,transfer-encoding,server';
    }
    return `${hasEtag ? 'etag,' : ''}vary,date,content-encoding,server,content-length`;
}

/**
 * Must run before the routes, the headers are set when the response is sent.
 */
export function setCorsAndCacheHeaders(req: Request, res: Response, next: NextFunction) {
    const originalWriteHead = res.writeHead;
    res.writeHead = function (this: Response, ...args: unknown[]) {
        // Some errors of the real API have no CORS headers at all
        if (res.getHeader('Access-Control-Allow-Origin')) {
            res.setHeader('Access-Control-Expose-Headers', getExposedHeaders(req, res));
        }
        if (!res.getHeader('Cache-Control')) {
            res.setHeader('Cache-Control', res.statusCode >= 400 ? 'private, max-age=0' : NO_STORE);
        }
        return (originalWriteHead as (...a: unknown[]) => Response).apply(res, args);
    } as typeof res.writeHead;
    next();
}
