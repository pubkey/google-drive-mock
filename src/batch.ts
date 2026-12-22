import * as crypto from 'crypto';
import { Express, Request, Response } from 'express';
import { IncomingMessage, OutgoingHttpHeaders, STATUS_CODES, ServerResponse } from 'http';
import { Socket } from 'net';
import { ApiError, ApiVersion } from './errors';

/**
 * Handles /batch/drive/v3 and /batch/drive/v2.
 * Each part is sent to the normal routes, so it always has the same result as a single request.
 */

interface BatchPart {
    contentId?: string;
    method: string;
    url: string;
    headers: Record<string, string>;
    body: string;
}

interface PartResponse {
    status: number;
    headers: OutgoingHttpHeaders;
    body: Buffer;
    isUnknownRoute?: boolean;
    /**
     * backend: has Date, and with a body also Expires and Cache-Control
     * frontend: rejected before the backend, no Date and no caching headers
     * router: like frontend, but it does not change the caching headers of the batch
     */
    origin: 'backend' | 'frontend' | 'router';
}

/** Errors of the whole batch are inside of an array */
class BatchError extends ApiError {
    constructor(message: string) {
        super(400, message, 'badRequest', { status: 'INVALID_ARGUMENT' });
    }
}

const failedToParse = (reason: string, bodyLength: number) =>
    new BatchError(`Failed to parse batch request, error: ${reason}. Received batch body: (${bodyLength}) bytes redacted`);

function splitHead(text: string): [string[], string] {
    const separator = /\r?\n\r?\n/.exec(text);
    const head = separator ? text.slice(0, separator.index) : text;
    return [head.split(/\r?\n/).filter(line => line.trim()), separator ? text.slice(separator.index + separator[0].length) : ''];
}

function parseHeaders(lines: string[]): Record<string, string> {
    return Object.fromEntries(lines.map(line => {
        const index = line.indexOf(':');
        return [line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim()];
    }));
}

function parseBatch(body: string, boundary: string): BatchPart[] {
    const parts = `\n${body}`.split(`\n--${boundary}`).slice(1).filter(part => !part.startsWith('--'));
    if (parts.length === 0) {
        throw failedToParse(' 0 items', 0);
    }
    return parts.map(part => {
        const [outerHead, http] = splitHead(part.replace(/^\r?\n/, ''));
        const [[requestLine = '', ...headers], content] = splitHead(http.trimStart());
        const match = /^([A-Z]+) (\S+)(?: HTTP\/\d(?:\.\d)?)?\s*$/.exec(requestLine);
        if (!match) {
            throw failedToParse(`Failed in parsing HTTP headers: (${requestLine.length} bytes redacted)`, 0);
        }
        return {
            contentId: parseHeaders(outerHead)['content-id'],
            method: match[1],
            // Absolute urls are also accepted
            url: match[2].replace(/^https?:\/\/[^/]+/, ''),
            headers: parseHeaders(headers),
            body: content.trim()
        };
    });
}

/**
 * Runs a request on the express app without a network connection
 */
function runRequest(api: Express, part: BatchPart, headers: Record<string, string>): Promise<PartResponse> {
    return new Promise((resolve, reject) => {
        const body = Buffer.from(part.body);
        const req = new IncomingMessage(new Socket());
        req.method = part.method;
        req.url = part.url;
        req.headers = { ...headers, 'content-length': String(body.length) };
        if (body.length > 0) req.push(body);
        req.push(null);

        const res = new ServerResponse(req);
        const chunks: Buffer[] = [];
        res.write = ((chunk: Buffer | string) => {
            chunks.push(Buffer.from(chunk as string));
            return true;
        }) as typeof res.write;
        res.end = ((chunk?: Buffer | string) => {
            if (chunk) chunks.push(Buffer.from(chunk as string));
            resolve({
                status: res.statusCode,
                headers: res.getHeaders(),
                body: Buffer.concat(chunks),
                isUnknownRoute: (res as Response).locals?.isUnknownRoute,
                origin: (res as Response).locals?.cache === 'none' ? 'frontend' : 'backend'
            });
            return res;
        }) as typeof res.end;
        (api as unknown as (req: IncomingMessage, res: ServerResponse, next: (error?: unknown) => void) => void)(req, res, reject);
    });
}

const toErrorResponse = (error: ApiError, origin: PartResponse['origin'] = 'frontend'): PartResponse => ({
    status: error.code,
    headers: { 'content-type': 'application/json; charset=UTF-8' },
    body: Buffer.from(JSON.stringify(error.body, null, 2) + '\n'),
    origin
});

