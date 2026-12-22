import * as crypto from 'crypto';
import { Request, Response } from 'express';
import { ApiVersion, invalidFieldSelection, sendJson } from './errors';

/**
 * Handles the fields parameter, like in "nextPageToken,files(id,name)" or "files/id".
 */

/** undefined means that all fields are selected */
type Selection = Map<string, Selection | undefined>;

interface Schema {
    /** All known fields. An unknown field is a 400 error. */
    fields: Set<string>;
    /** Fields that are sent without the fields parameter. If not set, all fields are sent. */
    defaults?: string[];
    children?: Record<string, Schema>;
}

const set = (names: string) => new Set(names.trim().split(/\s+/));

const FILE_V3: Schema = {
    fields: set(`
        kind id name mimeType description starred trashed explicitlyTrashed trashingUser trashedTime parents
        properties appProperties spaces version webContentLink webViewLink iconLink hasThumbnail thumbnailLink
        thumbnailVersion viewedByMe viewedByMeTime createdTime modifiedTime modifiedByMeTime modifiedByMe
        sharedWithMeTime sharingUser owners teamDriveId driveId lastModifyingUser shared ownedByMe capabilities
        viewersCanCopyContent copyRequiresWriterPermission writersCanShare permissions permissionIds
        hasAugmentedPermissions folderColorRgb originalFilename fullFileExtension fileExtension md5Checksum
        sha1Checksum sha256Checksum size quotaBytesUsed headRevisionId contentHints imageMediaMetadata
        videoMediaMetadata isAppAuthorized exportLinks shortcutDetails contentRestrictions labelInfo resourceKey
        linkShareMetadata downloadRestrictions inheritedPermissionsDisabled clientEncryptionDetails
    `),
    defaults: ['kind', 'id', 'name', 'mimeType']
};
const FILE_V2: Schema = {
    fields: set(`
        kind id etag selfLink webContentLink webViewLink alternateLink embedLink openWithLinks defaultOpenWithLink
        iconLink hasThumbnail thumbnailLink thumbnailVersion thumbnail title mimeType description labels
        createdDate modifiedDate modifiedByMeDate lastViewedByMeDate markedViewedByMeDate sharedWithMeDate version
        sharingUser parents downloadUrl exportLinks indexableText userPermission permissions permissionIds
        hasAugmentedPermissions originalFilename fileExtension fullFileExtension md5Checksum sha1Checksum
        sha256Checksum fileSize quotaBytesUsed ownerNames owners teamDriveId driveId lastModifyingUserName
        lastModifyingUser ownedByMe editable canComment canReadRevisions shareable copyable writersCanShare shared
        explicitlyTrashed trashingUser trashedDate appDataContents headRevisionId properties folderColorRgb
        imageMediaMetadata videoMediaMetadata spaces isAppAuthorized capabilities copyRequiresWriterPermission
        shortcutDetails contentRestrictions labelInfo resourceKey linkShareMetadata downloadRestrictions
        inheritedPermissionsDisabled clientEncryptionDetails
    `)
};
const SCHEMAS = {
    v3: {
        file: FILE_V3,
        fileList: { fields: set('kind nextPageToken incompleteSearch files'), children: { files: FILE_V3 } },
        changeList: {
            fields: set('kind nextPageToken newStartPageToken changes'),
            children: {
                changes: {
                    fields: set('kind type changeType time removed fileId file teamDriveId driveId teamDrive drive'),
                    children: { file: FILE_V3 }
                }
            }
        }
    } as Record<string, Schema>,
    v2: {
        file: FILE_V2,
        fileList: {
            fields: set('kind etag selfLink nextPageToken nextLink incompleteSearch items'),
            children: { items: FILE_V2 }
        },
        changeList: {
            fields: set('kind etag selfLink nextPageToken nextLink newStartPageToken largestChangeId items'),
            children: {
                items: {
                    fields: set('kind id type changeType modificationDate deleted selfLink fileId file teamDriveId driveId teamDrive drive'),
                    children: { file: FILE_V2 }
                }
            }
        }
    } as Record<string, Schema>
};
export type ResourceKind = 'file' | 'fileList' | 'changeList' | 'other';

