import { describe, expect, beforeAll, afterAll } from 'vitest';
import { it, getTestConfig, TestConfig } from './config';

/**
 * The appDataFolder space. Every expectation in this file was measured on the real
 * Google Drive API on 2026-12-22 with scripts/compare-real-api.mjs (section appdata),
 * with a token that has the scopes drive.file and drive.appdata.
 * All tests must pass on the mock and on the real API, in Node.js and in the browser.
 *
 * Never send a response that contains the ID of the appDataFolder itself as a created file:
 * config.ts deletes all IDs of created files after each test.
 */
describe('appDataFolder', () => {
    let config: TestConfig;
    const FOLDER = 'application/vnd.google-apps.folder';
    const LONG = 60000;
    const random = () => 'appdata-' + Math.random().toString(36).substring(2);
    const NOT_SUPPORTED = 'Method not supported for files within the Application Data folder.';
    const NOT_SUPPORTED_V2 = 'Method not supported for appdata contents';
    const SCOPES_OF_SPACES = 'The granted scopes do not give access to all of the requested spaces.';
    let appDataId: string;

    beforeAll(async () => {
        config = await getTestConfig();
        appDataId = (await call('GET', '/drive/v3/files/appDataFolder?fields=id')).json.id;
    });
    afterAll(() => {
        if (config) config.stop();
    });

    type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
    interface Result { status: number, headers: Headers, text: string, json: Json }

    async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
        const isRaw = body === undefined || typeof body === 'string';
        const res = await fetch(path.startsWith('http') ? path : config.baseUrl + path, {
            method,
            cache: 'no-store',
            headers: {
                ...(headers.Authorization === '' ? {} : { Authorization: `Bearer ${config.token}` }),
                ...(isRaw ? {} : { 'Content-Type': 'application/json' }),
                ...Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== ''))
            },
            body: (isRaw ? body : JSON.stringify(body)) as BodyInit
        });
        const text = await res.text();
        let json: Json;
        try {
            json = JSON.parse(text);
        } catch { /* no json */ }
        return { status: res.status, headers: res.headers, text, json };
    }

    function expectError(res: Result, status: number, reason: string, message?: string, location?: string) {
        expect(res.status).toBe(status);
        expect(res.json.error.errors[0].reason).toBe(reason);
        if (message) expect(res.json.error.message).toBe(message);
        expect(res.json.error.errors[0].location).toBe(location);
    }

    async function create(metadata: Record<string, unknown> = {}): Promise<string> {
        const res = await call('POST', '/drive/v3/files?fields=id', { name: random(), parents: ['appDataFolder'], ...metadata });
        expect(res.status).toBe(200);
        return res.json.id;
    }
    const createFolder = (parent = 'appDataFolder') => create({ mimeType: FOLDER, parents: [parent] });
    const createInDrive = (metadata: Record<string, unknown> = {}) => create({ parents: [config.testFolderId], ...metadata });
    const get = async (id: string, fields = 'parents,spaces') => (await call('GET', `/drive/v3/files/${id}?fields=${fields}`)).json;
    const list = (q: string, params = '', version = 'v3') =>
        call('GET', `/drive/${version}/files?q=${encodeURIComponent(q)}${params}&${version === 'v2' ? 'maxResults' : 'pageSize'}=1000`);
    const ids = (res: Result) => {
        expect(res.status).toBe(200);
        return (res.json.files || res.json.items).map((f: Json) => f.id);
    };

    describe('the folder and its alias', () => {
        it('GET of the alias returns the folder', async () => {
            const res = await call('GET', '/drive/v3/files/appDataFolder');
            expect(res.status).toBe(200);
            expect(res.json).toEqual({ kind: 'drive#file', id: appDataId, name: 'App Data', mimeType: FOLDER });
            expect(appDataId).toMatch(/^1[A-Za-z0-9_-]{28}$/);

            const all = await call('GET', '/drive/v3/files/appDataFolder?fields=*');
            expect(all.json.spaces).toEqual(['appDataFolder']);
            expect(all.json.parents).toBeUndefined();
            expect(all.json.trashed).toBe(false);

            const byId = await call('GET', `/drive/v3/files/${appDataId}?fields=id,name,spaces`);
            expect(byId.json).toEqual({ id: appDataId, name: 'App Data', spaces: ['appDataFolder'] });
        }, LONG);

        it('GET of the alias in v2', async () => {
            const res = await call('GET', '/drive/v2/files/appDataFolder?fields=id,title,mimeType,parents,spaces,appDataContents');
            expect(res.status).toBe(200);
            expect(res.json).toEqual({
                id: appDataId, title: 'App Data', mimeType: FOLDER, parents: [], spaces: ['appDataFolder'], appDataContents: true
            });
            const parents = await call('GET', '/drive/v2/files/appDataFolder/parents');
            expect(parents.status).toBe(200);
            expect(parents.json.items).toEqual([]);
        }, LONG);

        it('the alias is case sensitive', async () => {
            const res = await call('GET', '/drive/v3/files/appdatafolder');
            expectError(res, 404, 'notFound', 'File not found: appdatafolder.', 'fileId');
            const created = await call('POST', '/drive/v3/files', { name: random(), parents: ['appdatafolder'] });
            expectError(created, 404, 'notFound', 'File not found: appdatafolder.', 'fileId');
            expectError(await list("'appdatafolder' in parents", '&spaces=appDataFolder'), 404, 'notFound', 'File not found: .', 'fileId');
            expectError(await list("'appdatafolder' in parents", '&spaces=appDataFolder', 'v2'), 404, 'notFound', 'File not found: ', 'file');
        }, LONG);

        it('the folder can not be downloaded or changed', async () => {
            const media = await call('GET', '/drive/v3/files/appDataFolder?alt=media');
            expectError(media, 403, 'fileNotDownloadable', undefined, 'alt');
            expectError(await call('PATCH', '/drive/v3/files/appDataFolder?fields=id', {}), 403, 'fileNeverWritable', 'This file is never writable.');
            expectError(await call('PATCH', `/drive/v3/files/${appDataId}?fields=id`, {}), 403, 'fileNeverWritable', 'This file is never writable.');
            expectError(await call('PATCH', '/drive/v2/files/appDataFolder?fields=id', {}), 403, 'forbidden', 'File not mutable', 'file.immutable');
            expectError(await call('PUT', '/drive/v2/files/appDataFolder?fields=id', {}), 403, 'forbidden', 'File not mutable', 'file.immutable');
        }, LONG);

        it('the folder can not be deleted, trashed, uploaded to or copied', async () => {
            const NEVER = 'This file is never writable.';
            expectError(await call('DELETE', '/drive/v3/files/appDataFolder'), 403, 'fileNeverWritable', NEVER);
            expectError(await call('DELETE', `/drive/v3/files/${appDataId}`), 403, 'fileNeverWritable', NEVER);
            expectError(await call('DELETE', '/drive/v2/files/appDataFolder'), 403, 'forbidden', 'File not mutable', 'file.immutable');
            expectError(await call('PATCH', '/drive/v3/files/appDataFolder?fields=id', { trashed: true }), 403, 'fileNeverWritable', NEVER);
            for (const action of ['trash', 'untrash', 'touch']) {
                expectError(await call('POST', `/drive/v2/files/appDataFolder/${action}?fields=id`), 403, 'forbidden', 'File not mutable', 'file.immutable');
            }
            const text = { 'Content-Type': 'text/plain' };
            expectError(await call('PATCH', '/upload/drive/v3/files/appDataFolder?uploadType=media&fields=id', 'abc', text), 403, 'fileNeverWritable', NEVER);
            expectError(await call('PUT', '/upload/drive/v2/files/appDataFolder?uploadType=media&fields=id', 'abc', text), 403, 'forbidden', 'File not mutable', 'file.immutable');
            const multipart = '--b\r\nContent-Type: application/json\r\n\r\n{}\r\n--b\r\nContent-Type: text/plain\r\n\r\nabc\r\n--b--';
            expectError(await call('PATCH', '/upload/drive/v3/files/appDataFolder?uploadType=multipart&fields=id', multipart, {
                'Content-Type': 'multipart/related; boundary=b'
            }), 403, 'fileNeverWritable', NEVER);
            expectError(await call('POST', '/drive/v3/files/appDataFolder/copy?fields=id', {}), 403, 'cannotCopyFile', 'This file cannot be copied by the user.');
            expect((await call('GET', '/drive/v3/files/appDataFolder?fields=id,trashed')).json).toEqual({ id: appDataId, trashed: false });
        }, LONG);

        it('the folder itself is not listed', async () => {
            expect(ids(await call('GET', '/drive/v3/files?spaces=appDataFolder&pageSize=1000&fields=files(id)'))).not.toContain(appDataId);
            expect(ids(await call('GET', `/drive/v3/files?spaces=appDataFolder&pageSize=1000&q=${encodeURIComponent(`mimeType = '${FOLDER}'`)}`)))
                .not.toContain(appDataId);
            expect(ids(await call('GET', '/drive/v2/files?maxResults=1000&fields=items(id)'))).not.toContain(appDataId);
        }, LONG);
    });

    describe('creating files', () => {
        const FIELDS_V3 = 'fields=id,parents,spaces';
        const FIELDS_V2 = 'fields=id,parents(id,isRoot),spaces,appDataContents';
        const expectV3 = (res: Result, parent = appDataId) => {
            expect(res.status).toBe(200);
            expect(res.json).toEqual({ id: expect.any(String), parents: [parent], spaces: ['appDataFolder'] });
            // Files in the appDataFolder have longer IDs
            expect(res.json.id).toMatch(/^1[A-Za-z0-9_-]{50}$/);
        };
        const expectV2 = (res: Result, parent = appDataId) => {
            expect(res.status).toBe(200);
            expect(res.json).toEqual({
                id: expect.any(String), parents: [{ id: parent, isRoot: false }], spaces: ['appDataFolder'], appDataContents: true
            });
        };
        const multipart = (metadata: Record<string, unknown>) => [
            '--b1', 'Content-Type: application/json; charset=UTF-8', '', JSON.stringify(metadata),
            '--b1', 'Content-Type: application/json', '', '{"a":1}', '--b1--'
        ].join('\r\n');
        async function resumable(version: string, metadata: Record<string, unknown>, fields: string) {
            const start = await call('POST', `/upload/drive/${version}/files?uploadType=resumable&${fields}`, metadata, { 'X-Upload-Content-Type': 'text/plain' });
            expect(start.status).toBe(200);
            return call('PUT', start.headers.get('location')!, 'hello', { Authorization: '', 'Content-Type': 'text/plain' });
        }

        it('with the alias as parent in v3', async () => {
            expectV3(await call('POST', `/drive/v3/files?${FIELDS_V3}`, { name: random(), parents: ['appDataFolder'] }));
            expectV3(await call('POST', `/upload/drive/v3/files?uploadType=multipart&${FIELDS_V3}`,
                multipart({ name: random(), parents: ['appDataFolder'] }), { 'Content-Type': 'multipart/related; boundary=b1' }));
            expectV3(await resumable('v3', { name: random(), parents: ['appDataFolder'] }, FIELDS_V3));
        }, LONG);

        it('with the alias as parent in v2', async () => {
            expectV2(await call('POST', `/drive/v2/files?${FIELDS_V2}`, { title: random(), parents: [{ id: 'appDataFolder' }] }));
            expectV2(await call('POST', `/upload/drive/v2/files?uploadType=multipart&${FIELDS_V2}`,
                multipart({ title: random(), parents: [{ id: 'appDataFolder' }] }), { 'Content-Type': 'multipart/related; boundary=b1' }));
            expectV2(await resumable('v2', { title: random(), parents: [{ id: 'appDataFolder' }] }, FIELDS_V2));
        }, LONG);

        it('with the real ID and in sub folders', async () => {
            expectV3(await call('POST', `/drive/v3/files?${FIELDS_V3}`, { name: random(), parents: [appDataId] }));
            expectV2(await call('POST', `/drive/v2/files?${FIELDS_V2}`, { title: random(), parents: [{ id: appDataId }] }));
            const sub = await createFolder();
            expect(await get(sub)).toEqual({ parents: [appDataId], spaces: ['appDataFolder'] });
            expectV3(await call('POST', `/drive/v3/files?${FIELDS_V3}`, { name: random(), parents: [sub] }), sub);
            expectV3(await call('POST', `/drive/v3/files?${FIELDS_V3}`, { name: random(), parents: [sub], mimeType: FOLDER }), sub);
            expectV2(await call('POST', `/drive/v2/files?${FIELDS_V2}`, { title: random(), parents: [{ id: sub }] }), sub);
        }, LONG);

        it('files of the drive space have the space drive', async () => {
            const res = await call('POST', `/drive/v3/files?${FIELDS_V3}`, { name: random(), parents: [config.testFolderId] });
            expect(res.json.spaces).toEqual(['drive']);
            const v2 = await call('GET', `/drive/v2/files/${res.json.id}?fields=spaces,appDataContents`);
            expect(v2.json).toEqual({ spaces: ['drive'], appDataContents: false });
        }, LONG);

        it('a file can not have parents in both spaces', async () => {
            const sub = await createFolder();
            for (const parents of [['appDataFolder', config.testFolderId], [config.testFolderId, 'appDataFolder'], [sub, config.testFolderId]]) {
                const res = await call('POST', '/drive/v3/files', { name: random(), parents });
                expectError(res, 403, 'notSupportedForAppDataFolderFiles', NOT_SUPPORTED);
            }
        }, LONG);

        it('generated IDs can only be used in their space', async () => {
            const generated = await call('GET', '/drive/v3/files/generateIds?count=3&space=appDataFolder');
            expect(generated.status).toBe(200);
            expect(generated.json.space).toBe('appDataFolder');
            expect(generated.json.ids.map((id: string) => id.length)).toEqual([33, 33, 33]);
            const v2 = await call('GET', '/drive/v2/files/generateIds?maxResults=1&space=appDataFolder&fields=kind,space');
            expect(v2.json).toEqual({ kind: 'drive#generatedIds', space: 'appDataFolder' });
            expectError(await call('GET', '/drive/v3/files/generateIds?count=1&space=foo'), 400, 'invalid', 'Invalid Value', 'space');
            const driveIds = await call('GET', '/drive/v3/files/generateIds?count=1');
            expect(driveIds.json.space).toBe('drive');

            const [appDataFileId, otherId] = generated.json.ids;
            const res = await call('POST', '/drive/v3/files?fields=id,spaces', { id: appDataFileId, name: random(), parents: ['appDataFolder'] });
            expect(res.json).toEqual({ id: appDataFileId, spaces: ['appDataFolder'] });
            const inDrive = await call('POST', '/drive/v3/files', { id: otherId, name: random(), parents: [config.testFolderId] });
            expectError(inDrive, 403, 'notSupportedForAppDataFolderFiles', NOT_SUPPORTED);
            const driveIdInAppData = await call('POST', '/drive/v3/files', { id: driveIds.json.ids[0], name: random(), parents: ['appDataFolder'] });
            expectError(driveIdInAppData, 403, 'notSupportedForAppDataFolderFiles', NOT_SUPPORTED);
        }, LONG);
    });

    describe('listing', () => {
        it('v3 uses only the drive space by default', async () => {
            const name = random();
            const file = await create({ name });
            const sub = await createFolder();
            const deep = await create({ parents: [sub] });
            const driveFile = await createInDrive();

            const inAlias = "'appDataFolder' in parents";
            expect(ids(await list(inAlias, '&spaces=appDataFolder'))).toEqual(expect.arrayContaining([file, sub]));
            expect(ids(await list(inAlias, '&spaces=appDataFolder'))).not.toContain(deep);
            expect(ids(await list(`'${appDataId}' in parents`, '&spaces=appDataFolder'))).toEqual(expect.arrayContaining([file, sub]));
            expect(ids(await list(`${inAlias} and trashed = false`, '&spaces=appDataFolder'))).toContain(file);
            for (const params of ['', '&spaces=drive', '&spaces=']) {
                expect(ids(await list(inAlias, params))).toEqual([]);
                expect(ids(await list(`'${sub}' in parents`, params))).toEqual([]);
                expect(ids(await list(`name = '${name}'`, params))).toEqual([]);
            }
            for (const spaces of ['drive,appDataFolder', 'appDataFolder,drive']) {
                expect(ids(await list(`${inAlias} or '${config.testFolderId}' in parents`, `&spaces=${spaces}`)))
                    .toEqual(expect.arrayContaining([file, sub, driveFile]));
            }
            expect(ids(await list(`name = '${name}'`, '&spaces=appDataFolder'))).toEqual([file]);
            expect(ids(await list(`'${sub}' in parents`, '&spaces=appDataFolder'))).toEqual([deep]);
            expect(ids(await list(`'${config.testFolderId}' in parents`, '&spaces=appDataFolder'))).toEqual([]);
            expect(ids(await list("'root' in parents", '&spaces=appDataFolder'))).toEqual([]);
            const notInAlias = ids(await list(`not ${inAlias}`, '&spaces=appDataFolder'));
            expect(notInAlias).toContain(deep);
            expect(notInAlias).not.toContain(file);
            const folders = ids(await list(`mimeType = '${FOLDER}' and ${inAlias}`, '&spaces=appDataFolder'));
            expect(folders).toContain(sub);
            expect(folders).not.toContain(file);
        }, LONG);

        it('v3 lists all files of the space without q', async () => {
            const sub = await createFolder();
            const deep = await create({ parents: [sub] });
            const driveFile = await createInDrive();
            const all = ids(await call('GET', '/drive/v3/files?spaces=appDataFolder&pageSize=1000'));
            expect(all).toEqual(expect.arrayContaining([sub, deep]));
            expect(all).not.toContain(driveFile);
            const page = await call('GET', '/drive/v3/files?spaces=appDataFolder&pageSize=1');
            expect(page.json.files.length).toBe(1);
            const next = await call('GET', `/drive/v3/files?spaces=appDataFolder&pageSize=1&pageToken=${encodeURIComponent(page.json.nextPageToken)}`);
            expect(next.status).toBe(200);
        }, LONG);

        it('v2 uses all spaces by default', async () => {
            const file = await create();
            const sub = await createFolder();
            const deep = await create({ parents: [sub] });
            const inAlias = "'appDataFolder' in parents";
            for (const params of ['', '&spaces=', '&spaces=appDataFolder', '&spaces=drive,appDataFolder']) {
                expect(ids(await list(inAlias, params, 'v2'))).toEqual(expect.arrayContaining([file, sub]));
                expect(ids(await list(`'${appDataId}' in parents`, params, 'v2'))).toEqual(expect.arrayContaining([file, sub]));
                expect(ids(await list(`'${sub}' in parents`, params, 'v2'))).toEqual([deep]);
            }
            expect(ids(await list(inAlias, '&spaces=drive', 'v2'))).toEqual([]);
            expect(ids(await list(`'${sub}' in parents`, '&spaces=drive', 'v2'))).toEqual([]);
            expect(ids(await list(`'${config.testFolderId}' in parents`, '&spaces=appDataFolder', 'v2'))).toEqual([]);
            const notInAlias = ids(await list(`not ${inAlias}`, '&spaces=appDataFolder', 'v2'));
            expect(notInAlias).toContain(deep);
            expect(notInAlias).not.toContain(file);
        }, LONG);

        it('errors of the spaces parameter', async () => {
            for (const version of ['v3', 'v2']) {
                for (const spaces of ['appdatafolder', 'foo', 'drive,foo']) {
                    expectError(await list("'appDataFolder' in parents", `&spaces=${spaces}`, version), 400, 'invalid', 'Invalid Value', 'space');
                }
            }
            expectError(await call('GET', '/drive/v3/files?spaces=photos'), 403, 'insufficientScopes', SCOPES_OF_SPACES, 'spaces');
            expectError(await call('GET', '/drive/v2/files?spaces=photos'), 403, 'forbidden', SCOPES_OF_SPACES, 'spaces');
        }, LONG);
    });

    describe('writing', () => {
        it('files in the appDataFolder are written like other files', async () => {
            const id = await create({ name: random() + '.json' });
            const renamed = await call('PATCH', `/drive/v3/files/${id}?fields=name,parents,spaces`, { name: 'renamed.json' });
            expect(renamed.json).toEqual({ name: 'renamed.json', parents: [appDataId], spaces: ['appDataFolder'] });

            const upload = await call('PATCH', `/upload/drive/v3/files/${id}?uploadType=media&fields=size,spaces`, '{"x":1}', { 'Content-Type': 'application/json' });
            expect(upload.json).toEqual({ size: '7', spaces: ['appDataFolder'] });
            expect((await call('GET', `/drive/v3/files/${id}?alt=media`)).text).toBe('{"x":1}');
            expect((await call('GET', `/drive/v2/files/${id}?alt=media`)).text).toBe('{"x":1}');

            const etag = (await call('GET', `/drive/v2/files/${id}?fields=etag`)).json.etag;
            const changed = await call('PUT', `/upload/drive/v2/files/${id}?uploadType=media&fields=etag`, 'abc', { 'Content-Type': 'text/plain', 'If-Match': etag });
            expect(changed.status).toBe(200);
            expectError(await call('PATCH', `/drive/v2/files/${id}?fields=title`, { title: 'x' }, { 'If-Match': etag }), 412, 'conditionNotMet', undefined, 'If-Match');
            const current = await call('PATCH', `/drive/v2/files/${id}?fields=title,parents(id),spaces`, { title: 'x' }, { 'If-Match': changed.json.etag });
            expect(current.json).toEqual({ title: 'x', parents: [{ id: appDataId }], spaces: ['appDataFolder'] });

            const trashed = await call('PATCH', `/drive/v3/files/${id}?fields=trashed,parents,spaces`, { trashed: true });
            expect(trashed.json).toEqual({ trashed: true, parents: [appDataId], spaces: ['appDataFolder'] });
            expect(ids(await list("'appDataFolder' in parents and trashed = true", '&spaces=appDataFolder'))).toContain(id);
            expect(ids(await list("'appDataFolder' in parents and trashed = false", '&spaces=appDataFolder'))).not.toContain(id);
            expect((await call('POST', `/drive/v2/files/${id}/untrash?fields=labels/trashed`)).json).toEqual({ labels: { trashed: false } });
        }, LONG);

        it('files can be moved inside of the appDataFolder', async () => {
            const id = await create();
            const sub = await createFolder();
            const moved = await call('PATCH', `/drive/v3/files/${id}?addParents=${sub}&removeParents=appDataFolder&fields=parents,spaces`, {});
            expect(moved.json).toEqual({ parents: [sub], spaces: ['appDataFolder'] });
            const back = await call('PATCH', `/drive/v3/files/${id}?addParents=appDataFolder&removeParents=${sub}&fields=parents,spaces`, {});
            expect(back.json).toEqual({ parents: [appDataId], spaces: ['appDataFolder'] });
            const v2 = await call('PATCH', `/drive/v2/files/${id}?fields=parents(id)`, { parents: [{ id: sub }] });
            expect(v2.json).toEqual({ parents: [{ id: sub }] });
            const v2Back = await call('PATCH', `/drive/v2/files/${id}?fields=parents(id)`, { parents: [{ id: 'appDataFolder' }] });
            expect(v2Back.json).toEqual({ parents: [{ id: appDataId }] });
            const parent = await call('GET', `/drive/v2/files/${id}/parents/appDataFolder`);
            expect(parent.json).toEqual(expect.objectContaining({ id: appDataId, isRoot: false }));
        }, LONG);

        it('files can not be moved between the spaces', async () => {
            const file = await create();
            const sub = await createFolder();
            const driveFile = await createInDrive();
            const driveFolder = await createInDrive({ mimeType: FOLDER });
            const v3Moves = [
                `${driveFile}?addParents=appDataFolder&removeParents=${config.testFolderId}`,
                `${driveFile}?addParents=appDataFolder`,
                `${file}?addParents=${config.testFolderId}&removeParents=appDataFolder`,
                `${file}?removeParents=appDataFolder`,
                `${sub}?addParents=${driveFolder}&removeParents=appDataFolder`,
                `${driveFolder}?addParents=${sub}&removeParents=${config.testFolderId}`
            ];
            for (const move of v3Moves) {
                expectError(await call('PATCH', `/drive/v3/files/${move}`, {}), 403, 'notSupportedForAppDataFolderFiles', NOT_SUPPORTED);
            }
            const v2Moves = [
                call('PATCH', `/drive/v2/files/${driveFile}`, { parents: [{ id: 'appDataFolder' }] }),
                call('PATCH', `/drive/v2/files/${file}`, { parents: [{ id: config.testFolderId }] }),
                call('POST', `/drive/v2/files/${driveFile}/parents?fields=id`, { id: 'appDataFolder' }),
                call('DELETE', `/drive/v2/files/${file}/parents/appDataFolder`),
                call('PATCH', `/drive/v2/files/${driveFile}?addParents=appDataFolder&removeParents=${config.testFolderId}&fields=id`, {}),
                call('PATCH', `/drive/v2/files/${file}?addParents=${config.testFolderId}&removeParents=appDataFolder&fields=id`, {}),
                call('PATCH', `/drive/v2/files/${file}?removeParents=appDataFolder&fields=id`, {})
            ];
            for (const res of await Promise.all(v2Moves)) {
                expectError(res, 403, 'forbidden', NOT_SUPPORTED_V2, 'appfolder');
            }
            expect(await get(file)).toEqual({ parents: [appDataId], spaces: ['appDataFolder'] });
            expect(await get(sub)).toEqual({ parents: [appDataId], spaces: ['appDataFolder'] });
            expect(await get(driveFile)).toEqual({ parents: [config.testFolderId], spaces: ['drive'] });
            expect(await get(driveFolder)).toEqual({ parents: [config.testFolderId], spaces: ['drive'] });
        }, LONG);

        it('copies are in the space of their parent', async () => {
            const file = await create();
            const driveFile = await createInDrive();
            const copy = await call('POST', `/drive/v3/files/${file}/copy?fields=id,parents,spaces`, {});
            expect(copy.json).toEqual({ id: expect.any(String), parents: [appDataId], spaces: ['appDataFolder'] });
            const v2Copy = await call('POST', `/drive/v2/files/${file}/copy?fields=id,parents(id),spaces,appDataContents`, {});
            expect(v2Copy.json).toEqual({ id: expect.any(String), parents: [{ id: appDataId }], spaces: ['appDataFolder'], appDataContents: true });
            const toDrive = await call('POST', `/drive/v3/files/${file}/copy?fields=id,parents,spaces`, { parents: [config.testFolderId] });
            expect(toDrive.json).toEqual({ id: expect.any(String), parents: [config.testFolderId], spaces: ['drive'] });
            const fromDrive = await call('POST', `/drive/v3/files/${driveFile}/copy?fields=id,parents,spaces`, { parents: ['appDataFolder'] });
            expect(fromDrive.json).toEqual({ id: expect.any(String), parents: [appDataId], spaces: ['appDataFolder'] });
        }, LONG);

        it('deleting a folder deletes its files', async () => {
            const sub = await createFolder();
            const deep = await create({ parents: [sub] });
            expect((await call('DELETE', `/drive/v3/files/${sub}`)).status).toBe(204);
            // The real API deletes the files of the folder some time later
            let res = await call('GET', `/drive/v3/files/${deep}?fields=id`);
            for (let i = 0; i < 20 && res.status === 200; i++) {
                await new Promise(resolve => setTimeout(resolve, 500));
                res = await call('GET', `/drive/v3/files/${deep}?fields=id`);
            }
            expectError(res, 404, 'notFound', `File not found: ${deep}.`, 'fileId');
        }, LONG);
    });

    describe('changes', () => {
        /** The real API needs some time until a change is listed */
        async function findChanges(path: string, expected: string[]): Promise<string[]> {
            let found: string[] = [];
            for (let i = 0; i < 20; i++) {
                const res = await call('GET', path);
                expect(res.status).toBe(200);
                found = (res.json.changes || res.json.items).map((change: Json) => change.fileId);
                if (expected.every(id => found.includes(id))) break;
                await new Promise(resolve => setTimeout(resolve, 500));
            }
            return found;
        }

        it('the spaces parameter filters the changes', async () => {
            const token = (await call('GET', '/drive/v3/changes/startPageToken?spaces=appDataFolder')).json.startPageToken;
            expect(token).toEqual(expect.any(String));
            const file = await create();
            const driveFile = await createInDrive();
            const changes = (params: string, version = 'v3') =>
                `/drive/${version}/changes?pageToken=${token}&${version === 'v2' ? 'maxResults' : 'pageSize'}=1000${params}`;

            const appData = await findChanges(changes('&spaces=appDataFolder'), [file]);
            expect(appData).toContain(file);
            expect(appData).not.toContain(driveFile);
            for (const params of ['', '&spaces=drive']) {
                const drive = await findChanges(changes(params), [driveFile]);
                expect(drive).toContain(driveFile);
                expect(drive).not.toContain(file);
            }
            expect(await findChanges(changes('&spaces=drive,appDataFolder'), [file, driveFile])).toEqual(expect.arrayContaining([file, driveFile]));
            const v2 = await findChanges(changes('&spaces=appDataFolder', 'v2'), [file]);
            expect(v2).toContain(file);
            expect(v2).not.toContain(driveFile);
            expect(await findChanges(changes('', 'v2'), [file, driveFile])).toEqual(expect.arrayContaining([file, driveFile]));

            const res = await call('GET', changes('&spaces=appDataFolder&fields=changes(fileId,file(parents,spaces))'));
            expect(res.json.changes.find((change: Json) => change.fileId === file).file).toEqual({ parents: [appDataId], spaces: ['appDataFolder'] });
            expectError(await call('GET', changes('&spaces=foo')), 400, 'invalid', 'Invalid Value', 'space');
        }, LONG);
    });

    describe('batch', () => {
        const part = (request: string, headers = '', body = '') => `--b1\r\nContent-Type: application/http\r\n\r\n${request}\r\n${headers}\r\n${body}\r\n`;
        const batch = (body: string, path = '/batch/drive/v3') =>
            call('POST', path, body + '--b1--', { 'Content-Type': 'multipart/mixed; boundary=b1' });
        const bodies = (res: Result) => Array.from(res.text.matchAll(/^\{[\s\S]*?^\}/gm)).map(match => JSON.parse(match[0]));

        it('parts can use the alias', async () => {
            // Only fields without the ID of the appDataFolder, see the comment at the top
            const res = await batch(part('GET /drive/v3/files/appDataFolder?fields=name,spaces'));
            expect(bodies(res)).toEqual([{ name: 'App Data', spaces: ['appDataFolder'] }]);
            const v2 = await batch(part('GET /drive/v2/files/appDataFolder?fields=title'), '/batch/drive/v2');
            expect(bodies(v2)).toEqual([{ title: 'App Data' }]);
            const created = await batch(part('POST /drive/v3/files?fields=id,spaces', 'Content-Type: application/json\r\n',
                JSON.stringify({ name: random(), parents: ['appDataFolder'] })));
            expect(bodies(created)).toEqual([{ id: expect.any(String), spaces: ['appDataFolder'] }]);
        }, LONG);
    });
    /**
     * Needs tokens of the same OAuth client with only drive.file (GDRIVE_TOKEN_DRIVE_FILE) and with only
     * drive.appdata (GDRIVE_TOKEN_APPDATA_ONLY) for the real API. The mock has default tokens with these scopes.
     */
    const isReal = process.env.TEST_TARGET === 'real';
    const DRIVE_FILE_TOKEN = isReal ? process.env.GDRIVE_TOKEN_DRIVE_FILE : 'drive-file-token';
    const APP_DATA_TOKEN = isReal ? process.env.GDRIVE_TOKEN_APPDATA_ONLY : 'app-data-token';
    describe.skipIf(!DRIVE_FILE_TOKEN || !APP_DATA_TOKEN)('scopes', () => {
        const as = (token: string | undefined) => ({ Authorization: `Bearer ${token}` });
        const NOT_ALLOWED = 'The granted scopes do not allow use of the Application Data folder.';
        const NOT_ALLOWED_V2 = 'The current scope does not allow use of the appdata folder';
        const appIdMessage = /^The (authenticated )?user has not granted the app \d+ write access to the file /;

        it('drive.file can not use the appDataFolder', async () => {
            const token = as(DRIVE_FILE_TOKEN);
            expectError(await call('GET', '/drive/v3/files/appDataFolder', undefined, token), 403, 'insufficientScopes', NOT_ALLOWED);
            expectError(await call('GET', `/drive/v3/files/${appDataId}`, undefined, token), 403, 'insufficientScopes', NOT_ALLOWED);
            expectError(await call('GET', '/drive/v2/files/appDataFolder', undefined, token), 403, 'forbidden', NOT_ALLOWED_V2, 'scopes.appfolder');
            expectError(await call('PATCH', '/drive/v2/files/appDataFolder?fields=id', {}, token), 403, 'forbidden', 'File not mutable', 'file.immutable');
            // Only deleting does not find the folder
            expectError(await call('DELETE', '/drive/v3/files/appDataFolder', undefined, token), 404, 'notFound', `File not found: ${appDataId}.`, 'fileId');

            expectError(await call('POST', '/drive/v3/files', { name: random(), parents: ['appDataFolder'] }, token), 403, 'insufficientScopes', NOT_ALLOWED);
            expectError(await call('POST', '/drive/v2/files', { title: random(), parents: [{ id: 'appDataFolder' }] }, token),
                403, 'forbidden', NOT_ALLOWED_V2, 'scopes.appfolder');
            const driveFile = await createInDrive();
            expectError(await call('POST', `/drive/v3/files/${driveFile}/copy`, { parents: ['appDataFolder'] }, token), 403, 'insufficientScopes', NOT_ALLOWED);
            // A resumable upload checks the scopes at the end
            const start = await call('POST', '/upload/drive/v3/files?uploadType=resumable', { name: random(), parents: ['appDataFolder'] }, token);
            expect(start.status).toBe(200);
            const end = await call('PUT', start.headers.get('location')!, 'abc', { Authorization: '', 'Content-Type': 'text/plain' });
            expectError(end, 403, 'insufficientScopes', NOT_ALLOWED);

            expect((await call('GET', '/drive/v3/files/generateIds?count=1&space=appDataFolder&fields=space', undefined, token)).json).toEqual({ space: 'appDataFolder' });
            const created = await call('POST', '/drive/v3/files?fields=id,spaces', { name: random(), parents: [config.testFolderId] }, token);
            expect(created.json).toEqual({ id: expect.any(String), spaces: ['drive'] });
            expect((await call('PATCH', `/drive/v3/files/${driveFile}?fields=id`, { description: 'x' }, token)).status).toBe(200);
        }, LONG);

        it('drive.file does not find the files of the appDataFolder', async () => {
            const token = as(DRIVE_FILE_TOKEN);
            const file = await create();
            const notFound = (res: Result, version = 'v3') => version === 'v3'
                ? expectError(res, 404, 'notFound', `File not found: ${file}.`, 'fileId')
                : expectError(res, 404, 'notFound', `File not found: ${file}`, 'file');
            notFound(await call('GET', `/drive/v3/files/${file}`, undefined, token));
            notFound(await call('GET', `/drive/v3/files/${file}?alt=media`, undefined, token));
            notFound(await call('POST', `/drive/v3/files/${file}/copy`, {}, token));
            notFound(await call('GET', `/drive/v2/files/${file}`, undefined, token), 'v2');
            notFound(await call('PUT', `/upload/drive/v2/files/${file}?uploadType=media`, 'abc', { ...token, 'Content-Type': 'text/plain' }), 'v2');
            const patch = await call('PATCH', `/drive/v3/files/${file}`, { trashed: true }, token);
            expectError(patch, 403, 'appNotAuthorizedToFile', undefined, 'Authorization');
            expect(patch.json.error.message).toMatch(appIdMessage);
            const patchV2 = await call('PATCH', `/drive/v2/files/${file}`, { description: 'x' }, token);
            expectError(patchV2, 403, 'fileAccess', undefined, 'Authorization');
            expect(patchV2.json.error.message).toMatch(appIdMessage);
            notFound(await call('DELETE', `/drive/v3/files/${file}`, undefined, token));
            expect(await get(file, 'trashed')).toEqual({ trashed: false });
        }, LONG);

        it('drive.file can not list the appDataFolder', async () => {
            const token = as(DRIVE_FILE_TOKEN);
            const file = await create();
            const driveFile = await createInDrive();
            const withToken = (path: string) => call('GET', path, undefined, token);
            const inAlias = encodeURIComponent("'appDataFolder' in parents");
            for (const spaces of ['appDataFolder', 'drive,appDataFolder', 'photos']) {
                expectError(await withToken(`/drive/v3/files?spaces=${spaces}`), 403, 'insufficientScopes', SCOPES_OF_SPACES, 'spaces');
            }
            expectError(await withToken(`/drive/v2/files?spaces=appDataFolder&q=${inAlias}`), 403, 'forbidden', SCOPES_OF_SPACES, 'spaces');
            expectError(await withToken('/drive/v3/files?spaces=foo'), 400, 'invalid', 'Invalid Value', 'space');
            expect(ids(await withToken(`/drive/v3/files?q=${inAlias}`))).toEqual([]);
            expect(ids(await withToken(`/drive/v2/files?q=${inAlias}`))).toEqual([]);
            const inFolder = ids(await withToken(`/drive/v2/files?q=${encodeURIComponent(`'${config.testFolderId}' in parents`)}&maxResults=1000`));
            expect(inFolder).toContain(driveFile);
            expect(inFolder).not.toContain(file);

            const token2 = (await call('GET', '/drive/v3/changes/startPageToken')).json.startPageToken;
            expectError(await withToken(`/drive/v3/changes?pageToken=${token2}&spaces=appDataFolder`), 403, 'insufficientScopes', SCOPES_OF_SPACES, 'spaces');
            expectError(await withToken(`/drive/v2/changes?pageToken=${token2}&spaces=appDataFolder`), 403, 'forbidden', SCOPES_OF_SPACES, 'spaces');
            expect((await withToken(`/drive/v3/changes?pageToken=${token2}`)).status).toBe(200);
            expect((await withToken(`/drive/v2/changes?pageToken=${token2}`)).status).toBe(200);
        }, LONG);

        it('drive.appdata can only use the appDataFolder', async () => {
            const token = as(APP_DATA_TOKEN);
            expect((await call('GET', '/drive/v3/files/appDataFolder?fields=id', undefined, token)).json).toEqual({ id: appDataId });
            expect((await call('GET', '/drive/v2/files/appDataFolder?fields=id', undefined, token)).json).toEqual({ id: appDataId });
            const created = await call('POST', '/drive/v3/files?fields=id,spaces', { name: random(), parents: ['appDataFolder'] }, token);
            expect(created.json.spaces).toEqual(['appDataFolder']);
            const id = created.json.id;
            // Each response of a created file has its ID, so that config.ts deletes it
            expect((await call('POST', '/drive/v2/files?fields=id,spaces', { title: random(), parents: [{ id: 'appDataFolder' }] }, token)).json)
                .toEqual({ id: expect.any(String), spaces: ['appDataFolder'] });
            const start = await call('POST', '/upload/drive/v3/files?uploadType=resumable&fields=id,spaces', { name: random(), parents: ['appDataFolder'] }, token);
            const end = await call('PUT', start.headers.get('location')!, 'abc', { Authorization: '', 'Content-Type': 'text/plain' });
            expect(end.json).toEqual({ id: expect.any(String), spaces: ['appDataFolder'] });
            expect((await call('PATCH', `/drive/v3/files/${id}?fields=trashed`, { trashed: true }, token)).json).toEqual({ trashed: true });
            expect((await call('POST', `/drive/v3/files/${id}/copy?fields=id,spaces`, {}, token)).json).toEqual({ id: expect.any(String), spaces: ['appDataFolder'] });

            const PERMISSIONS = 'The user does not have sufficient permissions for this file.';
            expectError(await call('POST', '/drive/v3/files', { name: random() }, token), 403, 'insufficientFilePermissions', PERMISSIONS);
            expectError(await call('POST', '/drive/v3/files', { name: random(), parents: [config.testFolderId] }, token), 403, 'insufficientFilePermissions', PERMISSIONS);
            expectError(await call('POST', '/upload/drive/v3/files?uploadType=media', 'abc', { ...token, 'Content-Type': 'text/plain' }),
                403, 'insufficientFilePermissions', PERMISSIONS);
            expectError(await call('POST', '/drive/v2/files', { title: random() }, token), 403, 'forbidden', 'Insufficient permissions for this file', 'file.permissions');
        }, LONG);

        it('drive.appdata does not find the files of the drive space', async () => {
            const token = as(APP_DATA_TOKEN);
            const driveFile = await createInDrive();
            const notFound = (res: Result, id = driveFile) => expectError(res, 404, 'notFound', `File not found: ${id}.`, 'fileId');
            notFound(await call('GET', `/drive/v3/files/${driveFile}`, undefined, token));
            notFound(await call('GET', `/drive/v3/files/${driveFile}?alt=media`, undefined, token));
            notFound(await call('POST', `/drive/v3/files/${driveFile}/copy`, {}, token));
            notFound(await call('GET', `/drive/v3/files/${config.testFolderId}`, undefined, token), config.testFolderId);
            expectError(await call('GET', `/drive/v2/files/${driveFile}`, undefined, token), 404, 'notFound', `File not found: ${driveFile}`, 'file');
            expectError(await call('PATCH', `/drive/v3/files/${driveFile}`, { description: 'x' }, token), 403, 'appNotAuthorizedToFile', undefined, 'Authorization');
            expectError(await call('PATCH', `/drive/v2/files/${driveFile}`, { description: 'x' }, token), 403, 'fileAccess', undefined, 'Authorization');
        }, LONG);

        it('drive.appdata can only list the appDataFolder', async () => {
            const token = as(APP_DATA_TOKEN);
            const file = await create();
            const withToken = (path: string) => call('GET', path, undefined, token);
            for (const params of ['', '?spaces=drive', '?spaces=drive,appDataFolder', `?q=${encodeURIComponent("name = 'x'")}`]) {
                expectError(await withToken(`/drive/v3/files${params}`), 403, 'insufficientScopes', SCOPES_OF_SPACES, 'spaces');
            }
            expect(ids(await withToken('/drive/v3/files?spaces=appDataFolder&pageSize=1000'))).toContain(file);
            expect(ids(await withToken('/drive/v2/files?maxResults=1000'))).toContain(file);
            expect(ids(await withToken(`/drive/v2/files?q=${encodeURIComponent(`'${config.testFolderId}' in parents`)}`))).toEqual([]);

            const pageToken = (await withToken('/drive/v3/changes/startPageToken')).json.startPageToken;
            expect(pageToken).toEqual(expect.any(String));
            for (const params of ['', '&spaces=drive']) {
                expectError(await withToken(`/drive/v3/changes?pageToken=${pageToken}${params}`), 403, 'insufficientScopes', SCOPES_OF_SPACES, 'spaces');
            }
            expect((await withToken(`/drive/v3/changes?pageToken=${pageToken}&spaces=appDataFolder`)).status).toBe(200);
            expect((await withToken(`/drive/v2/changes?pageToken=${pageToken}`)).status).toBe(200);
        }, LONG);
    });
});
