import * as crypto from 'crypto';
import { Request } from 'express';
import { ApiError, ApiVersion, invalidParameter } from './errors';
import { createQueryMatcher } from './query';
import { DriveFile, FOLDER_MIME_TYPE, Space, driveStore } from './store';

type Compare = (a: DriveFile, b: DriveFile) => number;

const compareValues = <T>(a: T, b: T) => a < b ? -1 : a > b ? 1 : 0;
const compareTimes = (a: string, b: string) => Date.parse(a) - Date.parse(b);
const naturalCollator = new Intl.Collator('en', { numeric: true });

/** Files that are equal in all given keys have the default order: the last modified file first */
const defaultOrder: Compare = (a, b) => compareTimes(b.modifiedTime, a.modifiedTime) || b.lastWrite - a.lastWrite;
const noOrder: Compare = () => 0;

const compareName: Compare = (a, b) => compareValues(a.name.toLowerCase(), b.name.toLowerCase());
const compareNameNatural: Compare = (a, b) => naturalCollator.compare(a.name, b.name);
const compareCreated: Compare = (a, b) => compareTimes(a.createdTime, b.createdTime);
const compareModified: Compare = (a, b) => compareTimes(a.modifiedTime, b.modifiedTime);
const isFolder = (file: DriveFile) => file.mimeType === FOLDER_MIME_TYPE;

const COMMON_KEYS: Record<string, Compare> = {
    folder: (a, b) => Number(isFolder(b)) - Number(isFolder(a)),
    quotaBytesUsed: (a, b) => a.content.length - b.content.length,
    // Returns the last changed files first, also without desc
    recency: noOrder,
    starred: (a, b) => Number(a.starred) - Number(b.starred)
};
const SORT_KEYS: Record<ApiVersion, Record<string, Compare>> = {
    v2: {
        ...COMMON_KEYS,
        title: compareName,
        title_natural: compareNameNatural,
        createdDate: compareCreated,
        modifiedDate: compareModified,
        modifiedByMeDate: compareModified,
        lastViewedByMeDate: noOrder,
        sharedWithMeDate: noOrder
    },
    v3: {
        ...COMMON_KEYS,
        name: compareName,
        name_natural: compareNameNatural,
        createdTime: compareCreated,
        modifiedTime: compareModified,
        modifiedByMeTime: compareModified,
        viewedByMeTime: noOrder,
        sharedWithMeTime: noOrder
    }
};

function createCompare(orderBy: string, version: ApiVersion): Compare {
    const compares = orderBy.split(',').map(part => part.trim()).filter(Boolean).map((part): Compare => {
        const [key, direction, ...rest] = part.split(/\s+/);
        const isKnown = Object.prototype.hasOwnProperty.call(SORT_KEYS[version], key);
        if (!isKnown || rest.length > 0 || (direction && direction !== 'asc' && direction !== 'desc')) {
            throw invalidParameter('orderBy');
        }
        const compare = SORT_KEYS[version][key];
        return direction === 'desc' ? (a, b) => compare(b, a) : compare;
    });
    return (a, b) => {
        for (const compare of compares) {
            const result = compare(a, b);
            if (result !== 0) return result;
        }
        return defaultOrder(a, b);
    };
}

export function parseInteger(value: unknown, name: string): number | undefined {
    if (value === undefined) return undefined;
    if (!/^-?\d+$/.test(String(value))) {
        const description = `Invalid value at '${name}' (TYPE_INT32), "${value}"`;
        throw new ApiError(400, description, 'invalid', {
            domain: null,
            status: 'INVALID_ARGUMENT',
            details: [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: name, description }] }]
        });
    }
    return Number(value);
}

function getPageSize(req: Request, version: ApiVersion): number {
    if (version === 'v2') {
        const maxResults = parseInteger(req.query.maxResults, 'max_results') || 100;
        if (maxResults < 0) {
            throw invalidParameter('max_results', `Invalid value '${maxResults}'. Values must be within the range: [, ∞)`, 'invalidParameter');
        }
        return maxResults;
    }
    const pageSize = parseInteger(req.query.pageSize, 'page_size') ?? 100;
    if (pageSize < 1 || pageSize > 1000) {
        const range = '[value: 1\n, value: 1000\n]';
        throw invalidParameter('page_size', `Invalid value '${pageSize}'. Values must be within the range: ${range}`, 'invalidParameter');
    }
    return pageSize;
}

/**
 * Runs the search of the list endpoints. Page tokens can only be used with the same query.
 */
export function findFiles(req: Request, version: ApiVersion, spaces: Space[]): { files: DriveFile[], nextPageToken?: string } {
    const pageSize = getPageSize(req, version);
    const query = String(req.query.q ?? '');
    const queryHash = crypto.createHash('sha1').update(query).digest('base64url');
    let files = driveStore.listFiles().filter(file => spaces.includes(file.space));
    if (query) {
        files = files.filter(createQueryMatcher(query, version));
    }
    files.sort(createCompare(String(req.query.orderBy ?? ''), version));

    let start = 0;
    if (req.query.pageToken) {
        const [skip, hash] = Buffer.from(String(req.query.pageToken), 'base64url').toString().split(':');
        if (!/^\d+$/.test(skip) || hash !== queryHash) {
            throw version === 'v2'
                ? invalidParameter('pageSelection.token', 'Invalid page token')
                : invalidParameter('pageToken');
        }
        start = Number(skip);
    }
    const end = start + pageSize;
    return {
        files: files.slice(start, end),
        nextPageToken: end < files.length ? Buffer.from(`${end}:${queryHash}`).toString('base64url') : undefined
    };
}
