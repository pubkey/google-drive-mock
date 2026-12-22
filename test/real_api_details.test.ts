import { describe, expect, beforeAll, afterAll } from 'vitest';
import { it, getTestConfig, TestConfig } from './config';

/**
 * Every expectation in this file was measured on the real Google Drive API on 2026-12-21
 * with scripts/compare-real-api.mjs. All tests must pass on the mock and on the real API,
 * in Node.js and in the browser.
 */
describe('Details of the real Google Drive API', () => {
    let config: TestConfig;
    const isBrowser = typeof window !== 'undefined';
    const FOLDER = 'application/vnd.google-apps.folder';
    const LONG = 60000;
    const random = () => 'details-' + Math.random().toString(36).substring(2);

    beforeAll(async () => {
        config = await getTestConfig();
    });
    afterAll(() => {
        if (config) config.stop();
    });

    type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
    interface Result { status: number, headers: Headers, text: string, json: Json }

    async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Result> {
        const isRaw = body === undefined || typeof body === 'string' || body instanceof Uint8Array;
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

    async function create(metadata: Record<string, unknown> = {}): Promise<string> {
        const res = await call('POST', '/drive/v3/files', { name: random(), parents: [config.testFolderId], ...metadata });
        expect(res.status).toBe(200);
        return res.json.id;
    }
    const createFolder = (parent = config.testFolderId) => create({ mimeType: FOLDER, parents: [parent] });
    const getV2 = async (id: string) => (await call('GET', `/drive/v2/files/${id}`)).json;
    const putMedia = (id: string, content: string, headers: Record<string, string> = {}) =>
        call('PUT', `/upload/drive/v2/files/${id}?uploadType=media`, content, { 'Content-Type': 'text/plain', ...headers });
    const list = (q: string, params = '', version = 'v3') =>
        call('GET', `/drive/${version}/files?q=${encodeURIComponent(q)}${params}`);
    const names = (res: Result) => (res.json.files || res.json.items).map((f: Json) => f.name || f.title);

    /** Checks the fields of the error that a client can use */
    function expectError(res: Result, status: number, reason: string, message?: string, location?: string) {
        expect(res.status).toBe(status);
        expect(res.json.error.code).toBe(status);
        expect(res.json.error.errors[0].reason).toBe(reason);
        if (message) expect(res.json.error.message).toBe(message);
        if (location) expect(res.json.error.errors[0].location).toBe(location);
    }

    const NO_STORE = 'no-cache, no-store, max-age=0, must-revalidate';
    /** Cache-Control, Expires and Pragma are readable in browsers without being exposed */
    function expectCaching(res: Result, cacheControl: string | null) {
        const expires = res.headers.get('expires');
        const pragma = res.headers.get('pragma');
        expect(res.headers.get('cache-control')).toBe(cacheControl);
        if (cacheControl === NO_STORE) {
            expect([expires, pragma]).toEqual(['Mon, 01 Jan 1990 00:00:00 GMT', 'no-cache']);
        } else if (cacheControl === null || cacheControl === 'no-cache') {
            expect([expires, pragma]).toEqual([null, cacheControl]);
        } else {
            // the time of the response
            expect(Math.abs(Date.parse(expires!) - Date.now())).toBeLessThan(10 * 60 * 1000);
            expect(pragma).toBeNull();
        }
    }

    async function waitUntil(condition: () => Promise<boolean>) {
        for (let i = 0; i < 60; i++) {
            if (await condition()) return;
            await new Promise(res => setTimeout(res, 500));
        }
        throw new Error('condition was not reached');
    }

    describe('etags', () => {
        it('the v2 etag is the base64 encoded modifiedDate', async () => {
            const id = await create();
            for (let i = 0; i < 2; i++) {
                const { etag, modifiedDate } = await getV2(id);
                expect(etag).toBe(`"${btoa(String(Date.parse(modifiedDate))).replace(/=+$/, '')}"`);
                await putMedia(id, 'a');
            }
        }, LONG);

        it('an old etag is valid again when modifiedTime is set back', async () => {
            const id = await create();
            const old = await getV2(id);
            await putMedia(id, 'a');
            expect((await putMedia(id, 'b', { 'If-Match': old.etag })).status).toBe(412);
            await call('PATCH', `/drive/v3/files/${id}`, { modifiedTime: old.modifiedDate });
            expect((await getV2(id)).etag).toBe(old.etag);
            expect((await putMedia(id, 'b', { 'If-Match': old.etag })).status).toBe(200);
        }, LONG);

        it('starring, trashing and moving do not change the etag, but writing the same content does', async () => {
            const id = await create();
            const { etag } = await putMedia(id, 'same').then(r => r.json);
            await call('PATCH', `/drive/v3/files/${id}`, { starred: true });
            await call('PATCH', `/drive/v3/files/${id}`, { trashed: true });
            await call('PATCH', `/drive/v3/files/${id}`, { trashed: false });
            await call('PATCH', `/drive/v3/files/${id}`, {});
            await call('PATCH', `/drive/v3/files/${id}?addParents=${await createFolder()}`, {});
            expect((await getV2(id)).etag).toBe(etag);
            expect((await putMedia(id, 'same')).json.etag).not.toBe(etag);
        }, LONG);

        it('If-Match must be *, or a list with the exact etag', async () => {
            const id = await create();
            expect((await putMedia(id, 'a', { 'If-Match': '*' })).status).toBe(200);
            const { etag } = await getV2(id);
            expect((await putMedia(id, 'b', { 'If-Match': etag.replace(/"/g, '') })).status).toBe(412);
            expect((await putMedia(id, 'b', { 'If-Match': `W/${etag}` })).status).toBe(412);
            expect((await putMedia(id, 'b', { 'If-Match': `"wrong", ${etag}` })).status).toBe(200);
            expect((await call('DELETE', `/drive/v2/files/${id}`, undefined, { 'If-Match': '*' })).status).toBe(204);
        }, LONG);

        it('v2 checks If-Match on all metadata requests', async () => {
            const id = await create();
            const headers = { 'If-Match': '"wrong"' };
            for (const res of [
                await call('GET', `/drive/v2/files/${id}`, undefined, headers),
                await call('PUT', `/drive/v2/files/${id}`, { title: 'a' }, headers),
                await call('PATCH', `/drive/v2/files/${id}`, { title: 'a' }, headers),
                await call('POST', `/drive/v2/files/${id}/trash`, undefined, headers)
            ]) {
                expectError(res, 412, 'conditionNotMet', 'Precondition Failed', 'If-Match');
            }
        }, LONG);

        it('v2 If-None-Match', async () => {
            const id = await create();
            const { etag } = await getV2(id);
            const notModified = await call('GET', `/drive/v2/files/${id}`, undefined, { 'If-None-Match': etag });
            expect(notModified.status).toBe(304);
            expect(notModified.headers.get('etag')).toBe(null);
            expectError(await putMedia(id, 'a', { 'If-None-Match': '*' }), 412, 'conditionNotMet', undefined, 'If-Match');
            expect((await putMedia(id, 'a', { 'If-None-Match': '"other"' })).status).toBe(200);
            expect((await call('GET', `/drive/v3/files/${id}`, undefined, { 'If-None-Match': '*' })).status).toBe(200);
        }, LONG);

        it('only one of several simultaneous writes with the same If-Match wins', async () => {
            const id = await create();
            const { etag } = await getV2(id);
            const results = await Promise.all(['a', 'b', 'c'].map(content => putMedia(id, content, { 'If-Match': etag })));
            expect(results.map(r => r.status).sort()).toEqual([200, 412, 412]);
        }, LONG);

        it('the v2 ETag header is not the etag of the file when fields has no etag', async () => {
            const id = await create();
            const { etag } = await getV2(id);
            expect((await call('GET', `/drive/v2/files/${id}?fields=id,etag`)).headers.get('etag')).toBe(etag);
            const other = await call('GET', `/drive/v2/files/${id}?fields=id`);
            expect(other.json).toEqual({ id });
            expect(other.headers.get('etag')).toBeTruthy();
            expect(other.headers.get('etag')).not.toBe(etag);
        }, LONG);
    });

    describe('fields', () => {
        it('v3 only returns four fields by default', async () => {
            const name = random();
            const created = await call('POST', '/drive/v3/files', { name, parents: [config.testFolderId] });
            const id = created.json.id;
            const expected = { kind: 'drive#file', id, name, mimeType: 'application/octet-stream' };
            expect(created.json).toEqual(expected);
            expect((await call('GET', `/drive/v3/files/${id}`)).json).toEqual(expected);
            expect((await call('PATCH', `/upload/drive/v3/files/${id}?uploadType=media`, 'a')).json).toEqual({ ...expected, mimeType: expect.any(String) });
            const all = (await call('GET', `/drive/v3/files/${id}?fields=*`)).json;
            expect(all).toMatchObject({ size: '1', trashed: false, parents: [config.testFolderId], version: expect.any(String) });
        }, LONG);

        it('also selects fields for writes and nested fields', async () => {
            const res = await call('POST', '/drive/v3/files?fields=name,owners/kind', { name: 'x', parents: [config.testFolderId] });
            expect(res.json).toEqual({ name: 'x', owners: [{ kind: 'drive#user' }] });
            const id = await create();
            expect((await call('PATCH', `/upload/drive/v3/files/${id}?uploadType=media&fields=size`, 'abc')).json).toEqual({ size: '3' });
            expect(Object.keys((await putMedia(id, 'a')).json).length).toBeGreaterThan(20);
        }, LONG);

        it('rejects unknown fields', async () => {
            const id = await create();
            for (const [fields, wrong] of [['foo', 'foo'], ['id,etag', 'etag'], ['id,', 'id,'], ['name/foo', 'foo']]) {
                expectError(await call('GET', `/drive/v3/files/${id}?fields=${fields}`), 400, 'invalidParameter', `Invalid field selection ${wrong}`, 'fields');
            }
            expectError(await call('GET', '/drive/v3/files?fields=files(foo)'), 400, 'invalidParameter', 'Invalid field selection foo');
            expectError(await call('GET', `/drive/v2/files/${id}?fields=foo`), 400, 'invalidParameter');
            expectError(await call('GET', '/drive/v3/about'), 400, 'required', "The 'fields' parameter is required for this method.");
        }, LONG);
    });

    describe('search', () => {
        it('name contains searches for the beginning of words', async () => {
            const folder = await createFolder();
            const files = ['Hello World', 'camelCase', 'one-two_three.four', 'WAL-abc-1700000000.json'];
            await Promise.all(files.map(name => create({ name, parents: [folder] })));
            const search = async (text: string) => names(await list(`'${folder}' in parents and name contains '${text}'`)).sort();
            await waitUntil(async () => (await search('')).length === files.length);

            expect(await search('WOR')).toEqual(['Hello World']);
            expect(await search('world hel')).toEqual(['Hello World']);
            expect(await search('orld')).toEqual([]);
            expect(await search('case')).toEqual(['camelCase']);
            expect(await search('two_three')).toEqual(['one-two_three.four']);
            expect(await search('wal-abc')).toEqual(['WAL-abc-1700000000.json']);
            expect(await search('1700')).toEqual([]);
            expect(await search('_')).toEqual([]);
        }, LONG);

        it('all ways to write a query', async () => {
            const folder = await createFolder();
            const old = await create({ name: 'old', parents: [folder], modifiedTime: '2020-01-01T00:00:00Z', mimeType: 'text/plain', properties: { a: 'b' } });
            await create({ name: 'new', parents: [folder], mimeType: 'application/json' });
            const search = async (q: string, version?: string) => names(await list(`'${folder}' in parents and (${q})`, '', version)).sort();
            await waitUntil(async () => (await search('trashed=false')).length === 2);

            for (const q of [
                "name='OLD'", "name  =  'old'", 'name = "old"', "not name = 'new'", "name in 'old'", "name = 'x' OR name = 'old'",
                "mimeType = 'TEXT/plain'", "mimeType contains 'plain'", "modifiedTime <= '2020-01-01T00:00:00.000Z'",
                "modifiedTime < '2021-01-01'", "modifiedTime != '2030-01-01T00:00:00' and name != 'new'", "properties has { key='a' and value='b' }"
            ]) {
                expect([q, await search(q)]).toEqual([q, ['old']]);
            }
            for (const q of ["title='old'", "title != 'new'", "title = 'x' or title = 'old'", "mimeType != 'application/json'", "modifiedDate < '2021-01-01'"]) {
                expect([q, await search(q, 'v2')]).toEqual([q, ['old']]);
            }
            expect(await search('trashed')).toEqual([]);
            expect(await search("createdTime < '2021-01-01'")).toEqual([]);
            await call('DELETE', `/drive/v3/files/${old}`);
        }, LONG);

        it('rejects invalid queries instead of finding too much', async () => {
            const invalid = [
                "foo = 'x'", "title = 'x'", "id = 'x'", 'size > 0', "name LIKE 'x'", "name = 'it's'", "name = 'a\\b'", "trashed = 'false'",
                "name = 'a' and ", "(name = 'a'", 'garbage', "modifiedTime > 'nodate'"
            ];
            for (const q of invalid) {
                const res = await list(q);
                expect([q, res.status]).toEqual([q, 400]);
                expectError(res, 400, 'invalid', 'Invalid Value', 'q');
            }
            expectError(await list("name = 'a'", '', 'v2'), 400, 'invalid', 'Invalid query', 'q');
            expectError(await list("'doesnotexist' in parents"), 404, 'notFound', 'File not found: .', 'fileId');
        }, LONG);

        it('orderBy', async () => {
            const folder = await createFolder();
            for (const name of ['b', '10', 'A', '9']) await create({ name, parents: [folder] });
            const order = async (orderBy?: string, version?: string) =>
                names(await list(`'${folder}' in parents`, orderBy ? `&orderBy=${encodeURIComponent(orderBy)}` : '', version));
            await waitUntil(async () => (await order()).length === 4);

            // the last modified file is the first one by default
            expect(await order()).toEqual(['9', 'A', '10', 'b']);
            expect(await order('createdTime asc')).toEqual(['b', '10', 'A', '9']);
            expect(await order('name')).toEqual(['10', '9', 'A', 'b']);
            expect(await order('name_natural')).toEqual(['9', '10', 'A', 'b']);
            expect(await order('title desc', 'v2')).toEqual(['b', 'A', '9', '10']);
            for (const orderBy of ['foo', 'size', 'id', 'NAME', 'name DESC', 'title']) {
                expectError(await list('trashed = false', `&orderBy=${orderBy}`), 400, 'invalid', 'Invalid Value', 'orderBy');
            }
        }, LONG);

        it('pageSize and pageToken', async () => {
            const folder = await createFolder();
            for (const name of ['1', '2', '3']) await create({ name, parents: [folder] });
            const q = `'${folder}' in parents`;
            await waitUntil(async () => names(await list(q)).length === 3);

            for (const size of ['0', '-1', '1001']) {
                expectError(await list(q, `&pageSize=${size}`), 400, 'invalidParameter', undefined, 'page_size');
            }
            expectError(await list(q, '&pageSize=abc'), 400, 'invalid', 'Invalid value at \'page_size\' (TYPE_INT32), "abc"');
            expect(names(await list(q, '&pageSize=1000')).length).toBe(3);

            const first = await list(q, '&pageSize=2&orderBy=name');
            const token = encodeURIComponent(first.json.nextPageToken);
            const second = await list(q, `&pageSize=2&orderBy=name&pageToken=${token}`);
            expect([...names(first), ...names(second)]).toEqual(['1', '2', '3']);
            expect(second.json.nextPageToken).toBe(undefined);
            expectError(await list(q + ' and trashed = false', `&pageSize=2&orderBy=name&pageToken=${token}`), 400, 'invalid', 'Invalid Value', 'pageToken');
            expectError(await list(q, '&pageToken=invalid'), 400, 'invalid', 'Invalid Value', 'pageToken');

            const v2 = await list(q, '&maxResults=2&orderBy=title', 'v2');
            expect(names(v2)).toEqual(['1', '2']);
            expect(names(await call('GET', v2.json.nextLink))).toEqual(['3']);
        }, LONG);
    });

    describe('metadata', () => {
        it('names', async () => {
            const createNamed = (name: unknown) => call('POST', '/drive/v3/files?fields=name', { name, parents: [config.testFolderId] });
            for (const name of ['a/b\\c:d*e?f"g<h>i|j', '  a  ', '..', 'a\nb', '😀', 'x'.repeat(10000)]) {
                expect((await createNamed(name)).json.name).toBe(name);
            }
            expect((await createNamed('')).json.name).toBe('Untitled');
            expect((await createNamed(123)).json.name).toBe('123');
            expectError(await createNamed('x'.repeat(10001)), 400, 'invalid', 'The name exceeds the maximum length.', 'file.name');
        }, LONG);

        it('the default mimeType depends on the file extension', async () => {
            for (const [name, mimeType] of [['a.json', 'application/json'], ['a.txt', 'text/plain'], ['a.unknownext', 'application/octet-stream'], ['a', 'application/octet-stream']]) {
                const res = await call('POST', '/drive/v3/files?fields=mimeType', { name, parents: [config.testFolderId] });
                expect([name, res.json.mimeType]).toEqual([name, mimeType]);
            }
        }, LONG);

        it('parents must be exactly one existing folder', async () => {
            const createIn = (parents: string[]) => call('POST', '/drive/v3/files?fields=parents', { name: random(), parents });
            const folder = await createFolder();
            expectError(await createIn(['doesnotexist']), 404, 'notFound', 'File not found: doesnotexist.', 'fileId');
            expectError(await createIn([await create()]), 403, 'parentNotAFolder');
            expectError(await createIn([folder, config.testFolderId]), 403, 'cannotAddParent');

            const id = await create();
            expectError(await call('PATCH', `/drive/v3/files/${id}`, { parents: [folder] }), 403, 'fieldNotWritable');
            // addParents replaces the parent
            expect((await call('PATCH', `/drive/v3/files/${id}?addParents=${folder}&fields=parents`, {})).json.parents).toEqual([folder]);
        }, LONG);

        it('files without parents are created in the root folder', async () => {
            const res = await call('POST', '/drive/v3/files?fields=id,parents', { name: random() });
            expect(res.json.parents.length).toBe(1);
            const found = await list(`'root' in parents and '${res.json.parents[0]}' in parents and trashed = false`, '&pageSize=1000&fields=files(id)');
            expect(found.json.files.map((f: Json) => f.id)).toContain(res.json.id);
        }, LONG);

        it('ids', async () => {
            const { ids } = (await call('GET', '/drive/v3/files/generateIds?count=2')).json;
            expect(ids.length).toBe(2);
            expect(await create({ id: ids[0] })).toBe(ids[0]);
            const createWithId = (id: string) => call('POST', '/drive/v3/files', { id, name: 'x', parents: [config.testFolderId] });
            expectError(await createWithId(ids[0]), 409, 'fileIdInUse', 'A file already exists with the provided ID.');
            expectError(await createWithId('myownid'), 400, 'fileIdNotUsable');
        }, LONG);

        it('read-only fields are rejected, unknown fields are ignored', async () => {
            const id = await create();
            expectError(await call('PATCH', `/drive/v3/files/${id}`, { size: '5' }), 403, 'fieldNotWritable');
            expect((await call('PATCH', `/drive/v3/files/${id}`, { foo: 'bar' })).status).toBe(200);
            expect((await call('PATCH', `/drive/v3/files/${id}`, {})).status).toBe(200);
        }, LONG);

        it('times have milliseconds and need a time zone', async () => {
            const id = await create();
            const setTime = (modifiedTime: string) => call('PATCH', `/drive/v3/files/${id}?fields=modifiedTime`, { modifiedTime });
            expect((await setTime('2020-01-02T03:04:05.678912Z')).json.modifiedTime).toBe('2020-01-02T03:04:05.678Z');
            expect((await setTime('2020-01-02T03:04:05+02:00')).json.modifiedTime).toBe('2020-01-02T01:04:05.000Z');
            expectError(await setTime('nodate'), 400, 'invalid', 'Invalid value for: Invalid format: "nodate"');
            expectError(await setTime('2020-01-02'), 400, 'invalid', 'Invalid value for: Invalid format: "2020-01-02" is too short');

            // v2 needs an additional parameter
            const modifiedDate = '2021-01-01T00:00:00.000Z';
            expect((await call('PATCH', `/drive/v2/files/${id}`, { modifiedDate })).json.modifiedDate).not.toBe(modifiedDate);
            expect((await call('PATCH', `/drive/v2/files/${id}?setModifiedDate=true`, { modifiedDate })).json.modifiedDate).toBe(modifiedDate);
        }, LONG);
    });

    describe('uploads', () => {
        it('does not change the content', async () => {
            const id = await create();
            const upload = (content: string | Uint8Array, type: string) =>
                call('PATCH', `/upload/drive/v3/files/${id}?uploadType=media&fields=size`, content, { 'Content-Type': type });
            const download = async () => (await call('GET', `/drive/v3/files/${id}?alt=media`)).text;

            // invalid JSON
            await upload('{invalid', 'application/json');
            expect(await download()).toBe('{invalid');
            expect((await upload(new Uint8Array([0, 255, 128, 10]), 'application/octet-stream')).json.size).toBe('4');
            // larger than the default limit of many servers
            expect((await upload('x'.repeat(300000), 'text/plain')).json.size).toBe('300000');
        }, LONG);

        it('multipart', async () => {
            const upload = (metadata: string, content: string, contentType = 'multipart/related; boundary=b1') => call(
                'POST',
                '/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType',
                `--b1\r\nContent-Type: application/json\r\n\r\n${metadata}\r\n--b1\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--b1--`,
                { 'Content-Type': contentType }
            );
            const parents = [config.testFolderId];
            const content = '{ "a" : 1 }\r\n\r\n';
            const res = await upload(JSON.stringify({ parents }), content);
            expect(res.json).toMatchObject({ name: 'Untitled', mimeType: 'text/plain' });
            expect((await call('GET', `/drive/v3/files/${res.json.id}?alt=media`)).text).toBe(content);
            expectError(await upload('{invalid', ''), 400, 'parseError');
            expectError(await upload(JSON.stringify({ parents: ['doesnotexist'] }), ''), 404, 'notFound');
        }, LONG);

        it('resumable', async () => {
            const start = await call('POST', '/upload/drive/v3/files?uploadType=resumable&fields=id,size,mimeType', {
                name: random(), parents: [config.testFolderId]
            }, { 'X-Upload-Content-Type': 'text/plain' });
            expect(start.status).toBe(200);
            expect(start.text).toBe('');
            // also readable in browsers
            const location = start.headers.get('location')!;
            expect(new URL(location).searchParams.get('upload_id')).toBeTruthy();

            const size = 256 * 1024;
            // The location contains the authorization
            const noAuth = { Authorization: '' };
            const chunk = await call('PUT', location, 'x'.repeat(size), { ...noAuth, 'Content-Range': `bytes 0-${size - 1}/${size + 5}` });
            expect(chunk.status).toBe(308);
            expect(chunk.headers.get('range')).toBe(`bytes=0-${size - 1}`);
            const done = await call('PUT', location, 'hello', { ...noAuth, 'Content-Range': `bytes ${size}-${size + 4}/${size + 5}` });
            expect(done.json).toEqual({ id: expect.any(String), size: String(size + 5), mimeType: 'text/plain' });
        }, LONG);

        it('uploading content to a folder keeps the folder', async () => {
            const folder = await createFolder();
            const res = await call('PATCH', `/upload/drive/v3/files/${folder}?uploadType=media&fields=mimeType`, 'a', { 'Content-Type': 'text/plain' });
            expect(res.status).toBe(200);
            expect(res.json.mimeType).toBe(FOLDER);
        }, LONG);

        it('resumable status responses have no caching headers and expose more headers', async () => {
            const start = await call('POST', '/upload/drive/v3/files?uploadType=resumable', { name: random(), parents: [config.testFolderId] });
            const location = start.headers.get('location')!;
            const size = 256 * 1024;
            // Browsers send their own origin
            const headers = { Authorization: '', Origin: 'http://localhost:8080' };
            const chunk = await call('PUT', location, 'x'.repeat(size), { ...headers, 'Content-Range': `bytes 0-${size - 1}/*` });
            expect(chunk.status).toBe(308);
            expectCaching(chunk, null);
            expect(chunk.headers.get('access-control-allow-credentials')).toBe('true');
            const exposed = chunk.headers.get('access-control-expose-headers')!.split(', ');
            expect(exposed).toEqual(expect.arrayContaining(['Access-Control-Allow-Credentials', 'Access-Control-Expose-Headers', 'Range', 'X-GUploader-UploadID']));
            // The 499 of a cancelled session has no CORS headers, so browsers can not read it
            const cancel = call('DELETE', location, undefined, headers);
            if (isBrowser) {
                await expect(cancel).rejects.toThrow('Failed to fetch');
            } else {
                expect((await cancel).status).toBe(499);
            }
        }, LONG);

        it('preflights of uploads', async () => {
            // Browsers can not send them on their own
            if (isBrowser) return;
            const preflight = (path: string) => fetch(path.startsWith('http') ? path : config.baseUrl + path, {
                method: 'OPTIONS',
                headers: { Origin: 'http://localhost:8080', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-range' }
            });
            // These fail like the request, so browsers can not send the request
            for (const [path, status, text] of [
                ['/upload/drive/v3/files?uploadType=foo', 400, 'Bad Request'],
                ['/upload/drive/v3/files?uploadType=resumable&upload_id=invalid', 404, 'Not Found']
            ] as const) {
                const res = await preflight(path);
                expect([res.status, await res.text()]).toEqual([status, text]);
                expect(res.headers.get('access-control-allow-origin')).toBeNull();
            }
            const upload = await preflight('/upload/drive/v3/files?uploadType=media');
            expect(upload.status).toBe(200);
            expect(upload.headers.get('cache-control')).toBe('private, max-age=0');
            expect((await preflight('/drive/v3/files')).headers.get('cache-control')).toBeNull();

            const start = await call('POST', '/upload/drive/v3/files?uploadType=resumable', { name: random(), parents: [config.testFolderId] });
            const location = start.headers.get('location')!;
            const session = await preflight(location);
            expect(session.status).toBe(200);
            expect(session.headers.get('cache-control')).toBeNull();
            expect(session.headers.get('access-control-allow-credentials')).toBe('true');
            expect(session.headers.get('access-control-allow-methods')).toBe('PUT');
            expect((await call('DELETE', location, undefined, { Authorization: '' })).status).toBe(499);
        }, LONG);

        it('resumable update with If-Match', async () => {
            const id = await create();
            const { etag } = await getV2(id);
            const start = (ifMatch: string) => call('PUT', `/upload/drive/v2/files/${id}?uploadType=resumable`, undefined, { 'If-Match': ifMatch });
            expectError(await start('"wrong"'), 412, 'conditionNotMet');
            const { headers } = await start(etag);
            expect((await call('PUT', headers.get('location')!, 'hello')).json.fileSize).toBe('5');
        }, LONG);

        it('range downloads', async () => {
            const id = await create();
            await putMedia(id, 'hello');
            const res = await call('GET', `/drive/v3/files/${id}?alt=media`, undefined, { Range: 'bytes=1-2' });
            expect(res.status).toBe(206);
            expect(res.text).toBe('el');
            expectError(await call('GET', `/drive/v3/files/${id}?alt=media`, undefined, { Range: 'bytes=100-200' }), 416, 'requestedRangeNotSatisfiable');
            expectError(await call('GET', `/drive/v3/files/${await createFolder()}?alt=media`), 403, 'fileNotDownloadable');
        }, LONG);
    });

    it('trashing and deleting a folder also changes its content after some time', async () => {
        const folder = await createFolder();
        const child = await create({ parents: [folder] });
        const isTrashed = async () => (await call('GET', `/drive/v3/files/${child}?fields=trashed,explicitlyTrashed`)).json;

        await call('PATCH', `/drive/v3/files/${folder}`, { trashed: true });
        await waitUntil(async () => (await isTrashed()).trashed);
        expect((await isTrashed()).explicitlyTrashed).toBe(false);
        expect(names(await list(`'${folder}' in parents and trashed = false`))).toEqual([]);
        expect(names(await list(`'${folder}' in parents`)).length).toBe(1);
        await call('PATCH', `/drive/v3/files/${folder}`, { trashed: false });
        await waitUntil(async () => !(await isTrashed()).trashed);

        await call('DELETE', `/drive/v3/files/${folder}`);
        expect(names(await list(`'${folder}' in parents`))).toEqual([]);
        await waitUntil(async () => (await call('GET', `/drive/v3/files/${child}`)).status === 404);
    }, LONG);

    describe('batch', () => {
        const part = (request: string, headers = '', body = '') => `--b1\r\nContent-Type: application/http\r\n\r\n${request}\r\n${headers}\r\n${body}\r\n`;
        const batch = (body: string, headers: Record<string, string> = {}, path = '/batch/drive/v3') =>
            call('POST', path, body + '--b1--', { 'Content-Type': 'multipart/mixed; boundary=b1', ...headers });
        const statuses = (res: Result) => Array.from(res.text.matchAll(/^HTTP\/1.1 (\d+)/gm)).map(match => Number(match[1]));

        it('parts behave like single requests', async () => {
            const folder = await createFolder();
            const id = await create({ name: 'a', parents: [folder] });
            const other = await create({ name: 'b', parents: [folder] });
            const q = encodeURIComponent(`'${folder}' in parents and name = 'a'`);
            const found = await batch(part(`GET /drive/v3/files?q=${q}&fields=files(id)`));
            expect(JSON.parse(found.text.match(/\{[\s\S]*\}/)![0])).toEqual({ files: [{ id }] });

            const res = await batch([
                part("GET /drive/v3/files?q=foo"),
                part(`GET /drive/v3/files/${id}?alt=media`),
                part(`GET /drive/v2/files/${id}`),
                part('GET /drive/v3/foo'),
                part(`GET https://www.googleapis.com/drive/v3/files/${id}?fields=id HTTP/1.1`),
                part('POST /drive/v3/files', 'Content-Type: application/json\r\n', JSON.stringify({ parents: [folder] })),
                part('POST /drive/v3/files', 'Content-Type: application/json\r\n', JSON.stringify({ parents: ['doesnotexist'] })),
                part(`GET /drive/v3/files/${id}`, 'Authorization: Bearer invalid\r\n'),
                // The real API runs the parts in any order, so this must not be a file of another part
                part(`DELETE /drive/v3/files/${other}`)
            ].join(''));
            expect(statuses(res)).toEqual([400, 302, 400, 404, 200, 200, 404, 401, 204]);
        }, LONG);

        it('caching headers of the parts and of the batch', async () => {
            const id = await create();
            const res = await batch(part(`GET /drive/v3/files/${id}?fields=id`) + part('GET /drive/v3/foo'));
            expectCaching(res, NO_STORE);
            const boundary = /boundary=(\S+)/.exec(res.headers.get('content-type')!)![1];
            const [found, unknown] = res.text.split(`--${boundary}`).slice(1);
            // Parts that reached the backend have a Date and caching headers
            expect(found).toMatch(/\r\nDate: .+\r\nExpires: .+\r\nCache-Control: private, max-age=0\r\n/);
            expect(unknown).not.toMatch(/Date:|Cache-Control:/i);
            // No part reached the backend
            expectCaching(await batch(part(`GET /drive/v3/files/${id}`), { Authorization: '' }), 'no-cache');
        }, LONG);

        it('errors', async () => {
            const get = part('GET /drive/v3/files/doesnotexist');
            // The token is only checked for the parts
            const noAuth = await batch(get, { Authorization: '' });
            expect(noAuth.status).toBe(200);
            expect(statuses(noAuth)).toEqual([403]);
            expect(statuses(await batch(get.repeat(101))).length).toBe(101);

            for (const res of [await batch(''), await batch(get, { 'Content-Type': 'application/json' }), await batch(part('garbage') + get)]) {
                expect(res.status).toBe(400);
                // this error is inside of an array
                expect(res.json[0].error.errors[0].reason).toBe('badRequest');
            }
        }, LONG);
    });

    it('changes', async () => {
        const { startPageToken } = (await call('GET', '/drive/v3/changes/startPageToken')).json;
        const id = await create();
        await call('PATCH', `/drive/v3/files/${id}`, { name: 'changed' });
        let changes: Json[] = [];
        await waitUntil(async () => {
            const res = await call('GET', `/drive/v3/changes?pageToken=${startPageToken}&pageSize=1000`);
            changes = res.json.changes.filter((change: Json) => change.fileId === id);
            return changes[0]?.file.name === 'changed';
        });
        // Only the last change of each file
        expect(changes).toEqual([{
            kind: 'drive#change',
            type: 'file',
            changeType: 'file',
            time: expect.any(String),
            removed: false,
            fileId: id,
            file: { kind: 'drive#file', id, name: 'changed', mimeType: 'application/octet-stream' }
        }]);
        expectError(await call('GET', '/drive/v3/changes'), 400, 'required', 'Required parameter: pageToken', 'pageToken');
        expectError(await call('GET', '/drive/v3/changes?pageToken=invalid'), 400, 'invalid', 'Invalid Value', 'pageToken');
    }, LONG);

    describe('errors', () => {
        it('writing without a token is a 401, reading is a 403', async () => {
            const noAuth = { Authorization: '' };
            const write = await call('POST', '/drive/v3/files', { name: 'x' }, noAuth);
            expectError(write, 401, 'required', undefined, 'Authorization');
            expect(write.headers.get('www-authenticate')).toBe('Bearer realm="https://accounts.google.com/"');
            expectError(await call('GET', '/drive/v3/files', undefined, noAuth), 403, 'forbidden');
            expectError(await call('GET', '/drive/v3/files', undefined, { Authorization: 'Basic abc' }), 403, 'forbidden');
        }, LONG);

        it('caching headers depend on the server that answers', async () => {
            const id = await create();
            await putMedia(id, 'hello');
            expectCaching(await call('GET', `/drive/v3/files/${id}`), NO_STORE);
            expectCaching(await call('GET', `/drive/v3/files/${id}?fields=foo`), NO_STORE);
            expectCaching(await call('GET', '/drive/v3/files/doesnotexist'), 'private, max-age=0');
            expectCaching(await call('GET', `/drive/v3/files/${id}?alt=media`), 'private, max-age=0, must-revalidate');
            expectCaching(await call('GET', `/drive/v3/files/${id}?alt=media`, undefined, { Range: 'bytes=100-200' }), 'private, max-age=0');
            const { etag } = await getV2(id);
            expectCaching(await call('PATCH', `/drive/v2/files/${id}`, {}, { 'If-Match': '"old"' }), 'private, max-age=0');
            // Rejected before the backend
            expectCaching(await call('GET', '/drive/v3/files', undefined, { Authorization: '' }), null);
            expectCaching(await call('POST', '/drive/v3/files', '{invalid', { 'Content-Type': 'application/json' }), null);
            expectCaching(await call('PATCH', `/drive/v2/files/${id}`, {}, { 'If-Match': etag.replace(/"/g, '') }), null);
            expectCaching(await call('GET', '/drive/v3/changes'), null);
        }, LONG);

        it('invalid JSON', async () => {
            const res = await call('POST', '/drive/v3/files', '{invalid', { 'Content-Type': 'application/json' });
            expectError(res, 400, 'parseError');
            expect(res.json.error.message).toMatch(/^Invalid JSON payload received\. /);
        }, LONG);

        it('unknown routes have no CORS headers', async () => {
            const request = call('GET', '/drive/v3/foo');
            if (isBrowser) {
                await expect(request).rejects.toThrow('Failed to fetch');
            } else {
                expect((await request).status).toBe(404);
            }
        }, LONG);
    });
});
