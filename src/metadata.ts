import { Request } from 'express';
import {
    ApiError, ApiVersion, fieldNotWritable, fileNeverWritable, fileNotFound,
    notSupportedForAppDataContentsV2, notSupportedForAppDataFolderFiles
} from './errors';
import { checkCreateInSpace } from './scopes';
import { DriveFile, FOLDER_MIME_TYPE, FileMetadata, Space, driveStore, isWellFormedFileId } from './store';

const MAX_NAME_LENGTH = 10000;

/** Fields that are answered with an error, all unknown fields are ignored */
const READ_ONLY_V3 = ['version', 'webViewLink', 'md5Checksum', 'size', 'explicitlyTrashed'];

/** Fields that are only stored and returned */
const OTHER_FIELDS = [
    'description', 'folderColorRgb', 'contentHints', 'contentRestrictions', 'copyRequiresWriterPermission',
    'viewersCanCopyContent', 'writersCanShare', 'shortcutDetails'
];

/** The other extensions that were tested, like yaml and sqlite, are application/octet-stream */
const MIME_TYPES: Record<string, string> = {
    json: 'application/json',
    txt: 'text/plain',
    log: 'text/plain',
    html: 'text/html',
    csv: 'text/csv',
    xml: 'application/xml',
    js: 'text/javascript',
    css: 'text/css',
    md: 'text/markdown',
    png: 'image/png',
    jpg: 'image/jpeg',
    pdf: 'application/pdf',
    zip: 'application/zip',
    ts: 'text/texmacs'
};

export function getMimeTypeByName(name: string | undefined): string {
    const extension = /\.([^.]+)$/.exec(name || '')?.[1].toLowerCase() || '';
    return Object.prototype.hasOwnProperty.call(MIME_TYPES, extension) ? MIME_TYPES[extension] : 'application/octet-stream';
}

/**
 * The real API reads the body as JSON independent of the content type.
 */
export function parseJsonBody(body: Buffer | undefined): Record<string, unknown> {
    const text = body?.toString() || '';
    if (!text.trim()) return {};
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (error) {
        throw new ApiError(400, `Invalid JSON payload received. ${(error as Error).message}`, 'parseError', {
            status: 'INVALID_ARGUMENT', cache: 'none'
        });
    }
    return typeof json === 'object' && json !== null && !Array.isArray(json) ? json as Record<string, unknown> : {};
}

/**
 * All times are stored in UTC and with milliseconds, more digits are cut off.
 */
function parseTime(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const text = String(value);
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/i.exec(text);
    const time = match ? Date.parse(`${match[1]}.${(match[2] || '').slice(0, 3).padEnd(3, '0')}${match[3]}`) : NaN;
    if (isNaN(time)) {
        const isTooShort = /^\d{4}(-\d\d(-\d\d(T\d\d(:\d\d(:\d\d(\.\d+)?)?)?)?)?)?$/.test(text);
        // Like a JSON parse error, this is found before the backend, so there are no caching headers
        throw new ApiError(400, `Invalid value for: Invalid format: "${text}"${isTooShort ? ' is too short' : ''}`, 'invalid', { cache: 'none' });
    }
    return new Date(time).toISOString();
}

