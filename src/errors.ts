import { Response } from 'express';

export type ApiVersion = 'v2' | 'v3';

/**
 * The caching headers of the real API depend on the server that answers:
 * - noStore: the API backend, for results and field selection errors
 * - private: the API backend, for all other errors
 * - noCache: a batch in which no part reached the backend
 * - none: the frontend, for auth errors, JSON parse errors, unknown routes, 308, 499 and malformed headers
 */
export type CacheKind = 'noStore' | 'private' | 'noCache' | 'none';

interface ErrorOptions {
    location?: string;
    locationType?: string;
    /** Only the errors of the API gateway have a status */
    status?: string;
    details?: unknown[];
    /** The message in the errors array, if it is not the same */
    innerMessage?: string;
    domain?: string | null;
    headers?: Record<string, string>;
    cache?: CacheKind;
}

/**
 * Can be thrown everywhere, is sent in the JSON format of the real API.
 */
export class ApiError extends Error {
    readonly body: { error: Record<string, unknown> };
    readonly headers: Record<string, string>;
    readonly cache: CacheKind;

    constructor(readonly code: number, message: string, reason: string, options: ErrorOptions = {}) {
        super(message);
        const { location, locationType, status, details, innerMessage, domain = 'global', headers = {}, cache = 'private' } = options;
        this.headers = headers;
        this.cache = cache;
        this.body = {
            error: {
                code,
                message,
                errors: [{
                    message: innerMessage || message,
                    ...(domain && { domain }),
                    reason,
                    ...(location && { location, locationType })
                }],
                ...(status && { status }),
                ...(details && { details })
            }
        };
    }
}

/**
 * Some errors of the upload server are plain text. Some of them have CORS headers, but in browsers
 * those requests already fail in the preflight, which is answered with the same error.
 */
export class PlainTextError extends Error {
    constructor(readonly code: number, message: string, readonly hasCors = true) {
        super(message);
    }
}

// v2 has no dot at the end of the message and a different location
export const fileNotFound = (version: ApiVersion, fileId: string) => version === 'v2'
    ? new ApiError(404, `File not found: ${fileId}`, 'notFound', { location: 'file', locationType: 'other' })
    : new ApiError(404, `File not found: ${fileId}.`, 'notFound', { location: 'fileId', locationType: 'parameter' });

// The location is also If-Match when the If-None-Match header was the reason
export const preconditionFailed = (cache: CacheKind = 'private') =>
    new ApiError(412, 'Precondition Failed', 'conditionNotMet', { location: 'If-Match', locationType: 'header', cache });

export const invalidParameter = (parameter: string, message = 'Invalid Value', reason = 'invalid') =>
    new ApiError(400, message, reason, { location: parameter, locationType: 'parameter' });

export const invalidFieldSelection = (field: string) => new ApiError(400, `Invalid field selection ${field}`, 'invalidParameter', {
    location: 'fields', locationType: 'parameter', cache: 'noStore'
});

export const requiredParameter = (parameter: string, message = `Required parameter: ${parameter}`) =>
    invalidParameter(parameter, message, 'required');

export const fieldNotWritable = (
    message = 'The resource body includes fields which are not directly writable.'
) => new ApiError(403, message, 'fieldNotWritable');

const CREDENTIALS_HELP = 'Expected OAuth 2 access token, login cookie or other valid authentication credential. ' +
    'See https://developers.google.com/identity/sign-in/web/devconsole-project.';
const REALM = 'Bearer realm="https://accounts.google.com/"';

export const invalidCredentials = () => new ApiError(
    401,
    `Request had invalid authentication credentials. ${CREDENTIALS_HELP}`,
    'authError',
    {
        innerMessage: 'Invalid Credentials',
        location: 'Authorization',
        locationType: 'header',
        status: 'UNAUTHENTICATED',
        headers: { 'WWW-Authenticate': `${REALM}, error="invalid_token"` },
        cache: 'none'
    }
);

/**
 * Reading without a token is forbidden, but writing without a token is unauthorized.
 */
export const missingCredentials = (method: string) => {
    const metadata = { service: 'drive.googleapis.com' };
    if (method === 'GET' || method === 'HEAD') {
        const message = 'Permission denied on the service.';
        return new ApiError(403, message, 'forbidden', {
            status: 'PERMISSION_DENIED',
            cache: 'none',
            details: [
                { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_DENIED', domain: 'googleapis.com', metadata },
                { '@type': 'type.googleapis.com/google.rpc.LocalizedMessage', locale: 'en-US', message }
            ]
        });
    }
    return new ApiError(401, `Request is missing required authentication credential. ${CREDENTIALS_HELP}`, 'required', {
        innerMessage: 'Login Required.',
        location: 'Authorization',
        locationType: 'header',
        status: 'UNAUTHENTICATED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'CREDENTIALS_MISSING', domain: 'googleapis.com', metadata }],
        headers: { 'WWW-Authenticate': REALM },
        cache: 'none'
    });
};

export function sendError(res: Response, error: unknown) {
    if (error instanceof PlainTextError) {
        res.locals.cache = 'none';
        res.locals.isUploadServer = true;
        if (!error.hasCors) res.removeHeader('Access-Control-Allow-Origin');
        res.status(error.code).type('text/plain').send(error.message);
    } else if (error instanceof ApiError) {
        res.locals.cache = error.cache;
        res.set(error.headers);
        sendJson(res.status(error.code), error.body);
    } else {
        throw error;
    }
}

/**
 * Sends the body like the real API, which has an upper case charset
 */
export function sendJson(res: Response, body: unknown) {
    res.setHeader('Content-Type', 'application/json; charset=UTF-8');
    // Express would change the content type of a string
    res.send(Buffer.from(JSON.stringify(body, null, 2) + '\n'));
}

/** Files can not be moved between the drive space and the appDataFolder */
export const notSupportedForAppDataFolderFiles = () =>
    new ApiError(403, 'Method not supported for files within the Application Data folder.', 'notSupportedForAppDataFolderFiles');

/** The same as notSupportedForAppDataFolderFiles, for the v2 parents field and the v2 parents endpoints */
export const notSupportedForAppDataContentsV2 = () =>
    new ApiError(403, 'Method not supported for appdata contents', 'forbidden', { location: 'appfolder', locationType: 'other' });

/** The appDataFolder itself can not be changed */
export const fileNeverWritable = (version: ApiVersion) => version === 'v2'
    ? new ApiError(403, 'File not mutable', 'forbidden', { location: 'file.immutable', locationType: 'other' })
    : new ApiError(403, 'This file is never writable.', 'fileNeverWritable');
