import { describe, expect, beforeAll, afterAll } from 'vitest';
import { it, getTestConfig, TestConfig } from './config';

/**
 * Details of the real Google Drive API on which the
 * RxDB Google Drive replication had wrong assumptions.
 */
describe('Parity with the real Google Drive API', () => {
    let config: TestConfig;
    const randomName = () => 'parity-' + Math.random().toString(36).substring(2);

    beforeAll(async () => {
        config = await getTestConfig();
    });

    afterAll(() => {
        if (config) config.stop();
    });

    function req(method: string, path: string, body?: string, headers: Record<string, string> = {}) {
        return fetch(config.baseUrl + path, {
            method,
            headers: {
                Authorization: `Bearer ${config.token}`,
                'Content-Type': 'application/json',
                ...headers
            },
            body
        });
    }

    async function createFile(): Promise<string> {
        const res = await req('POST', '/drive/v3/files', JSON.stringify({
            name: randomName() + '.json',
            mimeType: 'application/json',
            parents: [config.testFolderId]
        }));
        expect(res.status).toBe(200);
        return (await res.json()).id;
    }

    const getMeta = (id: string) => req('GET', `/drive/v2/files/${id}`);
    // no-store, so that browsers do not answer from the cache or revalidate
    const getMedia = (id: string, headers?: Record<string, string>) => fetch(
        `${config.baseUrl}/drive/v2/files/${id}?alt=media`,
        { cache: 'no-store', headers: { Authorization: `Bearer ${config.token}`, ...headers } }
    );
    const putMedia = (id: string, content: string, ifMatch?: string) => req(
        'PUT',
        `/upload/drive/v2/files/${id}?uploadType=media`,
        content,
        ifMatch ? { 'If-Match': ifMatch } : {}
    );

    describe('ETags', () => {
        it('v2 alt=media has a different ETag that cannot be used for If-Match', async () => {
            const id = await createFile();
            const mediaEtag = (await getMedia(id)).headers.get('etag');
            const meta = await getMeta(id);
            const etag = (await meta.json()).etag;

            expect(mediaEtag).toBeTruthy();
            expect(meta.headers.get('etag')).toBe(etag);
            expect(mediaEtag).not.toBe(etag);

            const wrong = await putMedia(id, '{"a":1}', mediaEtag!);
            expect(wrong.status).toBe(412);
            expect(wrong.headers.get('etag')).toBe(null);

            const correct = await putMedia(id, '{"a":1}', etag);
            expect(correct.status).toBe(200);
        });

        it('v2 upload returns the new etag in the header and the body', async () => {
            const id = await createFile();
            const first = await putMedia(id, '{"a":1}');
            const etag = (await first.json()).etag;
            expect(first.headers.get('etag')).toBe(etag);
            expect((await (await getMeta(id)).json()).etag).toBe(etag);
            expect((await putMedia(id, '{"a":2}', etag)).status).toBe(200);
        });

        it('the alt=media ETag changes with the content but not with the metadata', async () => {
            const id = await createFile();
            await putMedia(id, '{"a":1}');
            const before = (await getMedia(id)).headers.get('etag');

            await req('PUT', `/drive/v2/files/${id}`, JSON.stringify({ title: randomName() }));
            expect((await getMedia(id)).headers.get('etag')).toBe(before);

            await putMedia(id, '{"a":2}');
            expect((await getMedia(id)).headers.get('etag')).not.toBe(before);
        });

        it('a 304 on alt=media has no ETag', async () => {
            const id = await createFile();
            await putMedia(id, '{"a":1}');
            const etag = (await getMedia(id)).headers.get('etag')!;

            const notModified = await getMedia(id, { 'If-None-Match': etag });
            expect(notModified.status).toBe(304);
            expect(notModified.headers.get('etag')).toBe(null);

            const modified = await getMedia(id, { 'If-None-Match': '"other"' });
            expect(modified.status).toBe(200);
            expect(modified.headers.get('etag')).toBe(etag);
        });

        it('browsers cannot read the ETag when they download the same content again', async () => {
            const id = await createFile();
            await putMedia(id, '{"a":1}');
            const download = () => fetch(`${config.baseUrl}/drive/v2/files/${id}?alt=media`, {
                headers: { Authorization: `Bearer ${config.token}` }
            });

            const first = await download();
            expect(await first.json()).toEqual({ a: 1 });
            expect(first.headers.get('etag')).toBeTruthy();

            // The browser revalidates its cache, and the 304 does not expose the ETag.
            const second = await download();
            expect(second.status).toBe(200);
            expect(await second.json()).toEqual({ a: 1 });
            if (typeof window !== 'undefined') {
                expect(second.headers.get('etag')).toBe(null);
            } else {
                // Node.js has no cache
                expect(second.headers.get('etag')).toBe(first.headers.get('etag'));
            }
        });

        it('v3 has no ETag and ignores If-Match', async () => {
            const id = await createFile();
            const meta = await req('GET', `/drive/v3/files/${id}`);
            expect(meta.headers.get('etag')).toBe(null);
            const media = await req('GET', `/drive/v3/files/${id}?alt=media`);
            expect(media.headers.get('etag')).toBe(null);

            const upload = await req('PATCH', `/upload/drive/v3/files/${id}?uploadType=media`, '{"a":1}', { 'If-Match': '"wrong"' });
            expect(upload.status).toBe(200);
        });
    });

    it('downloads an empty file with its own content type', async () => {
        const id = await createFile();
        expect((await (await getMeta(id)).json()).fileSize).toBe('0');
        const media = await getMedia(id);
        expect(media.status).toBe(200);
        expect(media.headers.get('content-type')).toBe('application/json');
        expect(await media.text()).toBe('');
    });

    it('creates several files with the same name in the same folder', async () => {
        const body = JSON.stringify({ name: randomName(), parents: [config.testFolderId] });
        const first = await req('POST', '/drive/v3/files', body);
        const second = await req('POST', '/drive/v3/files', body);
        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect((await first.json()).id).not.toBe((await second.json()).id);
    });

    it('compares names case-insensitive in queries', async () => {
        const name = randomName();
        const id = (await (await req('POST', '/drive/v3/files', JSON.stringify({
            name, parents: [config.testFolderId]
        }))).json()).id;
        const search = async (q: string) => {
            const query = encodeURIComponent(`${q} and '${config.testFolderId}' in parents and trashed = false`);
            const v3 = await (await req('GET', `/drive/v3/files?q=${query}&fields=files(id)&pageSize=1000`)).json();
            return v3.files.map((f: { id: string }) => f.id);
        };
        expect(await search(`name = '${name.toUpperCase()}'`)).toEqual([id]);
        expect(await search(`name != '${name.toUpperCase()}'`)).not.toContain(id);

        const v2Query = encodeURIComponent(`title = '${name.toUpperCase()}' and trashed = false`);
        const v2 = await (await req('GET', `/drive/v2/files?q=${v2Query}`)).json();
        expect(v2.items.map((f: { id: string }) => f.id)).toEqual([id]);
    });

    describe('errors', () => {
        const error = async (res: Response) => (await res.json()).error;

        it('412', async () => {
            const id = await createFile();
            const expected = {
                code: 412,
                message: 'Precondition Failed',
                errors: [{
                    message: 'Precondition Failed',
                    domain: 'global',
                    reason: 'conditionNotMet',
                    location: 'If-Match',
                    locationType: 'header'
                }]
            };
            expect(await error(await putMedia(id, '{}', '"wrong"'))).toEqual(expected);
            expect(await error(await req('DELETE', `/drive/v2/files/${id}`, undefined, { 'If-Match': '"wrong"' }))).toEqual(expected);
        });

        it('404', async () => {
            const id = randomName();
            const v2 = await req('GET', `/drive/v2/files/${id}`);
            expect(v2.status).toBe(404);
            expect(await error(v2)).toEqual({
                code: 404,
                message: `File not found: ${id}`,
                errors: [{
                    message: `File not found: ${id}`,
                    domain: 'global',
                    reason: 'notFound',
                    location: 'file',
                    locationType: 'other'
                }]
            });
            const v3 = await req('GET', `/drive/v3/files/${id}`);
            expect(v3.status).toBe(404);
            expect(await error(v3)).toEqual({
                code: 404,
                message: `File not found: ${id}.`,
                errors: [{
                    message: `File not found: ${id}.`,
                    domain: 'global',
                    reason: 'notFound',
                    location: 'fileId',
                    locationType: 'parameter'
                }]
            });
        });

        it('401 and 403 without valid credentials', async () => {
            for (const path of ['/drive/v3/files', '/drive/v2/files']) {
                const invalid = await fetch(config.baseUrl + path, { headers: { Authorization: 'Bearer invalid' } });
                expect(invalid.status).toBe(401);
                const body = await invalid.json();
                // a failed search has no files, which must not be mistaken for an empty result
                expect(body.files).toBe(undefined);
                expect(body.error.status).toBe('UNAUTHENTICATED');
                expect(body.error.errors).toEqual([{
                    message: 'Invalid Credentials',
                    domain: 'global',
                    reason: 'authError',
                    location: 'Authorization',
                    locationType: 'header'
                }]);

                const missing = await fetch(config.baseUrl + path);
                expect(missing.status).toBe(403);
                expect((await missing.json()).error.errors[0].reason).toBe('forbidden');
            }
        });
    });

    it('batch response format', async () => {
        const id = await createFile();
        const missingId = randomName();
        const boundary = 'batch_' + Math.random().toString(16).slice(2);
        const part = (path: string, contentId?: string) => `--${boundary}\r\n` +
            'Content-Type: application/http\r\n' +
            (contentId ? `Content-ID: <${contentId}>\r\n` : '') +
            `\r\nGET ${path}\r\n\r\n`;
        const res = await req(
            'POST',
            '/batch/drive/v3',
            part(`/drive/v3/files/${id}?fields=id`, 'item-0') + part(`/drive/v3/files/${missingId}?fields=id`) + `--${boundary}--`,
            { 'Content-Type': `multipart/mixed; boundary=${boundary}` }
        );
        expect(res.status).toBe(200);
        const responseBoundary = res.headers.get('content-type')!.split('boundary=')[1];
        const text = await res.text();

        // starts with an empty line, not with the boundary
        expect(text.startsWith(`\r\n--${responseBoundary}\r\n`)).toBe(true);
        expect(text.endsWith(`\r\n--${responseBoundary}--\r\n`)).toBe(true);

        const parts = text.split(`--${responseBoundary}`).slice(1, -1);
        expect(parts.length).toBe(2);
        expect(parts[0]).toContain('Content-ID: <response-item-0>\r\n');
        expect(parts[0]).toContain('HTTP/1.1 200 OK\r\n');
        expect(JSON.parse(parts[0].slice(parts[0].indexOf('{')))).toEqual({ id });
        expect(parts[1]).not.toContain('Content-ID');
        expect(parts[1]).toContain('HTTP/1.1 404 Not Found\r\n');
        expect(JSON.parse(parts[1].slice(parts[1].indexOf('{'))).error.message).toBe(`File not found: ${missingId}.`);
    });
});
