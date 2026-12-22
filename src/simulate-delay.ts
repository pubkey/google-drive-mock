import { NextFunction, Request, Response } from 'express';

/**
 * Response times in milliseconds: [10th percentile, median, 90th percentile]
 */
type Times = [number, number, number];

/**
 * Measured once against the real Google Drive API (2026-12-18 and 2026-12-21, from a single location,
 * small files, 12 to 48 requests per operation) on an already open connection.
 * The times include a network round trip of about 25ms.
 */
const TIMES = {
    preflight: [133, 145, 231],
    invalidToken: [48, 52, 62],
    invalidRequest: [175, 210, 307],
    notFound: [206, 239, 321],
    preconditionFailed: [270, 307, 363],

    get: [223, 256, 309],
    getV2: [255, 298, 411],
    list: [255, 294, 407],
    listV2: [295, 347, 619],
    download: [460, 490, 932],
    about: [195, 217, 308],
    aboutV2: [285, 384, 454],
    startPageToken: [222, 277, 357],
    changes: [274, 313, 408],
    changesV2: [320, 410, 838],
    generateIds: [180, 208, 309],
    children: [263, 292, 409],
    parents: [235, 266, 335],
    revisions: [246, 270, 308],

    create: [634, 741, 967],
    update: [550, 611, 821],
    delete: [463, 583, 738],
    uploadCreate: [1111, 1246, 1382],
    uploadUpdate: [1131, 1270, 1432],
    resumableStart: [446, 530, 700],
    resumableStatus: [22, 26, 357],
    resumableUpload: [877, 936, 1055],
    copy: [844, 967, 1741],
    touch: [521, 598, 664],
    trash: [586, 664, 821],
    untrash: [602, 691, 821],

    batchRead: [228, 264, 487],
    batchCreate: [599, 660, 907],
    batchUpdate: [530, 557, 654],
    batchDelete: [521, 553, 568]
} satisfies Record<string, Times>;

/**
 * How long it takes until the files inside of a trashed, untrashed or deleted folder
 * are also changed (measured 2026-12-21, 3 to 4 times each).
 */
export const PROPAGATION_TIMES = { trash: 1880, untrash: 2275, delete: 730 };

type Operation = keyof typeof TIMES;

/**
 * The first part of a batch takes as long as a batch with one part,
 * each additional part adds this time.
 */
const BATCH_PARTS: Record<string, { operation: Operation, additional: number }> = {
    GET: { operation: 'batchRead', additional: 2 },
    PATCH: { operation: 'batchUpdate', additional: 90 },
    POST: { operation: 'batchCreate', additional: 120 },
    DELETE: { operation: 'batchDelete', additional: 290 }
};

/**
 * Returns a random time with the same distribution as the measured times,
 * without the fastest and the slowest 10%.
 */
function randomTime([p10, p50, p90]: Times): number {
    const random = Math.random() * 2;
    return random < 1
        ? p10 + (p50 - p10) * random
        : p50 + (p90 - p50) * (random - 1);
}

function getOperation({ method, path, query, headers }: Request): Operation | undefined {
    if (method === 'OPTIONS') return 'preflight';
    if (query.upload_id !== undefined) {
        return /^bytes \*/.test(headers['content-range'] || '') ? 'resumableStatus' : 'resumableUpload';
    }
    if (query.uploadType === 'resumable') return 'resumableStart';
    const isDownload = query.alt === 'media';

    const match = path.match(/^(\/upload|\/download)?\/drive\/(v[23])\/(.+?)\/?$/);
    if (!match) return undefined;
    const isV2 = match[2] === 'v2';
    const [resource, id, action] = match[3].split('/');

    if (match[1] === '/upload') return id ? 'uploadUpdate' : 'uploadCreate';
    if (resource === 'about') return isV2 ? 'aboutV2' : 'about';
    if (resource === 'changes') {
        if (id === 'startPageToken') return 'startPageToken';
        return isV2 ? 'changesV2' : 'changes';
    }
    if (resource !== 'files') return undefined;

    if (method === 'GET') {
        if (!id) return isV2 ? 'listV2' : 'list';
        if (id === 'generateIds') return 'generateIds';
        if (action === 'export' || isDownload) return 'download';
        if (action === 'children' || action === 'parents' || action === 'revisions') return action;
        return isV2 ? 'getV2' : 'get';
    }
    if (method === 'DELETE') return 'delete';
    if (!id) return 'create';
    if (action === 'copy' || action === 'touch' || action === 'trash' || action === 'untrash') return action;
    return 'update';
}

function getDelay(req: Request, res: Response, operation: Operation | undefined): number {
    const batchMethods: string[] | undefined = res.locals.batchMethods;
    if (batchMethods) {
        const parts = batchMethods.map(method => BATCH_PARTS[method]).filter(Boolean);
        if (parts.length === 0) return 0;
        // The slowest kind of operation is the base, all other parts are added
        const slowest = parts.reduce((a, b) => TIMES[b.operation][1] > TIMES[a.operation][1] ? b : a);
        const additional = parts.reduce((sum, part) => sum + part.additional, -slowest.additional);
        return randomTime(TIMES[slowest.operation]) + additional;
    }

    if (!operation) return 0;
    switch (res.statusCode) {
        case 400:
            return randomTime(TIMES.invalidRequest);
        case 401:
        case 403:
            return randomTime(TIMES.invalidToken);
        case 404:
            return randomTime(TIMES.notFound);
        case 412:
            return randomTime(TIMES.preconditionFailed);
        default:
            return randomTime(TIMES[operation]);
    }
}

/**
 * Delays each response by the time that the real API needs for the same operation.
 * The operation itself runs directly, only its response is held back,
 * because the time also depends on the result.
 */
export function simulateDelay(req: Request, res: Response, next: NextFunction) {
    const operation = getOperation(req);
    const originalEnd = res.end as (...args: unknown[]) => Response;
    res.end = ((...args: unknown[]) => {
        setTimeout(() => originalEnd.apply(res, args), getDelay(req, res, operation));
        return res;
    }) as typeof res.end;
    next();
}