const getSchema = (version: ApiVersion, kind: ResourceKind): Schema | undefined => SCHEMAS[version][kind];

function merge(selection: Selection, name: string, children: Selection | undefined) {
    const existing = selection.get(name);
    if (selection.has(name) && existing && children) {
        children.forEach((value, key) => merge(existing, key, value));
    } else if (!selection.has(name)) {
        selection.set(name, children);
    } else {
        selection.set(name, undefined);
    }
}

function parseSelection(fields: string): Selection {
    let position = 0;
    const invalid = () => invalidFieldSelection(fields);

    const parseList = (isNested: boolean): Selection => {
        const selection: Selection = new Map();
        for (; ;) {
            const match = /^\s*(\*|[A-Za-z0-9_-]+(?:\/(?:\*|[A-Za-z0-9_-]+))*)\s*/.exec(fields.slice(position));
            if (!match) throw invalid();
            position += match[0].length;
            let children: Selection | undefined;
            if (fields[position] === '(') {
                position++;
                children = parseList(true);
                while (fields[position] === ' ') position++;
            }
            const path = match[1].split('/');
            const name = path.shift()!;
            for (const part of path.reverse()) {
                children = new Map([[part, children]]);
            }
            merge(selection, name, children);

            const char = fields[position];
            if (char === ',') {
                position++;
            } else if (isNested && char === ')') {
                position++;
                return selection;
            } else if (!isNested && char === undefined) {
                return selection;
            } else {
                throw invalid();
            }
        }
    };
    return parseList(false);
}

function validate(selection: Selection, schema: Schema | undefined) {
    if (!schema) return;
    selection.forEach((children, name) => {
        if (name !== '*' && !schema.fields.has(name)) throw invalidFieldSelection(name);
        if (children && schema.children?.[name]) validate(children, schema.children[name]);
    });
}

/**
 * @param selection undefined selects the default fields, or all fields if a parent was selected
 */
function applySelection(value: unknown, selection: Selection | undefined, schema: Schema | undefined, isAll = false): unknown {
    if (Array.isArray(value)) {
        return value.map(item => applySelection(item, selection, schema, isAll));
    }
    if (typeof value !== 'object' || value === null) {
        if (selection) throw invalidFieldSelection(Array.from(selection.keys())[0]);
        return value;
    }
    const isSelected = (name: string) => {
        if (selection) return selection.has(name) || selection.has('*');
        return isAll || !schema?.defaults || schema.defaults.includes(name);
    };
    return Object.fromEntries(Object.entries(value)
        .filter(([name, item]) => item !== undefined && isSelected(name))
        .map(([name, item]) => [
            name,
            applySelection(item, selection?.get(name), schema?.children?.[name], isAll || !!selection)
        ]));
}

/**
 * Must be called before something is changed, because a request with invalid fields has no effect.
 */
export function validateFields(req: Request, version: ApiVersion, kind: ResourceKind) {
    if (req.query.fields) {
        validate(parseSelection(String(req.query.fields)), getSchema(version, kind));
    }
}

export function selectFields(fields: string | undefined, body: unknown, version: ApiVersion, kind: ResourceKind): unknown {
    if (fields === '') return {};
    const schema = getSchema(version, kind);
    return applySelection(body, fields === undefined ? undefined : parseSelection(fields), schema);
}

/**
 * Sends the default fields, or the ones from the fields parameter.
 */
export function sendResource(req: Request, res: Response, version: ApiVersion, kind: ResourceKind, body: Record<string, unknown>) {
    const fields = req.query.fields === undefined ? undefined : String(req.query.fields);
    const selected = selectFields(fields, body, version, kind) as Record<string, unknown>;
    if (version === 'v2') {
        // The header is only the etag of the file when the etag is part of the body.
        // Otherwise it is a hash of the response and can not be used for If-Match.
        const etag = typeof selected.etag === 'string'
            ? selected.etag
            : `"${crypto.createHash('sha1').update(JSON.stringify(selected)).digest('base64url')}"`;
        res.setHeader('ETag', etag);
    }
    sendJson(res, selected);
}