async function runPart(api: Express, part: BatchPart, req: Request, version: ApiVersion): Promise<PartResponse> {
    const path = part.url.split('?')[0];
    const otherVersion = version === 'v2' ? 'v3' : 'v2';
    if (path.startsWith(`/drive/${otherVersion}/`)) {
        return toErrorResponse(new ApiError(400, 'The request did not match the specified API.', 'endpointConstraintMismatch', {
            location: 'path', locationType: 'other'
        }), 'router');
    }
    const isDrive = path.startsWith(`/drive/${version}/`);
    const authorization = req.get('authorization');
    const response = isDrive && await runRequest(api, part, {
        host: req.get('host') || 'localhost',
        ...(authorization && { authorization }),
        ...part.headers
    });
    if (!response || response.isUnknownRoute) {
        const message = `URL path: ${part.url} could not be resolved. Maybe there is an error parsing the batch item.`;
        return toErrorResponse(new ApiError(404, message, 'notFound', { status: 'NOT_FOUND' }));
    }
    if (response.status < 300 && part.method === 'GET' && /[?&]alt=media(&|$)/.test(part.url)) {
        // Content is not part of the response, the client has to download it
        return {
            ...toErrorResponse(new ApiError(302, 'Unknown Error.', 'backendError', { status: 'UNKNOWN' })),
            headers: {
                'content-length': '0',
                'content-type': 'application/json; charset=UTF-8',
                'cache-control': 'no-cache',
                location: `${req.protocol}://${req.get('host')}/download${part.url}`
            }
        };
    }
    return response;
}

const HEADER_NAMES: Record<string, string> = {
    'www-authenticate': 'WWW-Authenticate',
    etag: 'ETag',
    location: 'Location',
    'content-type': 'Content-Type',
    // Lower case like in the real API, only the redirect of alt=media has it
    'cache-control': 'cache-control'
};

function formatPart({ contentId }: BatchPart, { status, headers, body, origin }: PartResponse): Buffer {
    const lines = ['Content-Type: application/http'];
    if (contentId) {
        // '<item-0>' is answered with '<response-item-0>'
        lines.push(`Content-ID: ${contentId.replace(/^<?/, '$&response-')}`);
    }
    lines.push('', `HTTP/1.1 ${status} ${STATUS_CODES[status] || ''}`);
    if (origin === 'backend') {
        const date = new Date().toUTCString();
        lines.push(`Date: ${date}`);
        if (body.length > 0) lines.push(`Expires: ${date}`, 'Cache-Control: private, max-age=0');
    }
    for (const [key, name] of Object.entries(HEADER_NAMES)) {
        if (headers[key] && (key !== 'content-type' || body.length > 0)) lines.push(`${name}: ${headers[key]}`);
    }
    if (body.length > 0) {
        lines.push(`Content-Length: ${headers.location ? 0 : body.length}`);
    }
    return Buffer.concat([Buffer.from(lines.join('\r\n') + '\r\n\r\n'), body, Buffer.from('\r\n')]);
}

export const createBatchHandler = (api: Express, version: ApiVersion) => async (req: Request, res: Response) => {
    const boundary = /^multipart\/.*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(req.get('content-type') || '');
    if (!boundary) {
        throw new BatchError('Failed to get multipart boundary.');
    }
    const parts = parseBatch(req.rawBody?.toString() || '', boundary[1] || boundary[2]);
    res.locals.batchMethods = parts.map(part => part.method);

    const responseBoundary = `batch_${crypto.randomBytes(24).toString('base64url')}`;
    // The real API sends an empty line before the first boundary
    const chunks: Buffer[] = [Buffer.from('\r\n')];
    let reachedBackend = false;
    for (const part of parts) {
        const response = await runPart(api, part, req, version);
        reachedBackend ||= response.origin !== 'frontend';
        chunks.push(Buffer.from(`--${responseBoundary}\r\n`), formatPart(part, response));
    }
    if (!reachedBackend) res.locals.cache = 'noCache';
    chunks.push(Buffer.from(`--${responseBoundary}--\r\n`));

    res.setHeader('Content-Type', `multipart/mixed; boundary=${responseBoundary}`);
    res.end(Buffer.concat(chunks));
};

export const isBatchError = (error: unknown): error is ApiError => error instanceof BatchError;
