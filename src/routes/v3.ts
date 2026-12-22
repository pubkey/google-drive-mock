import express, { Request } from 'express';
import { ApiError, ApiVersion, invalidParameter, requiredParameter } from '../errors';
import { ResourceKind, sendResource, validateFields } from '../fields';
import { findFiles, parseInteger } from '../list';
import { parseCreateMetadata, getMimeTypeByName, parseJsonBody, parseUpdateMetadata } from '../metadata';
import { getFileOrThrow, parseGeneratedIdsSpace, parseSpaces, propagationDelays } from './common';
import { toV3File, userV3 } from '../resources';
import { driveStore } from '../store';
import { AppConfig } from '../types';
import { checkCreateInSpace } from '../scopes';
import { handleUpload, sendFile, sendMedia } from '../uploads';

const VERSION: ApiVersion = 'v3';

export const createV3Router = (config: AppConfig) => {
    const app = express.Router();
    const delays = propagationDelays(config);
    const getFile = (req: Request) => getFileOrThrow(req, VERSION);
    const validate = (kind: ResourceKind): express.RequestHandler => (req, res, next) => {
        validateFields(req, VERSION, kind);
        next();
    };

    app.get('/drive/v3/about', (req, res) => {
        if (!req.query.fields) {
            throw requiredParameter('fields', "The 'fields' parameter is required for this method.");
        }
        sendResource(req, res, VERSION, 'other', {
            kind: 'drive#about',
            user: userV3(),
            storageQuota: { limit: '10000000000', usage: '0', usageInDrive: '0', usageInDriveTrash: '0' }
        });
    });

    app.get('/drive/v3/files', validate('fileList'), (req, res) => {
        const { files, nextPageToken } = findFiles(req, VERSION, parseSpaces(req, VERSION));
        sendResource(req, res, VERSION, 'fileList', {
            kind: 'drive#fileList',
            incompleteSearch: false,
            files: files.map(toV3File),
            nextPageToken
        });
    });

    app.post('/drive/v3/files', validate('file'), (req, res) => {
        const metadata = parseCreateMetadata(parseJsonBody(req.rawBody), VERSION);
        metadata.mimeType ||= getMimeTypeByName(metadata.name);
        sendFile(req, res, VERSION, driveStore.createFile(metadata));
    });

    // Must come before /:fileId
    app.get('/drive/v3/files/generateIds', (req, res) => {
        const space = parseGeneratedIdsSpace(req);
        const count = parseInteger(req.query.count, 'count') ?? 10;
        sendResource(req, res, VERSION, 'other', {
            kind: 'drive#generatedIds',
            space,
            ids: driveStore.generateIds(count, space)
        });
    });

    app.get(['/drive/v3/files/:fileId', '/download/drive/v3/files/:fileId'], validate('file'), (req, res) => {
        const file = getFile(req);
        if (req.query.alt === 'media') {
            sendMedia(req, res, VERSION, file);
        } else {
            sendFile(req, res, VERSION, file);
        }
    });

    app.patch('/drive/v3/files/:fileId', validate('file'), (req, res) => {
        const file = getFile(req);
        const metadata = parseUpdateMetadata(req, parseJsonBody(req.rawBody), file, VERSION, false);
        sendFile(req, res, VERSION, driveStore.updateFile(file, metadata, { delays }));
    });

    app.delete('/drive/v3/files/:fileId', (req, res) => {
        driveStore.deleteFile(getFile(req).id, delays);
        res.setHeader('Content-Type', 'text/html');
        res.status(204).end();
    });

    app.post('/drive/v3/files/:fileId/copy', validate('file'), (req, res) => {
        const file = getFile(req);
        if (driveStore.isAppDataFolder(file.id)) {
            throw new ApiError(403, 'This file cannot be copied by the user.', 'cannotCopyFile');
        }
        // Without parents, the copy is in the folder of the file
        const metadata = parseCreateMetadata(parseJsonBody(req.rawBody), VERSION, false);
        checkCreateInSpace(driveStore.getSpaceOfFolder((metadata.parents || file.parents)[0] || driveStore.rootId), VERSION);
        sendFile(req, res, VERSION, driveStore.createFile({
            name: file.name,
            parents: file.parents,
            mimeType: file.mimeType,
            other: file.other,
            ...Object.fromEntries(Object.entries(metadata).filter(([, value]) => value !== undefined))
        }, file.content));
    });

    app.get('/drive/v3/changes/startPageToken', (req, res) => {
        sendResource(req, res, VERSION, 'other', {
            kind: 'drive#startPageToken',
            startPageToken: driveStore.getStartPageToken()
        });
    });

    app.get('/drive/v3/changes', validate('changeList'), (req, res) => {
        if (!req.query.pageToken) {
            // In v3 the gateway checks this, so there are no caching headers
            throw new ApiError(400, 'Required parameter: pageToken', 'required', { location: 'pageToken', locationType: 'parameter', cache: 'none' });
        }
        const result = driveStore.getChanges(
            String(req.query.pageToken),
            parseInteger(req.query.pageSize, 'page_size') || 100,
            req.query.includeRemoved !== 'false',
            parseSpaces(req, VERSION)
        );
        if (!result) throw invalidParameter('pageToken');
        sendResource(req, res, VERSION, 'changeList', {
            kind: 'drive#changeList',
            nextPageToken: result.nextPageToken,
            newStartPageToken: result.newStartPageToken,
            changes: result.changes.map(change => ({
                kind: 'drive#change',
                type: 'file',
                changeType: 'file',
                time: change.time,
                removed: change.removed,
                fileId: change.fileId,
                file: change.file && toV3File(change.file)
            }))
        });
    });

    app.post('/upload/drive/v3/files', validate('file'), (req, res) => handleUpload(req, res, VERSION, config.apiEndpoint));
    app.patch('/upload/drive/v3/files/:fileId', validate('file'), (req, res) => handleUpload(req, res, VERSION, config.apiEndpoint));

    return app;
};

