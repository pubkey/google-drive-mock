import * as crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { ApiError, ApiVersion, PlainTextError, fileNeverWritable, fileNotFound } from './errors';
import { Scope, checkReadable, getScopes, runWithScopes } from './scopes';
import { sendResource } from './fields';
import { getMimeTypeByName, parseCreateMetadata, parseJsonBody, parseUpdateMetadata } from './metadata';
import { checkPreconditions, matchesEtag } from './preconditions';
import { toV2File, toV3File } from './resources';
import { APP_DATA_FOLDER_ALIAS, DriveFile, FOLDER_MIME_TYPE, driveStore } from './store';

/**
 * Handles the /upload/ endpoints for v2 and v3.
 */

const CHUNK_SIZE = 256 * 1024;

export const getBaseUrl = (req: Request, apiEndpoint: string | undefined) => apiEndpoint || `${req.protocol}://${req.get('host')}`;

export function sendFile(req: Request, res: Response, version: ApiVersion, file: DriveFile, apiEndpoint?: string) {
    sendResource(req, res, version, 'file', version === 'v2' ? toV2File(file, getBaseUrl(req, apiEndpoint)) : toV3File(file));
}

/**
 * Splits a multipart body without changing the bytes of the content
 */
function parseMultipart(body: Buffer, boundary: string): { contentType?: string, body: Buffer }[] {
    // latin1 has exactly one char for each byte
    return `\r\n${body.toString('latin1')}`
        .split(new RegExp(`\\r?\\n--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
        .slice(1)
        .filter(part => !part.startsWith('--'))
        .map(part => {
            const separator = /\r?\n\r?\n/.exec(part);
            if (!separator) return { body: Buffer.alloc(0) };
            return {
                contentType: /^content-type:\s*(.+?)\s*$/im.exec(part.slice(0, separator.index))?.[1],
                body: Buffer.from(part.slice(separator.index + separator[0].length), 'latin1')
            };
        });
}

function parseMediaType(contentType: string | undefined): string | undefined {
    if (!contentType) return undefined;
    const mimeType = contentType.split(';')[0].trim();
    if (!mimeType.includes('/')) {
        throw new ApiError(400, `Media type '${mimeType}' is not supported. Valid media types: [*/*]`, 'badContent');
    }
    return mimeType;
}

interface Upload {
    version: ApiVersion;
    /** Not set when a new file is created */
    fileId?: string;
    metadata: Record<string, unknown>;
    contentType?: string;
}

function getExistingFile(version: ApiVersion, fileId: string | undefined): DriveFile | undefined {
    if (fileId === undefined) return undefined;
    const file = fileId === APP_DATA_FOLDER_ALIAS ? driveStore.getAppDataFolder() : driveStore.getFile(fileId);
    if (!file) throw fileNotFound(version, fileId);
    if (driveStore.isAppDataFolder(file.id)) throw fileNeverWritable(version);
    checkReadable(file, version);
    return file;
}

function writeFile(req: Request, { version, fileId, metadata, contentType }: Upload, content: Buffer): DriveFile {
    const mimeType = parseMediaType(contentType);
    const file = getExistingFile(version, fileId);
    if (file) {
        const updates = parseUpdateMetadata(req, metadata, file, version, true);
        // Uploading content to a folder succeeds, but it stays a folder
        const isFolder = file.mimeType === FOLDER_MIME_TYPE;
        return driveStore.updateFile(file, { ...updates, mimeType: isFolder ? FOLDER_MIME_TYPE : updates.mimeType || mimeType }, { content });
    }
    const created = parseCreateMetadata(metadata, version);
    created.mimeType ||= mimeType || getMimeTypeByName(created.name);
    return driveStore.createFile(created, content);
}

export function handleUpload(req: Request, res: Response, version: ApiVersion, apiEndpoint?: string) {
    const fileId = req.params.fileId as string | undefined;
    const file = getExistingFile(version, fileId);
    checkPreconditions(req, version, file);

    const uploadType = req.query.uploadType === undefined ? 'media' : String(req.query.uploadType);
    const contentType = req.get('content-type');
    const body = req.rawBody || Buffer.alloc(0);

    if (uploadType === 'resumable') {
        const metadata = parseJsonBody(body);
        startResumableUpload(req, res, { version, fileId, metadata, contentType: req.get('x-upload-content-type') }, apiEndpoint);
        return;
    }
    if (uploadType !== 'media' && uploadType !== 'multipart') {
        throw new PlainTextError(400, 'Bad Request');
    }
    if (uploadType === 'multipart' && contentType?.startsWith('multipart/')) {
        const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
        if (!boundary) {
            throw new PlainTextError(400, 'Bad content type.  Please use multipart.', false);
        }
        const [metadata, content] = parseMultipart(body, boundary[1] || boundary[2]);
        res.locals.isWithoutMedia = !content;
        sendFile(req, res, version, writeFile(
            req,
            { version, fileId, metadata: parseJsonBody(metadata?.body), contentType: content?.contentType },
            content?.body || Buffer.alloc(0)
        ), apiEndpoint);
        return;
    }
    sendFile(req, res, version, writeFile(req, { version, fileId, metadata: {}, contentType }, body), apiEndpoint);
}

interface Session extends Upload {
    /** The query params of the first request, they are not part of the location */
    query: Request['query'];
    received: Buffer;
    /** The scopes of the token that started the upload */
    scopes: Scope[];
    state: 'open' | 'broken' | 'cancelled' | 'done';
    resultId?: string;
}

const sessions = new Map<string, Session>();

function startResumableUpload(req: Request, res: Response, upload: Upload, apiEndpoint: string | undefined) {
    // Wrong metadata is reported here and not after the upload
    if (!upload.fileId) parseCreateMetadata(upload.metadata, upload.version, false);

    const uploadId = crypto.randomBytes(40).toString('base64url');
    sessions.set(uploadId, { ...upload, query: req.query, received: Buffer.alloc(0), state: 'open', scopes: getScopes() });
    res.setHeader('Location', `${getBaseUrl(req, apiEndpoint)}${req.path}?uploadType=resumable&upload_id=${uploadId}`);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (upload.version === 'v2') {
        res.setHeader('ETag', `"${crypto.randomBytes(20).toString('base64url')}"`);
    }
    res.status(200).end();
}

export const isResumableSession = (req: Request) => req.query.upload_id !== undefined;

const clientClosedRequest = () => new ApiError(499, 'clientClosedRequest', 'clientClosedRequest', { cache: 'none' });

/**
 * Preflights of uploads are answered by the upload server. For an unknown session or upload type
 * the preflight fails with the same plain text error as the request, so browsers can not send it.
 */
export function handleUploadPreflight(req: Request, res: Response, next: NextFunction) {
    if (isResumableSession(req)) {
        if (!sessions.has(String(req.query.upload_id))) {
            res.status(404).type('text/plain').send('Not Found');
            return;
        }
        // Only the requested method and headers are allowed, there is no Max-Age
        const origin = req.get('origin');
        const method = req.get('access-control-request-method');
        const headers = req.get('access-control-request-headers');
        res.set({
            ...(origin && { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' }),
            ...(method && { 'Access-Control-Allow-Methods': method }),
            ...(headers && { 'Access-Control-Allow-Headers': headers })
        });
        res.status(200).type('text/plain').end();
        return;
    }
    const uploadType = req.query.uploadType;
    if (uploadType !== undefined && !['media', 'multipart', 'resumable'].includes(String(uploadType))) {
        res.status(400).type('text/plain').send('Bad Request');
        return;
    }
    res.setHeader('Cache-Control', 'private, max-age=0');
    res.setHeader('Expires', new Date().toUTCString());
    next();
}

/**
 * Handles the requests to the location of a resumable upload. They need no token.
 */
export function handleResumableSession(req: Request, res: Response, apiEndpoint?: string) {
    const session = sessions.get(String(req.query.upload_id));
    if (!session) throw new PlainTextError(404, 'Not Found');

    if (req.method === 'DELETE') {
        if (session.state === 'open') session.state = 'cancelled';
        res.removeHeader('Access-Control-Allow-Origin');
        throw clientClosedRequest();
    }
    if (session.state === 'cancelled') {
        res.removeHeader('Access-Control-Allow-Origin');
        throw clientClosedRequest();
    }

    const sendResult = (file: DriveFile) => {
        const { fields } = session.query;
        Object.defineProperty(req, 'query', { value: { ...(fields !== undefined && { fields }) }, configurable: true });
        sendFile(req, res, session.version, file, apiEndpoint);
    };
    if (session.state === 'done') {
        sendResult(getExistingFile(session.version, session.resultId)!);
        return;
    }

    const body = req.rawBody || Buffer.alloc(0);
    const range = /^bytes (?:(\d+)-(\d+)|\*)\/(\d+|\*)$/.exec(req.get('content-range') || '');
    if (range && range[1] === undefined) {
        sendProgress(res, session);
        return;
    }
    const isLast = !range || (range[3] !== '*' && Number(range[2]) + 1 === Number(range[3]));
    if (session.state === 'broken' || (!isLast && body.length < CHUNK_SIZE)) {
        // After a wrong chunk, the session can not be used anymore
        session.state = 'broken';
        throw new PlainTextError(400, `Invalid request.  The number of bytes uploaded is required to be equal or greater than ${CHUNK_SIZE}, ` +
            `except for the final request (it's recommended to be the exact multiple of ${CHUNK_SIZE}).  ` +
            `The received request contained ${body.length} bytes, which does not meet this requirement.`, false);
    }
    session.received = Buffer.concat([session.received.subarray(0, range ? Number(range[1]) : 0), body]);
    if (!isLast) {
        sendProgress(res, session);
        return;
    }

    Object.defineProperty(req, 'query', { value: session.query, configurable: true });
    const file = runWithScopes(session.scopes, () => writeFile(req, session, session.received));
    session.state = 'done';
    session.resultId = file.id;
    session.received = Buffer.alloc(0);
    sendResult(file);
}

function sendProgress(res: Response, session: Session) {
    if (session.received.length > 0) {
        res.setHeader('Range', `bytes=0-${session.received.length - 1}`);
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.locals.cache = 'none';
    res.locals.isUploadServer = true;
    res.status(308).end();
}

/**
 * Sends the content of a file for alt=media.
 */
export function sendMedia(req: Request, res: Response, version: ApiVersion, file: DriveFile) {
    if (file.mimeType === FOLDER_MIME_TYPE) {
        throw new ApiError(403, 'Only files with binary content can be downloaded. Use Export with Docs Editors files.', 'fileNotDownloadable', {
            location: 'alt', locationType: 'parameter'
        });
    }
    res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
    res.setHeader('Content-Disposition', 'attachment');
    if (version === 'v2') {
        // This ETag identifies the content. It is a different value than
        // the etag of the file, so it cannot be used for If-Match.
        if (sendNotModified(req, res, file.mediaEtag)) return;
        res.setHeader('ETag', file.mediaEtag);
    }
    const size = file.content.length;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.get('range') || '');
    let content = file.content;
    if (range && (range[1] || range[2])) {
        const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
        const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (start > end) {
            res.setHeader('Content-Range', `bytes */${size}`);
            res.setHeader('Cache-Control', 'private, max-age=0');
            throw new ApiError(416, 'Request range not satisfiable', 'requestedRangeNotSatisfiable');
        }
        res.status(206).setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
        content = file.content.subarray(start, end + 1);
    }
    res.setHeader('Content-Type', file.mimeType);
    // Send a buffer so that express does not add a charset to the content type
    res.send(content);
}

/**
 * Answers with a 304 if the If-None-Match header contains the given etag.
 * Returns true if the response was sent.
 */
export function sendNotModified(req: Request, res: Response, etag: string): boolean {
    if (!matchesEtag(req.ifNoneMatch, etag)) return false;
    // Only '*' is answered without caching headers
    if (req.ifNoneMatch?.trim() === '*' && !res.getHeader('Cache-Control')) res.locals.cache = 'none';
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    res.status(304).end();
    return true;
}
