import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';

/**
 * Starts its own servers because simulateDelay is an option of startServer().
 * A server cannot be started in the browser.
 */
describe.skipIf(typeof window !== 'undefined')('simulateDelay', () => {
    const servers: Server[] = [];
    let delayed: string;
    let normal: string;

    async function start(simulateDelay?: boolean): Promise<string> {
        const { startServer } = await import('../src/index');
        const server = startServer(0, '127.0.0.1', { simulateDelay });
        servers.push(server);
        if (!server.listening) {
            await new Promise(resolve => server.once('listening', resolve));
        }
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    async function request(baseUrl: string, method: string, path: string, body?: string, headers: Record<string, string> = {}) {
        const start = performance.now();
        const res = await fetch(baseUrl + path, {
            method,
            headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json', ...headers },
            body
        });
        const text = await res.text();
        return { status: res.status, text, time: performance.now() - start };
    }

    // Timers can fire slightly early, and a busy machine answers later
    function expectTime(time: number, min: number, max: number) {
        expect(time).toBeGreaterThanOrEqual(min - 5);
        expect(time).toBeLessThan(max + 400);
    }

    const randomName = () => 'delay-' + Math.random().toString(36).substring(2);
    const create = (baseUrl: string) => request(baseUrl, 'POST', '/drive/v3/files', JSON.stringify({ name: randomName() }));

    beforeAll(async () => {
        delayed = await start(true);
        normal = await start();
    });

    afterAll(() => {
        servers.forEach(server => server.close());
    });

    it('should not delay by default', async () => {
        const res = await create(normal);
        expect(res.status).toBe(200);
        expect(res.time).toBeLessThan(400);
    });

    it('should delay each operation by its own time', async () => {
        const created = await create(delayed);
        expect(created.status).toBe(200);
        expectTime(created.time, 634, 967);
        const id = JSON.parse(created.text).id;

        const upload = await request(delayed, 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media`, '{"a":1}');
        expect(upload.status).toBe(200);
        expectTime(upload.time, 1131, 1432);

        const [get, download] = await Promise.all([
            request(delayed, 'GET', `/drive/v3/files/${id}`),
            request(delayed, 'GET', `/drive/v2/files/${id}?alt=media`)
        ]);
        expectTime(get.time, 223, 309);
        expectTime(download.time, 460, 932);
        expect(download.text).toBe('{"a":1}');

        const deleted = await request(delayed, 'DELETE', `/drive/v3/files/${id}`);
        expect(deleted.status).toBe(204);
        expectTime(deleted.time, 463, 738);
    });

    it('should use the times of failed requests', async () => {
        const [invalidToken, notFound] = await Promise.all([
            request(delayed, 'GET', '/drive/v3/files', undefined, { Authorization: 'Bearer wrong' }),
            request(delayed, 'DELETE', `/drive/v3/files/${randomName()}`)
        ]);
        expect(invalidToken.status).toBe(401);
        expectTime(invalidToken.time, 48, 62);
        expect(notFound.status).toBe(404);
        expectTime(notFound.time, 206, 321);
    });

    it('should delay a batch by the number of its parts', async () => {
        const parts = new Array(10).fill(0).map((_, i) => [
            '--b',
            'Content-Type: application/http',
            `Content-ID: <item-${i}>`,
            '',
            'POST /drive/v3/files HTTP/1.1',
            'Content-Type: application/json',
            '',
            JSON.stringify({ name: randomName() }),
            ''
        ].join('\r\n')).join('');
        const res = await request(delayed, 'POST', '/batch/drive/v3', parts + '--b--', { 'Content-Type': 'multipart/mixed; boundary=b' });
        expect(res.text.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(10);
        expectTime(res.time, 599 + 9 * 120, 907 + 9 * 120);
    });
});
