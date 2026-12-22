import * as crypto from 'crypto';
import express, { Request, Response } from 'express';
import { ApiError, ApiVersion, fileNeverWritable, invalidParameter, notSupportedForAppDataContentsV2, sendJson } from '../errors';
import { ResourceKind, sendResource, validateFields } from '../fields';
import { findFiles, parseInteger } from '../list';
import { getMimeTypeByName, parseCreateMetadata, parseJsonBody, parseUpdateMetadata } from '../metadata';
import { checkPreconditions } from '../preconditions';
import { toV2File, toV2ParentReference, userV2 } from '../resources';
import { DriveFile, FileMetadata, driveStore, getEtag } from '../store';
import { AppConfig } from '../types';
import { checkCreateInSpace } from '../scopes';
import { getBaseUrl, handleUpload, sendFile, sendMedia, sendNotModified } from '../uploads';
import { getFileOrThrow, parseGeneratedIdsSpace, parseSpaces, propagationDelays } from './common';

const VERSION: ApiVersion = 'v2';

/** The appDataFolder can not be changed */
const throwIfAppDataFolder = (req: Request) => {
    if (driveStore.isAppDataFolder(String(req.params.fileId))) throw fileNeverWritable(VERSION);
};

export const createV2Router = (config: AppConfig) => {
    const app = express.Router();
    const delays = propagationDelays(config);
    const baseUrl = (req: Request) => getBaseUrl(req, config.apiEndpoint);
    const validate = (kind: ResourceKind): express.RequestHandler => (req, res, next) => {
        try {
            validateFields(req, VERSION, kind);
        } catch (error) {
            // Like a successful response, the error has an ETag that is a hash of the body
            if (error instanceof ApiError) {
                error.headers.ETag = `"${crypto.createHash('sha1').update(JSON.stringify(error.body)).digest('base64url')}"`;
            }
            throw error;
        }
        next();
    };
    const getFile = (req: Request) => {
        const file = getFileOrThrow(req, VERSION);
        // Reading the content was not tested with If-Match
        if (req.query.alt !== 'media') checkPreconditions(req, VERSION, file);
        return file;
    };
    const send = (req: Request, res: Response, file: DriveFile) => sendFile(req, res, VERSION, file, config.apiEndpoint);
    const sendList = (req: Request, res: Response, kind: ResourceKind, body: Record<string, unknown>) => sendResource(req, res, VERSION, kind, {
        etag: `"${Buffer.from(String(Math.random())).toString('base64url')}"`,
        selfLink: baseUrl(req) + req.originalUrl,
        ...body
    });

    app.post('/drive/v2/files', validate('file'), (req, res) => {
        const metadata = parseCreateMetadata(parseJsonBody(req.rawBody), VERSION);
        metadata.mimeType ||= getMimeTypeByName(metadata.name);
        send(req, res, driveStore.createFile(metadata, undefined, true));
    });

    // Must come before /:fileId
    app.get('/drive/v2/files/generateIds', (req, res) => {
        const space = parseGeneratedIdsSpace(req);
        const count = parseInteger(req.query.maxResults, 'max_results') ?? 10;
        sendResource(req, res, VERSION, 'other', {
            kind: 'drive#generatedIds',
            space,
            ids: driveStore.generateIds(count, space)
        });
    });

    app.delete('/drive/v2/files/trash', (req, res) => {
        driveStore.listFiles().filter(file => file.trashed).forEach(file => driveStore.deleteFile(file.id, delays));
        res.status(204).end();
    });

    app.get('/drive/v2/files/:fileId', validate('file'), (req, res) => {
        const file = getFile(req);
        if (req.query.alt === 'media') {
            sendMedia(req, res, VERSION, file);
        } else if (!sendNotModified(req, res, getEtag(file))) {
            send(req, res, file);
        }
    });

    app.get('/drive/v2/files/:fileId/export', (req, res) => {
        // Mock export: just return content. Real API validates mimeType compatibility.
        res.send(getFile(req).content);
    });

    app.post('/drive/v2/files/:fileId/watch', (req, res) => {
        const file = getFile(req);
        const body = parseJsonBody(req.rawBody);
        sendJson(res, {
            kind: 'api#channel',
            id: body.id || Math.random().toString(36).substring(7),
            resourceId: file.id,
            resourceUri: `${baseUrl(req)}/drive/v2/files/${file.id}`,
            token: body.token,
            expiration: Date.now() + 3600000 // 1 hour
        });
    });

    const update = (req: Request, res: Response) => {
        const file = getFile(req);
        const metadata = parseUpdateMetadata(req, parseJsonBody(req.rawBody), file, VERSION, false);
        const isOnlyMoved = !!(req.query.addParents || req.query.removeParents);
        // In v2, also a request without changes sets the modifiedDate
        send(req, res, driveStore.updateFile(file, metadata, { delays, touch: !isOnlyMoved && !isOnlyLabels(metadata) }));
    };
    app.put('/drive/v2/files/:fileId', validate('file'), update);
    app.patch('/drive/v2/files/:fileId', validate('file'), update);

    app.delete('/drive/v2/files/:fileId', (req, res) => {
        driveStore.deleteFile(getFile(req).id, delays);
        // The real API sends this constant value, it is the etag of an empty response
        res.setHeader('ETag', '"vyGp6PvFo4RvsFtPoIWeCReyIC8"');
        res.setHeader('Content-Type', 'text/html');
        res.status(204).end();
    });

    app.get('/drive/v2/files', validate('fileList'), (req, res) => {
        const { files, nextPageToken } = findFiles(req, VERSION, parseSpaces(req, VERSION));
        const url = baseUrl(req) + req.originalUrl;
        let nextLink: string | undefined;
        if (nextPageToken) {
            const next = new URL(url);
            next.searchParams.set('pageToken', nextPageToken);
            nextLink = next.href;
        }
        sendList(req, res, 'fileList', {
            kind: 'drive#fileList',
            incompleteSearch: false,
            nextPageToken,
            nextLink,
            items: files.map(file => toV2File(file, baseUrl(req)))
        });
    });

    app.get('/drive/v2/about', (req, res) => {
        sendList(req, res, 'other', {
            kind: 'drive#about',
            name: userV2().displayName,
            user: userV2(),
            quotaBytesTotal: '10000000000',
            quotaBytesUsed: '0',
            quotaBytesUsedAggregate: '0',
            quotaBytesUsedInTrash: '0',
            rootFolderId: driveStore.rootId
        });
    });

    app.get('/drive/v2/changes', validate('changeList'), (req, res) => {
        const result = driveStore.getChanges(
            String(req.query.pageToken || 1),
            parseInteger(req.query.maxResults, 'max_results') || 100,
            req.query.includeDeleted !== 'false',
            parseSpaces(req, VERSION)
        );
        if (!result) throw invalidParameter('pageToken');
        sendList(req, res, 'changeList', {
            kind: 'drive#changeList',
            nextPageToken: result.nextPageToken,
            newStartPageToken: result.newStartPageToken,
            largestChangeId: String(Number(driveStore.getStartPageToken()) - 1),
            items: result.changes.map(change => {
                const id = String(Date.parse(change.time));
                return {
                    kind: 'drive#change',
                    type: 'file',
                    changeType: 'file',
                    id,
                    selfLink: `${baseUrl(req)}/drive/v2/changes/${id}`,
                    fileId: change.fileId,
                    file: change.file && toV2File(change.file, baseUrl(req)),
                    deleted: change.removed,
                    modificationDate: change.time
                };
            })
        });
    });

    app.get('/drive/v2/changes/startPageToken', (req, res) => {
        sendResource(req, res, VERSION, 'other', {
            kind: 'drive#startPageToken',
            startPageToken: driveStore.getStartPageToken()
        });
    });

    app.post('/upload/drive/v2/files', validate('file'), (req, res) => handleUpload(req, res, VERSION, config.apiEndpoint));
    app.put('/upload/drive/v2/files/:fileId', validate('file'), (req, res) => handleUpload(req, res, VERSION, config.apiEndpoint));

    app.post('/drive/v2/files/:fileId/trash', (req, res) => {
        throwIfAppDataFolder(req);
        send(req, res, driveStore.updateFile(getFile(req), { trashed: true }, { delays }));
    });

    app.post('/drive/v2/files/:fileId/untrash', (req, res) => {
        throwIfAppDataFolder(req);
        send(req, res, driveStore.updateFile(getFile(req), { trashed: false }, { delays }));
    });

    app.post('/drive/v2/files/:fileId/touch', (req, res) => {
        throwIfAppDataFolder(req);
        send(req, res, driveStore.updateFile(getFile(req), {}, { touch: true }));
    });

    app.post('/drive/v2/files/:fileId/copy', validate('file'), (req, res) => {
        const file = getFileOrThrow(req, VERSION);
        // Without parents, the copy is in the folder of the file
        const metadata = parseCreateMetadata(parseJsonBody(req.rawBody), VERSION, false);
        checkCreateInSpace(driveStore.getSpaceOfFolder((metadata.parents || file.parents)[0] || driveStore.rootId), VERSION);
        send(req, res, driveStore.createFile({
            // Without a title, the copy has the same name
            name: file.name,
            parents: file.parents,
            mimeType: file.mimeType,
            other: file.other,
            ...Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined))
        }, file.content));
    });

    const getParent = (req: Request) => {
        const file = getFileOrThrow(req, VERSION);
        const parentId = driveStore.resolveId(String(req.params.parentId));
        if (!file.parents.includes(parentId)) {
            throw new ApiError(404, `${parentId} is not a parent of ${file.id}`, 'notFound', { location: 'parent', locationType: 'other' });
        }
        return { file, parentId };
    };

    app.get('/drive/v2/files/:fileId/parents', (req, res) => {
        const file = getFileOrThrow(req, VERSION);
        sendList(req, res, 'other', {
            kind: 'drive#parentList',
            items: file.parents.map(parentId => toV2ParentReference(file.id, parentId, baseUrl(req)))
        });
    });

    app.get('/drive/v2/files/:fileId/parents/:parentId', (req, res) => {
        const { file, parentId } = getParent(req);
        sendResource(req, res, VERSION, 'other', toV2ParentReference(file.id, parentId, baseUrl(req)));
    });

    // Files have only one parent, so this moves the file
    app.post('/drive/v2/files/:fileId/parents', (req, res) => {
        const file = getFileOrThrow(req, VERSION);
        const { parents } = parseUpdateMetadata(req, { parents: [parseJsonBody(req.rawBody)] }, file, VERSION, false);
        driveStore.updateFile(file, { parents });
        sendResource(req, res, VERSION, 'other', toV2ParentReference(file.id, parents![0], baseUrl(req)));
    });

    app.delete('/drive/v2/files/:fileId/parents/:parentId', (req, res) => {
        const { file } = getParent(req);
        // Without parents, the file is moved to the root folder, which is in another space
        if (file.space !== 'drive') throw notSupportedForAppDataContentsV2();
        driveStore.updateFile(file, { parents: [driveStore.rootId] });
        res.status(204).end();
    });

    // Revisions are mocked, there is only the current one
    const toRevision = (file: DriveFile, id: string, req: Request) => ({
        kind: 'drive#revision',
        etag: getEtag(file),
        id,
        selfLink: `${baseUrl(req)}/drive/v2/files/${file.id}/revisions/${id}`,
        mimeType: file.mimeType,
        modifiedDate: file.modifiedTime,
        published: false,
        pinned: false,
        fileSize: String(file.content.length),
        lastModifyingUser: userV2()
    });

    app.get('/drive/v2/files/:fileId/revisions', (req, res) => {
        const file = getFileOrThrow(req, VERSION);
        sendList(req, res, 'other', { kind: 'drive#revisionList', items: [toRevision(file, file.headRevisionId, req)] });
    });

    app.get('/drive/v2/files/:fileId/revisions/:revisionId', (req, res) => {
        const file = getFileOrThrow(req, VERSION);
        const id = String(req.params.revisionId);
        if (id !== 'head' && id !== '1' && id !== file.headRevisionId) {
            throw new ApiError(404, 'Revision not found', 'notFound');
        }
        sendResource(req, res, VERSION, 'other', toRevision(file, id, req));
    });

    return app;
};

/** Starring and trashing with v2 does also not change the modifiedDate */
function isOnlyLabels(metadata: FileMetadata): boolean {
    const { starred, trashed, ...rest } = metadata;
    return (starred !== undefined || trashed !== undefined) && Object.values(rest).every(value => value === undefined);
}