function parseName(value: unknown, version: ApiVersion): string | undefined {
    const first = Array.isArray(value) ? value[0] : value;
    if (first === undefined || first === null || first === '' || typeof first === 'object') return undefined;
    const name = String(first);
    if (name.length > MAX_NAME_LENGTH) {
        const field = version === 'v2' ? 'title' : 'name';
        throw new ApiError(400, `The ${field} exceeds the maximum length.`, 'invalid', { location: `file.${field}`, locationType: 'other' });
    }
    return name;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const pick = (body: Record<string, unknown>, names: string[]) => {
    const picked = Object.fromEntries(names.filter(name => body[name] !== undefined).map(name => [name, body[name]]));
    return Object.keys(picked).length > 0 ? picked : undefined;
};

/**
 * Checks that the folders exist and returns their real IDs.
 */
function resolveParents(ids: string[], version: ApiVersion): string[] {
    const parents = ids.map(id => {
        const parentId = driveStore.resolveId(id);
        if (parentId === driveStore.rootId) return parentId;
        const parent = driveStore.getFile(parentId);
        if (!parent) throw fileNotFound(version, id);
        if (parent.mimeType !== FOLDER_MIME_TYPE) {
            throw new ApiError(403, 'The specified parent is not a folder.', 'parentNotAFolder');
        }
        return parentId;
    });
    // A file can not be in the drive space and in the appDataFolder at the same time
    if (new Set(parents.map(id => driveStore.getSpaceOfFolder(id))).size > 1) {
        throw notSupportedForAppDataFolderFiles();
    }
    return parents;
}

const getSpace = (parents: string[] | undefined): Space => driveStore.getSpaceOfFolder(parents?.[0] || driveStore.rootId);

function parseCommonMetadata(body: Record<string, unknown>, version: ApiVersion): FileMetadata {
    return {
        name: parseName(version === 'v2' ? body.title : body.name, version),
        mimeType: typeof body.mimeType === 'string' && body.mimeType.includes('/') ? body.mimeType : undefined,
        properties: version === 'v3' && isObject(body.properties) ? body.properties as Record<string, string> : undefined,
        appProperties: version === 'v3' && isObject(body.appProperties) ? body.appProperties as Record<string, string> : undefined,
        other: pick(body, version === 'v3' ? OTHER_FIELDS : ['description', 'folderColorRgb'])
    };
}

/**
 * @param checkScopes A resumable upload checks the scopes only at the end
 */
export function parseCreateMetadata(body: Record<string, unknown>, version: ApiVersion, checkScopes = true): FileMetadata & { id?: string } {
    const metadata: FileMetadata & { id?: string } = parseCommonMetadata(body, version);
    if (version === 'v3') {
        if ([...READ_ONLY_V3, 'trashed'].some(name => body[name] !== undefined)) throw fieldNotWritable();
        metadata.createdTime = parseTime(body.createdTime);
        metadata.modifiedTime = parseTime(body.modifiedTime);
        if (typeof body.starred === 'boolean') metadata.starred = body.starred;
    } else {
        metadata.modifiedTime = parseTime(body.modifiedDate);
        if (isObject(body.labels) && typeof body.labels.starred === 'boolean') metadata.starred = body.labels.starred;
    }

    if (typeof body.id === 'string') {
        if (driveStore.getFile(body.id)) {
            throw new ApiError(409, 'A file already exists with the provided ID.', 'fileIdInUse');
        }
        if (!isWellFormedFileId(body.id)) {
            throw new ApiError(400, 'The provided file ID is not usable.', 'fileIdNotUsable', { location: 'file.id', locationType: 'other' });
        }
        metadata.id = body.id;
    }

    if (Array.isArray(body.parents) && body.parents.length > 0) {
        const ids = body.parents.map(parent => String(isObject(parent) ? parent.id : parent));
        const parents = resolveParents(ids, version);
        if (parents.length > 1) {
            throw new ApiError(403, 'Increasing the number of parents is not allowed', 'cannotAddParent');
        }
        metadata.parents = parents;
    }
    if (checkScopes) checkCreateInSpace(getSpace(metadata.parents), version);
    // The IDs of generateIds can only be used in their space
    if (metadata.id && !driveStore.isIdOfSpace(metadata.id, getSpace(metadata.parents))) {
        throw notSupportedForAppDataFolderFiles();
    }
    return metadata;
}

/**
 * @param hasContent The mimeType can only be changed together with the content
 */
export function parseUpdateMetadata(
    req: Request,
    body: Record<string, unknown>,
    file: DriveFile,
    version: ApiVersion,
    hasContent: boolean
): FileMetadata {
    if (driveStore.isAppDataFolder(file.id)) throw fileNeverWritable(version);
    const metadata = parseCommonMetadata(body, version);
    if (!hasContent) metadata.mimeType = undefined;

    if (version === 'v3') {
        if (body.parents !== undefined) {
            throw fieldNotWritable('The parents field is not directly writable in update requests. Use the addParents and removeParents parameters instead.');
        }
        if (body.id !== undefined && body.id !== file.id) {
            throw new ApiError(400, 'The fileId path parameter does not match the ID provided in the resource body.', 'invalid', {
                location: 'fileId', locationType: 'parameter'
            });
        }
        if ([...READ_ONLY_V3, 'id', 'createdTime'].some(name => body[name] !== undefined)) throw fieldNotWritable();
        metadata.modifiedTime = parseTime(body.modifiedTime);
        if (typeof body.starred === 'boolean') metadata.starred = body.starred;
        if (typeof body.trashed === 'boolean') metadata.trashed = body.trashed;
    } else {
        if (req.query.setModifiedDate === 'true') metadata.modifiedTime = parseTime(body.modifiedDate);
        if (isObject(body.labels)) {
            if (typeof body.labels.starred === 'boolean') metadata.starred = body.labels.starred;
            if (typeof body.labels.trashed === 'boolean') metadata.trashed = body.labels.trashed;
        }
        if (Array.isArray(body.parents) && body.parents.length > 0) {
            metadata.parents = resolveParents(body.parents.map(parent => String(isObject(parent) ? parent.id : parent)), version).slice(-1);
            if (getSpace(metadata.parents) !== file.space) throw notSupportedForAppDataContentsV2();
        }
    }

    // A file has only one parent. Adding one replaces the old one, removing it moves the file to the root folder.
    const added = resolveParents(splitIds(req.query.addParents), version);
    const removed = splitIds(req.query.removeParents).map(id => {
        const parentId = driveStore.resolveId(id);
        if (parentId !== driveStore.rootId && !driveStore.getFile(parentId)) throw fileNotFound(version, id);
        return parentId;
    });
    let moved: string[] | undefined;
    if (added.length > 0) {
        moved = added.slice(-1);
    } else if (file.parents.some(id => removed.includes(id))) {
        moved = [driveStore.rootId];
    }
    if (moved) {
        if (getSpace(moved) !== file.space) {
            throw version === 'v2' ? notSupportedForAppDataContentsV2() : notSupportedForAppDataFolderFiles();
        }
        metadata.parents = moved;
    }
    return metadata;
}

const splitIds = (value: unknown): string[] => typeof value === 'string' ? value.split(',').filter(Boolean) : [];
