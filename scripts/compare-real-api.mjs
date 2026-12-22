/**
 * Sends the same requests to the mock and to the real Google Drive API,
 * from Node.js and from Chromium, and prints every difference.
 *
 *   npm run compare            (mock and real, Node.js and Chromium)
 *   npm run compare -- mock    (only the mock, needs no token)
 *   npm run compare -- --only=search,batch    (only some sections)
 *
 * Requires a GDRIVE_TOKEN with the scopes drive.file and drive.appdata in the .ENV file.
 * All files are created inside of one new folder that is deleted at the end,
 * the files in the appDataFolder are deleted one by one.
 * The appdata section also uses the optional tokens of SCOPE_TOKENS, which must be
 * from the same OAuth client, to compare the errors of other scopes.
 * The results are written to the git-ignored folder compare-results/.
 */
import fs from 'fs';
import http from 'http';
import path from 'path';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'compare-results');

/**
 * Runs in Node.js and, as a string, in the browser. Must not use anything from outside.
 */
async function probe({ base, token, only, scopeTokens = {} }) {
    const isBrowser = typeof window !== 'undefined';
    const results = {};
    const known = new Map();
    const run = Math.random().toString(36).slice(2, 10);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const enc = encodeURIComponent;
    const PRIVATE = ['emailAddress', 'displayName', 'permissionId', 'picture', 'photoLink', 'ownerNames', 'lastModifyingUserName', 'domain_'];
    const label = (id, name) => { if (id) known.set(id, `<${name}>`); return id; };
    const normalize = text => {
        for (const [id, name] of known) text = text.split(id).join(name);
        return text.split(run).join('<run>').split(base).join('<base>');
    };
    const clean = value => JSON.parse(JSON.stringify(value, (k, v) => PRIVATE.includes(k) ? '<private>' : v) ?? 'null');

    async function call(name, method, url, body, headers = {}, opt = {}) {
        const h = { ...(opt.noAuth ? {} : { Authorization: `Bearer ${opt.token || token}` }), ...headers };
        if (body !== undefined && typeof body === 'object' && !(body instanceof Uint8Array)) {
            body = JSON.stringify(body);
            h['Content-Type'] ??= 'application/json';
        }
        if (!isBrowser) h.Origin = 'http://localhost:8080';
        const start = performance.now();
        let res, buffer;
        for (let attempt = 0; ; attempt++) {
            try {
                res = await fetch(url.startsWith('http') ? url : base + url, { method, headers: h, body, cache: 'no-store', redirect: opt.redirect || 'follow' });
                buffer = await res.arrayBuffer();
                break;
            } catch (e) {
                // Only repeat requests that change nothing
                if (attempt < 2 && method === 'GET' && !opt.noRetry) { await sleep(500); continue; }
                const failed = { status: 0, threw: String(e.message), headers: {}, text: '' };
                if (name) results[name] = { request: normalize(`${method} ${url}`), ...failed };
                return failed;
            }
        }
        const text = new TextDecoder().decode(buffer);
        let json;
        try { json = JSON.parse(text); } catch { /* no json */ }
        const ret = { status: res.status, headers: Object.fromEntries(res.headers), text, json, ms: Math.round(performance.now() - start), bytes: buffer.byteLength };
        if (name) {
            const shown = json !== undefined ? clean(json) : text.slice(0, 1500);
            results[name] = {
                request: normalize(`${method} ${url}`).slice(0, 300),
                requestHeaders: Object.keys(headers).length ? JSON.parse(normalize(JSON.stringify(headers))) : undefined,
                status: res.status,
                ms: ret.ms,
                headers: JSON.parse(normalize(JSON.stringify(ret.headers))),
                body: json !== undefined ? JSON.parse(normalize(JSON.stringify(shown))) : normalize(shown)
            };
        }
        return ret;
    }
    const note = (name, value) => { results[name] = { value: typeof value === 'string' ? normalize(value) : JSON.parse(normalize(JSON.stringify(value ?? null))) }; };
    const FOLDER = 'application/vnd.google-apps.folder';
    const JSON_TYPE = { 'Content-Type': 'application/json' };

    const top = await call('create folder', 'POST', '/drive/v3/files', { name: `mock-compare-${run}`, mimeType: FOLDER });
    if (top.status !== 200) throw new Error(`cannot create test folder: ${top.status} ${top.text}`);
    const F = label(top.json.id, 'folder');
    const create = async (name, extra = {}) => {
        const r = await call('', 'POST', '/drive/v3/files', { name, mimeType: 'application/json', parents: [F], ...extra });
        if (r.status !== 200) throw new Error(`create ${name}: ${r.status} ${r.text}`);
        return r.json.id;
    };
    const folder = (name, parent = F) => create(name, { mimeType: FOLDER, parents: [parent] });
    const put = (name, id, body, headers = {}) => call(name, 'PUT', `/upload/drive/v2/files/${id}?uploadType=media`, body, { ...JSON_TYPE, ...headers });
    const metaV2 = async id => (await call('', 'GET', `/drive/v2/files/${id}`)).json;
    const metaV3 = async id => (await call('', 'GET', `/drive/v3/files/${id}?fields=*`)).json;

    const sections = {
        async headers() {
            const id = label(await create('headers.json'), 'file');
            await put('upload v2 PUT media', id, '{"a":1}');
            await call('get v2', 'GET', `/drive/v2/files/${id}`);
            await call('get v3', 'GET', `/drive/v3/files/${id}`);
            await call('get v3 fields=*', 'GET', `/drive/v3/files/${id}?fields=*`);
            await call('get v2 fields', 'GET', `/drive/v2/files/${id}?fields=id,fileSize,mimeType,title,etag`);
            await call('download v2', 'GET', `/drive/v2/files/${id}?alt=media`);
            await call('download v3', 'GET', `/drive/v3/files/${id}?alt=media`);
            await call('about v3 without fields', 'GET', '/drive/v3/about');
            await call('about v3 fields', 'GET', '/drive/v3/about?fields=kind');
            for (const [name, method, url, requestHeaders] of [
                ['v3 GET', 'GET', `/drive/v3/files/${id}`, 'authorization'],
                ['v2 PUT upload', 'PUT', `/upload/drive/v2/files/${id}?uploadType=media`, 'authorization,content-type,if-match'],
                ['v2 DELETE', 'DELETE', `/drive/v2/files/${id}`, 'authorization,if-match'],
                ['batch', 'POST', '/batch/drive/v3', 'authorization,content-type']
            ]) {
                if (!isBrowser) await call(`preflight ${name}`, 'OPTIONS', url, undefined, { 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': requestHeaders }, { noAuth: true });
            }
        },

        async etags() {
            const id = label(await create('etags.json'), 'file');
            const first = await metaV2(id);
            await put('If-Match * on v2 PUT upload', id, '{"a":1}', { 'If-Match': '*' });
            await put('If-Match old on v2 PUT upload', id, '{"a":2}', { 'If-Match': first.etag });
            const variant = async (name, make) => put(name, id, '{"a":3}', { 'If-Match': make((await metaV2(id)).etag) });
            await variant('If-Match without quotes', e => e.replace(/"/g, ''));
            await variant('If-Match weak', e => 'W/' + e);
            await variant('If-Match list with the correct etag', e => `"wrong", ${e}`);
            await variant('If-Match empty string', () => '""');
            await call('If-Match old on v2 PATCH', 'PATCH', `/drive/v2/files/${id}`, { title: 'x.json' }, { 'If-Match': first.etag });
            await call('If-Match old on v2 PUT', 'PUT', `/drive/v2/files/${id}`, { title: 'x.json' }, { 'If-Match': first.etag });
            await call('If-Match * on v2 PATCH', 'PATCH', `/drive/v2/files/${id}`, { title: 'y.json' }, { 'If-Match': '*' });
            await call('If-Match ok on v2 PATCH', 'PATCH', `/drive/v2/files/${id}`, { title: 'z.json' }, { 'If-Match': (await metaV2(id)).etag });
            await call('If-Match old on v3 PATCH', 'PATCH', `/drive/v3/files/${id}`, { name: 'v3.json' }, { 'If-Match': first.etag });
            await call('If-Match old on v3 upload', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media`, '{"a":4}', { ...JSON_TYPE, 'If-Match': first.etag });
            await call('If-Match old on v2 GET', 'GET', `/drive/v2/files/${id}`, undefined, { 'If-Match': first.etag });
            await call('If-Match old on v2 trash', 'POST', `/drive/v2/files/${id}/trash`, undefined, { 'If-Match': first.etag });
            await call('', 'PATCH', `/drive/v3/files/${id}`, { trashed: false });
            await call('If-Match * on unknown file', 'PATCH', '/drive/v2/files/doesnotexist', { title: 'x' }, { 'If-Match': '*' });
            const etag = (await metaV2(id)).etag;
            await call('If-None-Match on v2 metadata', 'GET', `/drive/v2/files/${id}`, undefined, { 'If-None-Match': etag });
            await call('If-None-Match * on v2 metadata', 'GET', `/drive/v2/files/${id}`, undefined, { 'If-None-Match': '*' });
            await call('If-None-Match * on v3 metadata', 'GET', `/drive/v3/files/${id}`, undefined, { 'If-None-Match': '*' });
            await call('If-None-Match * on v3 download', 'GET', `/drive/v3/files/${id}?alt=media`, undefined, { 'If-None-Match': '*' });
            const media = (await call('', 'GET', `/drive/v2/files/${id}?alt=media`)).headers.etag;
            if (media) await call('If-None-Match on v2 download', 'GET', `/drive/v2/files/${id}?alt=media`, undefined, { 'If-None-Match': media });
            await put('If-None-Match * on v2 PUT upload', id, '{"a":5}', { 'If-None-Match': '*' });

            const etagOfFields = await call('v2 metadata fields without etag', 'GET', `/drive/v2/files/${id}?fields=id`);
            note('v2 fields=id has an etag header', !!etagOfFields.headers.etag);

            // Identical writes
            await put('', id, 'same');
            const a = await metaV2(id), a3 = await metaV3(id);
            await sleep(1100);
            await put('', id, 'same');
            const b = await metaV2(id), b3 = await metaV3(id);
            note('write identical content', { etag: a.etag !== b.etag, modifiedDate: a.modifiedDate !== b.modifiedDate, version: a3.version !== b3.version, headRevisionId: a3.headRevisionId !== b3.headRevisionId });
            await call('', 'PATCH', `/drive/v2/files/${id}`, { title: b.title });
            const c = await metaV2(id);
            note('write identical title', { etag: c.etag !== b.etag, modifiedDate: c.modifiedDate !== b.modifiedDate });
            await call('', 'PATCH', `/drive/v2/files/${id}`, { title: 'renamed.json' });
            const d = await metaV2(id);
            note('rename', { etag: c.etag !== d.etag, modifiedDate: c.modifiedDate !== d.modifiedDate });

            const statuses = [];
            for (let i = 0; i < 4; i++) {
                const current = (await metaV2(id)).etag;
                statuses.push((await Promise.all([1, 2, 3].map(n => put('', id, `race ${n}`, { 'If-Match': current })))).map(r => r.status).sort().join(' '));
            }
            note('3 simultaneous writes with the same If-Match, 4 times', statuses);
            await call('If-Match old on v2 DELETE', 'DELETE', `/drive/v2/files/${id}`, undefined, { 'If-Match': first.etag });
            await call('If-Match * on v2 DELETE', 'DELETE', `/drive/v2/files/${id}`, undefined, { 'If-Match': '*' });
            const id3 = label(await create('v3delete.json'), 'file3');
            await call('If-Match wrong on v3 DELETE', 'DELETE', `/drive/v3/files/${id3}`, undefined, { 'If-Match': '"wrong"' });
        },

        async search() {
            const S = label(await folder('search'), 'search');
            const names = ['Alpha Beta.json', 'alpha2', "it's", 'back\\slash', 'foo_bar-baz.txt', 'Übergröße', 'plain'];
            const ids = [];
            for (const name of names) {
                ids.push(await create(name, { parents: [S], mimeType: name === 'plain' ? 'text/plain' : 'application/json' }));
                await sleep(30);
            }
            ids.push(await create('sub', { parents: [S], mimeType: FOLDER }));
            const time = (await metaV3(ids[3])).modifiedTime;
            const all = names.length + 1;
            for (let i = 0; i < 40; i++) {
                const l = await call('', 'GET', `/drive/v3/files?q=${enc(`'${S}' in parents`)}`);
                if (l.json?.files?.length === all) break;
                await sleep(500);
            }
            const list = async (name, q, extra = '', v2 = false) => {
                const r = await call('', 'GET', `/drive/${v2 ? 'v2' : 'v3'}/files?q=${enc(q)}${extra}`);
                const items = r.json?.files || r.json?.items;
                results[name] = { request: normalize(`${v2 ? 'v2 ' : ''}q=${q} ${extra}`), status: r.status, value: items ? items.map(f => f.name || f.title) : r.json ?? r.text.slice(0, 300) };
                if (items && !extra.includes('orderBy')) results[name].value.sort();
                return r;
            };
            const inS = `'${S}' in parents`;
            const queries = [
                "name = 'alpha beta.json'", "name='alpha2'", "name  =  'alpha2'", "name = 'Alpha'", "name != 'alpha2'", "not name = 'alpha2'", "not name contains 'alpha'",
                "name contains 'alp'", "name contains 'ALP'", "name contains 'lpha'", "name contains 'beta'", "name contains 'bet'", "name contains 'alpha be'", "name contains 'beta alpha'", "name contains 'json'", "name contains '.json'",
                "name contains 'foo_b'", "name contains 'bar'", "name contains 'baz'", "name contains 'foo'", "name contains 'txt'", "name contains ''", "name = ''", "name contains 'über'", "name contains 'uber'", "name = 'ubergrosse'",
                "name = 'it\\'s'", "name contains 'it\\'s'", "name = 'it's'", "name = 'back\\\\slash'", "name = 'back\\slash'", 'name = "alpha2"',
                'trashed = false', 'trashed=false', 'trashed = true', 'trashed != true', "trashed = 'false'", 'trashed = FALSE', 'trashed', 'not trashed',
                "mimeType = 'text/plain'", "mimeType = 'TEXT/PLAIN'", "mimeType != 'text/plain'", "mimeType contains 'text'", "mimeType contains 'plain'", "mimeType contains 'application/'", `mimeType = '${FOLDER}'`,
                `modifiedTime > '${time}'`, `modifiedTime >= '${time}'`, `modifiedTime < '${time}'`, `modifiedTime <= '${time}'`, `modifiedTime = '${time}'`, `modifiedTime != '${time}'`, `createdTime > '${time}'`, `createdTime <= '${time}'`, "modifiedTime > 'nodate'", "modifiedTime > '2012-06-04T12:00:00'", "modifiedTime > '2012-06-04'",
                "name > 'b'", "name in 'alpha2'", "foo = 'x'", "title = 'alpha2'", "id = 'x'", 'starred = false', "size > 0", "name LIKE 'x'",
                "name = 'alpha2' or name = 'plain'", "(name = 'alpha2' or name = 'plain')", "name = 'alpha2' OR name = 'plain'"
            ];
            for (let i = 0; i < queries.length; i += 6) {
                await Promise.all(queries.slice(i, i + 6).map(q => list(`q ${q.replace(time, '<time>')}`, `${inS} and (${q})`)));
            }
            const raw = {
                'q raw and without parens': `${inS} and name = 'alpha2' or name = 'nothing-${run}'`,
                'q raw uppercase AND': `${inS} AND name = 'alpha2'`,
                'q raw trailing and': `${inS} and `,
                'q raw missing paren': `(${inS}`,
                'q raw garbage': 'garbage',
                'q raw spaces': '   ',
                'q raw empty': '',
                'q raw unknown parent': "'doesnotexist' in parents",
                'q raw name in parents reversed': `parents in '${S}'`,
                'q raw double quoted parent': `"${S}" in parents`
            };
            await Promise.all(Object.entries(raw).filter(([n]) => !/empty|spaces/.test(n)).map(([n, q]) => list(n, q)));
            note('q raw empty status', (await call('', 'GET', '/drive/v3/files?q=&pageSize=1')).status);
            note('q raw spaces status', (await call('', 'GET', '/drive/v3/files?q=%20%20&pageSize=1')).status);
            await call('q invalid response', 'GET', `/drive/v3/files?q=${enc("foo = 'x'")}`);
            await call('q invalid response v2', 'GET', `/drive/v2/files?q=${enc("foo = 'x'")}`);

            for (const q of ["title = 'alpha2'", "title='alpha2'", "title contains 'alp'", "title contains 'lpha'", "name = 'alpha2'", "title != 'alpha2'", "title = 'alpha2' or title = 'plain'", "not title = 'alpha2'", 'trashed=false', "mimeType != 'text/plain'", `modifiedDate > '${time}'`, `modifiedTime > '${time}'`]) {
                await list(`v2 q ${q.replace(time, '<time>')}`, `${inS} and (${q})`, '', true);
            }

            const orders = ['name', 'name desc', 'name asc', 'name_natural', 'createdTime', 'createdTime asc', 'createdTime desc', 'modifiedTime', 'modifiedTime desc', 'modifiedByMeTime', 'viewedByMeTime', 'recency', 'recency desc', 'folder', 'folder,name', 'folder desc,name desc', 'quotaBytesUsed', 'starred', 'sharedWithMeTime', 'foo', 'size', 'id', 'mimeType', 'name sideways', 'name DESC', 'NAME', 'name,', ',name', 'name , createdTime', '', 'title', 'createdDate'];
            for (let i = 0; i < orders.length; i += 6) {
                await Promise.all(orders.slice(i, i + 6).map(o => list(`orderBy ${o}`, inS, `&orderBy=${enc(o)}`)));
            }
            for (const o of ['title', 'title desc', 'createdDate asc', 'modifiedDate', 'name', 'foo']) await list(`v2 orderBy ${o}`, inS, `&orderBy=${enc(o)}`, true);
            await call('orderBy invalid response', 'GET', `/drive/v3/files?q=${enc(inS)}&orderBy=foo`);

            for (const p of ['0', '-1', '1', '2', '1000', '1001', '5000', 'abc', '']) {
                const r = await call('', 'GET', `/drive/v3/files?q=${enc(inS)}&pageSize=${p}`);
                note(`pageSize ${p}`, { status: r.status, files: r.json?.files?.length, next: !!r.json?.nextPageToken, error: r.json?.error });
                const r2 = await call('', 'GET', `/drive/v2/files?q=${enc(inS)}&maxResults=${p}`);
                note(`v2 maxResults ${p}`, { status: r2.status, files: r2.json?.items?.length, next: !!r2.json?.nextPageToken, nextLink: !!r2.json?.nextLink, error: r2.json?.error });
            }
            const pages = [];
            let token_ = '';
            for (let i = 0; i < 6; i++) {
                const r = await call('', 'GET', `/drive/v3/files?q=${enc(inS)}&pageSize=3&orderBy=name${token_ ? '&pageToken=' + enc(token_) : ''}`);
                pages.push(r.json?.files?.length);
                if (i === 0 && r.json?.nextPageToken) {
                    const other = await call('', 'GET', `/drive/v3/files?q=${enc(inS + ' and trashed = false')}&pageSize=3&orderBy=name&pageToken=${enc(r.json.nextPageToken)}`);
                    note('pageToken with another q', { status: other.status, files: other.json?.files?.length, error: other.json?.error });
                }
                token_ = r.json?.nextPageToken;
                if (!token_) break;
            }
            note('pages of 3', pages);
            await call('pageToken invalid', 'GET', `/drive/v3/files?q=${enc(inS)}&pageToken=invalid`);
            await call('v2 pageToken invalid', 'GET', `/drive/v2/files?q=${enc(inS)}&pageToken=invalid`);
            await call('list v3 default fields', 'GET', `/drive/v3/files?q=${enc(`${inS} and name = 'plain'`)}`);
            await call('list v3 no results', 'GET', `/drive/v3/files?q=${enc(`${inS} and name = 'nothing'`)}`);
            await call('list v3 fields with nextPageToken', 'GET', `/drive/v3/files?q=${enc(inS)}&pageSize=1&orderBy=name&fields=${enc('nextPageToken,files(name)')}`);
            await call('list v3 fields without nextPageToken', 'GET', `/drive/v3/files?q=${enc(inS)}&pageSize=1&orderBy=name&fields=${enc('files(name)')}`);
            const l2 = await call('list v2 default fields', 'GET', `/drive/v2/files?q=${enc(`${inS} and title = 'plain'`)}`);
            if (l2.json?.etag) await call('list v2 If-None-Match', 'GET', `/drive/v2/files?q=${enc(`${inS} and title = 'plain'`)}`, undefined, { 'If-None-Match': l2.json.etag });
            for (const f of ['foo', 'files(foo)', 'files(id', 'files/id', 'files(id,name),kind', '', 'files.id', 'files(etag)']) {
                const r = await call('', 'GET', `/drive/v3/files?q=${enc(`${inS} and name = 'plain'`)}&fields=${enc(f)}`);
                note(`fields ${f}`, { status: r.status, body: r.json?.files ? { ...r.json, files: r.json.files.map(x => Object.keys(x)) } : r.json });
            }

            // How long until a new file is found
            const visible = [];
            await Promise.all([1, 2, 3, 4, 5].map(async i => {
                const id = await create(`visible-${i}`, { parents: [S] });
                const start = performance.now();
                let first;
                for (let n = 0; n < 40; n++) {
                    const r = await call('', 'GET', `/drive/v3/files?q=${enc(`${inS} and name = 'visible-${i}' and trashed = false`)}`);
                    if (r.json?.files?.some(f => f.id === id)) { first = n; break; }
                    await sleep(200);
                }
                visible.push({ attempts: first === undefined ? 'never' : first + 1, ms: Math.round(performance.now() - start) });
            }));
            note('time until a new file is found (ignore)', visible);
            note('new file is found by the first search', visible.map(v => v.attempts === 1));
        },

        async names() {
            const N = label(await folder('names'), 'names');
            const cases = {
                missing: undefined, empty: '', spaces: '   ', 'outer spaces': '  a b  ', special: 'a/b\\c:d*e?f"g<h>i|j', newline: 'a\nb', tab: 'a\tb', nul: 'a\u0000b', control: 'a\u0001b', emoji: '😀', dots: '..', number: 123, boolean: true, 'null': null, array: ['a'],
                'length 255': 'x'.repeat(255), 'length 256': 'x'.repeat(256), 'length 1024': 'x'.repeat(1024), 'length 5000': 'x'.repeat(5000), 'length 32767': 'x'.repeat(32767), 'length 32768': 'x'.repeat(32768), 'length 40000': 'x'.repeat(40000), '20000 emojis': '😀'.repeat(20000)
            };
            await Promise.all(Object.entries(cases).map(async ([n, name]) => {
                const r = await call('', 'POST', '/drive/v3/files?fields=name,mimeType', { name, parents: [N] });
                const got = r.json?.name;
                note(`name ${n}`, { status: r.status, name: typeof got === 'string' && got.length > 60 ? `length ${got.length}` : got, mimeType: r.json?.mimeType, unchanged: got === name, error: JSON.stringify(r.json?.error)?.slice(0, 700) });
            }));
            for (const name of ['a.json', 'a.txt', 'a.unknownext']) {
                const r = await call('', 'POST', '/drive/v3/files?fields=name,mimeType', { name, parents: [N] });
                note(`default mimeType of ${name}`, r.json);
            }
            await call('create with unknown property', 'POST', '/drive/v3/files', { name: 'u', foo: 'bar', parents: [N] });
            await call('create with invalid mimeType', 'POST', '/drive/v3/files', { name: 'u', mimeType: 'nomime', parents: [N] });
            await call('create in unknown parent', 'POST', '/drive/v3/files', { name: 'u', parents: ['doesnotexist'] });
            await call('create in two parents', 'POST', '/drive/v3/files', { name: 'u', parents: [N, F] });
            const f = label(await create('parentfile', { parents: [N] }), 'parentfile');
            await call('create with a file as parent', 'POST', '/drive/v3/files', { name: 'u', parents: [f] });
            await call('create with invalid id', 'POST', '/drive/v3/files', { id: 'myownid', name: 'u', parents: [N] });
            const gen = await call('generateIds v3', 'GET', '/drive/v3/files/generateIds?count=2');
            await call('generateIds v2', 'GET', '/drive/v2/files/generateIds?maxResults=2');
            const gid = gen.json?.ids?.[0];
            if (gid) {
                label(gid, 'generated');
                await call('create with generated id', 'POST', '/drive/v3/files', { id: gid, name: 'g', parents: [N] });
                await call('create with used id', 'POST', '/drive/v3/files', { id: gid, name: 'g', parents: [N] });
            }
            const noParent = await call('', 'POST', '/drive/v3/files?fields=id,parents', { name: `no-parent-${run}` });
            note('create without parents has a parent', noParent.json?.parents?.length);
            if (noParent.json?.id) await call('', 'DELETE', `/drive/v3/files/${noParent.json.id}`);
            const v2 = await call('create v2 default', 'POST', '/drive/v2/files', { parents: [{ id: N }] });
            note('create v2 default title', v2.json?.title);
        },

        async times() {
            const id = label(await create('times.json'), 'file');
            const m3 = await metaV3(id), m2 = await metaV2(id);
            note('time formats', { createdTime: m3.createdTime.replace(/\d/g, '0'), modifiedTime: m3.modifiedTime.replace(/\d/g, '0'), modifiedDate: m2.modifiedDate.replace(/\d/g, '0'), v2SameAsV3: m2.modifiedDate === m3.modifiedTime, createdEqualsModified: m3.createdTime === m3.modifiedTime });
            for (const t of ['2020-01-02T03:04:05.678Z', '2020-01-02T03:04:05Z', '2020-01-02T03:04:05.678912Z', '2020-01-02T03:04:05+02:00', '2020-01-02', 'nodate', '2020-01-02T03:04:05']) {
                const r = await call('', 'PATCH', `/drive/v3/files/${id}?fields=modifiedTime`, { modifiedTime: t });
                note(`set modifiedTime ${t}`, { status: r.status, body: r.json });
            }
            const before = await metaV3(id);
            await call('patch v3 empty object', 'PATCH', `/drive/v3/files/${id}`, {});
            await call('patch v3 no body', 'PATCH', `/drive/v3/files/${id}`);
            const after = await metaV3(id);
            note('empty patch changes', { modifiedTime: before.modifiedTime !== after.modifiedTime, version: before.version !== after.version });
            await call('', 'PATCH', `/drive/v3/files/${id}`, { modifiedTime: '2020-01-02T03:04:05.678Z' });
            const starred = await call('', 'PATCH', `/drive/v3/files/${id}?fields=modifiedTime`, { starred: true });
            note('modifiedTime after starred', starred.json);
            const trashed = await call('', 'PATCH', `/drive/v3/files/${id}?fields=modifiedTime,trashed`, { trashed: true });
            note('modifiedTime after trashed', trashed.json);
            const renamed = await call('', 'PATCH', `/drive/v3/files/${id}?fields=modifiedTime`, { name: 'n.json' });
            note('rename sets modifiedTime to now', Date.now() - Date.parse(renamed.json?.modifiedTime) < 60000);
            const v2 = await call('', 'PATCH', `/drive/v2/files/${id}?fields=modifiedDate`, { modifiedDate: '2020-01-02T03:04:05.678Z' });
            note('v2 modifiedDate without setModifiedDate is stored', v2.json?.modifiedDate === '2020-01-02T03:04:05.678Z');
            const v2b = await call('', 'PATCH', `/drive/v2/files/${id}?fields=modifiedDate&setModifiedDate=true`, { modifiedDate: '2020-01-02T03:04:05.678Z' });
            note('v2 modifiedDate with setModifiedDate', v2b.json);
            const ro = await call('patch read-only field', 'PATCH', `/drive/v3/files/${id}`, { size: '5' });
            note('patch read-only status', ro.status);
        },

        async batch() {
            const B = label(await folder('batch'), 'batch');
            const id = label(await create('batch.json', { parents: [B] }), 'file');
            const part = (line, { body, contentId, headers = '' } = {}) => 'Content-Type: application/http\r\n' + (contentId ? `Content-ID: ${contentId}\r\n` : '') + `\r\n${line}\r\n${headers}` + (body ? `Content-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n` : '\r\n');
            const send = async (name, parts, { url = '/batch/drive/v3', headers = {}, raw, opt } = {}) => {
                const body = raw ?? parts.map(p => `--b1\r\n${p}`).join('') + '--b1--';
                const r = await call(name, 'POST', url, body, { 'Content-Type': 'multipart/mixed; boundary=b1', ...headers }, opt);
                const boundary = r.headers['content-type']?.split('boundary=')[1];
                if (boundary && results[name]) results[name].body = normalize(r.text.split(boundary).join('<boundary>')).slice(0, 6000);
                return r;
            };
            await send('batch get and 404', [part(`GET /drive/v3/files/${id}?fields=id,name`, { contentId: '<item-0>' }), part('GET /drive/v3/files/doesnotexist', { contentId: 'nobrackets' }), part(`GET /drive/v3/files/${id}`)]);
            await send('batch create', [part('POST /drive/v3/files?fields=name,mimeType,parents', { body: { name: 'new.json', mimeType: 'application/json', parents: [B] } }), part('POST /drive/v3/files?fields=name,mimeType', { body: { parents: [B] } })]);
            await send('batch patch', [part(`PATCH /drive/v3/files/${id}?fields=name,trashed`, { body: { name: 'batch2.json' } })]);
            await send('batch list with q', [part(`GET /drive/v3/files?q=${enc(`'${B}' in parents and name = 'batch2.json'`)}&fields=files(name)`)]);
            await send('batch invalid q', [part(`GET /drive/v3/files?q=${enc("foo = 'x'")}`)]);
            await send('batch alt=media', [part(`GET /drive/v3/files/${id}?alt=media`)]);
            await send('batch v2 in v3', [part(`GET /drive/v2/files/${id}?fields=id,title`)]);
            await send('batch v2 endpoint', [part(`GET /drive/v2/files/${id}?fields=id,title`)], { url: '/batch/drive/v2' });
            await send('batch upload', [part(`PATCH /upload/drive/v3/files/${id}?uploadType=media`, { body: { a: 1 } })]);
            await send('batch unknown url', [part('GET /drive/v3/foo')]);
            await send('batch foreign url', [part('GET /calendar/v3/calendars')]);
            await send('batch absolute url', [part(`GET https://www.googleapis.com/drive/v3/files/${id}?fields=id`)]);
            await send('batch about', [part('GET /drive/v3/about?fields=kind')]);
            await send('batch HTTP/1.1 in request line', [part(`GET /drive/v3/files/${id}?fields=id HTTP/1.1`)]);
            await send('batch invalid json body', [part(`PATCH /drive/v3/files/${id}`, { headers: 'Content-Type: application/json\r\n\r\n{invalid\r\n' })]);
            await send('batch garbage part', ['Content-Type: application/http\r\n\r\ngarbage\r\n', part(`GET /drive/v3/files/${id}?fields=id`)]);
            await send('batch part with other content type', [`Content-Type: text/plain\r\n\r\nGET /drive/v3/files/${id}?fields=id\r\n\r\n`]);
            await send('batch LF only', undefined, { raw: `--b1\nContent-Type: application/http\n\nGET /drive/v3/files/${id}?fields=id\n\n--b1--` });
            await send('batch quoted boundary', [part(`GET /drive/v3/files/${id}?fields=id`)], { headers: { 'Content-Type': 'multipart/mixed; boundary="b1"' } });
            await send('batch without parts', undefined, { raw: '--b1--' });
            await send('batch empty body', undefined, { raw: '' });
            await send('batch wrong boundary', [part(`GET /drive/v3/files/${id}?fields=id`)], { headers: { 'Content-Type': 'multipart/mixed; boundary=other' } });
            await send('batch without boundary', [part(`GET /drive/v3/files/${id}?fields=id`)], { headers: { 'Content-Type': 'multipart/mixed' } });
            await send('batch wrong content type', [part(`GET /drive/v3/files/${id}?fields=id`)], { headers: { 'Content-Type': 'application/json' } });
            await send('batch without token', [part(`GET /drive/v3/files/${id}?fields=id`)], { opt: { noAuth: true } });
            await send('batch invalid token', [part(`GET /drive/v3/files/${id}?fields=id`)], { headers: { Authorization: 'Bearer invalid' } });
            await send('batch invalid token in one part', [part(`GET /drive/v3/files/${id}?fields=id`, { headers: 'Authorization: Bearer invalid\r\n' }), part(`GET /drive/v3/files/${id}?fields=id`)]);
            await send('batch old endpoint /batch', [part(`GET /drive/v3/files/${id}?fields=id`)], { url: '/batch' });
            for (const count of [100, 101]) {
                const r = await send(`batch with ${count} parts`, Array.from({ length: count }, () => part('GET /drive/v3/files/doesnotexist?fields=id')));
                results[`batch with ${count} parts`].body = r.status === 200 ? r.text.match(/HTTP\/1.1 \d+/g)?.length + ' parts' : r.text.slice(0, 600);
            }
            const d = await create('d.json', { parents: [B] });
            await send('batch delete', [part(`DELETE /drive/v3/files/${d}`)]);
            // RxDB uses a boundary in the header, the response tells its own one
            const order = await send('', [part(`GET /drive/v3/files/${id}?fields=id`, { contentId: '<a>' }), part(`GET /drive/v3/files/${B}?fields=id`, { contentId: '<b>' }), part('GET /drive/v3/files/doesnotexist', { contentId: '<c>' })]);
            note('batch response order', order.text.match(/Content-ID: .*/g));
        },

        async errors() {
            const id = label(await create('errors.json'), 'file');
            const variants = { empty: 'Bearer ', basic: 'Basic abc', 'only token': 'invalid', lowercase: 'bearer ' + token };
            for (const [n, a] of Object.entries(variants)) await call(`auth ${n}`, 'GET', `/drive/v3/files/${id}?fields=id`, undefined, { Authorization: a });
            await call('auth invalid v3', 'GET', `/drive/v3/files/${id}`, undefined, { Authorization: 'Bearer invalid' });
            await call('auth invalid v2 upload', 'PUT', `/upload/drive/v2/files/${id}?uploadType=media`, '{}', { ...JSON_TYPE, Authorization: 'Bearer invalid' });
            await call('auth missing v3 get', 'GET', `/drive/v3/files/${id}`, undefined, {}, { noAuth: true });
            await call('auth missing v3 list', 'GET', '/drive/v3/files', undefined, {}, { noAuth: true });
            await call('auth missing v3 create', 'POST', '/drive/v3/files', { name: 'x' }, {}, { noAuth: true });
            await call('auth missing v2 upload', 'PUT', `/upload/drive/v2/files/${id}?uploadType=media`, '{}', JSON_TYPE, { noAuth: true });
            await call('auth missing v2 delete', 'DELETE', `/drive/v2/files/${id}`, undefined, {}, { noAuth: true });
            const x = 'doesnotexist';
            for (const [n, m, u, b] of [
                ['v3 patch', 'PATCH', `/drive/v3/files/${x}`, { name: 'a' }], ['v3 delete', 'DELETE', `/drive/v3/files/${x}`], ['v3 download', 'GET', `/drive/v3/files/${x}?alt=media`], ['v3 upload', 'PATCH', `/upload/drive/v3/files/${x}?uploadType=media`, 'a'],
                ['v2 put', 'PUT', `/drive/v2/files/${x}`, { title: 'a' }], ['v2 delete', 'DELETE', `/drive/v2/files/${x}`], ['v2 download', 'GET', `/drive/v2/files/${x}?alt=media`], ['v2 upload', 'PUT', `/upload/drive/v2/files/${x}?uploadType=media`, 'a'], ['v2 trash', 'POST', `/drive/v2/files/${x}/trash`]
            ]) await call(`404 ${n}`, m, u, b, typeof b === 'string' ? { 'Content-Type': 'text/plain' } : {});
            await call('unknown path v3', 'GET', '/drive/v3/foo');
            await call('unknown method v3', 'PUT', `/drive/v3/files/${id}`, { name: 'a' });
            await call('invalid json v3 create', 'POST', '/drive/v3/files', '{invalid', JSON_TYPE);
            await call('invalid json v3 patch', 'PATCH', `/drive/v3/files/${id}`, '{invalid', JSON_TYPE);
            await call('invalid json v2 patch', 'PATCH', `/drive/v2/files/${id}`, '{invalid', JSON_TYPE);
            await call('json array body', 'PATCH', `/drive/v3/files/${id}`, '[]', JSON_TYPE);
            await call('body with text/plain', 'PATCH', `/drive/v3/files/${id}`, '{"name":"plain.json"}', { 'Content-Type': 'text/plain' });
            await call('invalid fields', 'GET', `/drive/v3/files/${id}?fields=foo`);
            await call('invalid fields v2', 'GET', `/drive/v2/files/${id}?fields=foo`);
            await call('fields etag v3', 'GET', `/drive/v3/files/${id}?fields=id,etag`);
            await call('unknown parameter', 'GET', `/drive/v3/files/${id}?foo=bar`);
            await call('changes v3 without pageToken', 'GET', '/drive/v3/changes');
            await call('changes v3 invalid pageToken', 'GET', '/drive/v3/changes?pageToken=invalid');
            const start = (await call('startPageToken v3', 'GET', '/drive/v3/changes/startPageToken')).json?.startPageToken;
            await call('changes v3 without changes', 'GET', `/drive/v3/changes?pageToken=${start}`);
        },

        async uploads() {
            const U = label(await folder('uploads'), 'uploads');
            const temp = [];
            const keep = r => { if (r.json?.id) { label(r.json.id, 'upload'); temp.push(r.json.id); } return r; };
            keep(await call('upload v3 POST media', 'POST', '/upload/drive/v3/files?uploadType=media', '{"a": 1}', JSON_TYPE));
            keep(await call('upload v3 POST media without content type fields', 'POST', '/upload/drive/v3/files?uploadType=media&fields=id,name,mimeType,size', new Uint8Array([1, 2, 255])));
            keep(await call('upload v2 POST media', 'POST', '/upload/drive/v2/files?uploadType=media', '{"a": 1}', JSON_TYPE));
            const multipart = (meta, content, type = 'application/json', end = '--b1--') => `--b1\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${typeof meta === 'string' ? meta : JSON.stringify(meta)}\r\n--b1\r\n${type ? `Content-Type: ${type}\r\n` : ''}\r\n${content}\r\n${end}`;
            const MP = { 'Content-Type': 'multipart/related; boundary=b1' };
            const m = keep(await call('upload v3 multipart', 'POST', '/upload/drive/v3/files?uploadType=multipart', multipart({ name: 'm.json', mimeType: 'application/json', parents: [U] }, '{"a": 1}'), MP));
            note('multipart content is not changed', (await call('', 'GET', `/drive/v3/files/${m.json?.id}?alt=media`)).text);
            const lines = keep(await call('', 'POST', '/upload/drive/v3/files?uploadType=multipart', multipart({ name: 'l.txt', parents: [U] }, 'a\r\n\r\nb\r\n', 'text/plain'), MP));
            note('multipart content with empty lines', (await call('', 'GET', `/drive/v3/files/${lines.json?.id}?alt=media`)).text);
            keep(await call('upload v3 multipart mime from part', 'POST', '/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size', multipart({ name: 'm', parents: [U] }, 'abc', 'text/plain'), MP));
            keep(await call('upload v3 multipart metadata and part differ', 'POST', '/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size', multipart({ name: 'm', mimeType: 'application/json', parents: [U] }, 'abc', 'text/plain'), MP));
            keep(await call('upload v3 multipart without name', 'POST', '/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size', multipart({ parents: [U] }, 'abc', ''), MP));
            keep(await call('upload v3 multipart invalid json', 'POST', '/upload/drive/v3/files?uploadType=multipart', multipart('{invalid', 'abc'), MP));
            keep(await call('upload v3 multipart one part', 'POST', '/upload/drive/v3/files?uploadType=multipart', `--b1\r\nContent-Type: application/json\r\n\r\n{"name":"one","parents":["${U}"]}\r\n--b1--`, MP));
            keep(await call('upload v3 multipart no boundary', 'POST', '/upload/drive/v3/files?uploadType=multipart', multipart({ name: 'm', parents: [U] }, 'abc'), { 'Content-Type': 'multipart/related' }));
            keep(await call('upload v3 multipart wrong content type', 'POST', '/upload/drive/v3/files?uploadType=multipart', multipart({ name: 'm', parents: [U] }, 'abc'), JSON_TYPE));
            keep(await call('upload v3 multipart form-data type', 'POST', '/upload/drive/v3/files?uploadType=multipart', multipart({ name: 'm', parents: [U] }, 'abc'), { 'Content-Type': 'multipart/mixed; boundary=b1' }));
            keep(await call('upload v3 unknown uploadType', 'POST', '/upload/drive/v3/files?uploadType=foo', '{"a":1}', JSON_TYPE));
            keep(await call('upload v3 without uploadType', 'POST', '/upload/drive/v3/files', '{"a":1}', JSON_TYPE));
            keep(await call('upload v2 multipart', 'POST', '/upload/drive/v2/files?uploadType=multipart&fields=id,title,mimeType,fileSize', multipart({ title: 'm2.json', mimeType: 'application/json', parents: [{ id: U }] }, '{"a": 1}'), MP));
            keep(await call('upload v2 POST If-None-Match *', 'POST', '/upload/drive/v2/files?uploadType=media', 'a', { 'Content-Type': 'text/plain', 'If-None-Match': '*' }));
            keep(await call('upload v3 to POST metadata url', 'POST', '/drive/v3/files?uploadType=media', '{"a":1}', JSON_TYPE));

            const id = label(await create('up.json', { parents: [U] }), 'file');
            await call('upload v3 PATCH media', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media`, '{ "a" : 1 }', JSON_TYPE);
            note('content is not changed', (await call('', 'GET', `/drive/v3/files/${id}?alt=media`)).text);
            await call('upload v3 PATCH media other type', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media&fields=mimeType,size,name`, 'abc', { 'Content-Type': 'text/plain' });
            await call('', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media`, new Uint8Array([0, 255, 128, 10]), { 'Content-Type': 'application/octet-stream' });
            const binary = await call('', 'GET', `/drive/v3/files/${id}?alt=media`);
            note('binary content length', binary.bytes);
            await call('upload v3 PATCH empty', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media&fields=size,md5Checksum`, '', JSON_TYPE);
            await call('upload v3 PATCH multipart', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=multipart&fields=name,mimeType,size`, multipart({ name: 'up2.json' }, '{"b":1}'), MP);
            await call('upload v2 PUT without uploadType', 'PUT', `/upload/drive/v2/files/${id}`, '{"b":2}', JSON_TYPE);
            await call('upload v2 PUT fields', 'PUT', `/upload/drive/v2/files/${id}?uploadType=media&fields=id,etag`, '{"b":2}', JSON_TYPE);
            await call('download range', 'GET', `/drive/v3/files/${id}?alt=media`, undefined, { Range: 'bytes=0-2' });

            // Resumable uploads
            for (const [n, method, url, meta] of [
                ['v3 create', 'POST', '/upload/drive/v3/files?uploadType=resumable', { name: 'r.txt', parents: [U] }],
                ['v2 update', 'PUT', `/upload/drive/v2/files/${id}?uploadType=resumable`, undefined],
                ['v3 update', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=resumable`, undefined]
            ]) {
                const init = await call(`resumable ${n} start`, method, url, meta, { 'X-Upload-Content-Type': 'text/plain' });
                const location = init.headers.location;
                note(`resumable ${n} location is readable`, !!location);
                if (!location) continue;
                const upload = new URL(location);
                note(`resumable ${n} location`, { path: normalize(upload.pathname), params: [...upload.searchParams].map(([k, v]) => k === 'upload_id' ? 'upload_id' : `${k}=${v}`) });
                results[`resumable ${n} start`].headers.location = '<location>';
                const secret = upload.searchParams.get('upload_id');
                if (secret) label(secret, 'upload_id');
                await call(`resumable ${n} status`, 'PUT', location, undefined, { 'Content-Range': 'bytes */*' }, { noAuth: true });
                keep(await call(`resumable ${n} upload without token`, 'PUT', location, 'hello', {}, { noAuth: true }));
                await call(`resumable ${n} status after end`, 'PUT', location, undefined, { 'Content-Range': 'bytes */5' }, { noAuth: true });
            }
            const chunked = await call('', 'POST', '/upload/drive/v3/files?uploadType=resumable&fields=id,size', { name: 'c.txt', parents: [U] });
            if (chunked.headers.location) {
                const url = chunked.headers.location, size = 256 * 1024;
                label(new URL(url).searchParams.get('upload_id'), 'upload_id');
                await call('resumable chunk 1', 'PUT', url, 'x'.repeat(size), { 'Content-Range': `bytes 0-${size - 1}/${size + 5}` }, { redirect: 'manual' });
                await call('resumable chunk status', 'PUT', url, undefined, { 'Content-Range': `bytes */${size + 5}` }, { redirect: 'manual' });
                keep(await call('resumable chunk 2', 'PUT', url, 'hello', { 'Content-Range': `bytes ${size}-${size + 4}/${size + 5}` }, { redirect: 'manual' }));
            }
            const small = await call('', 'POST', '/upload/drive/v3/files?uploadType=resumable', { name: 's.txt', parents: [U] });
            if (small.headers.location) {
                label(new URL(small.headers.location).searchParams.get('upload_id'), 'upload_id');
                await call('resumable chunk too small', 'PUT', small.headers.location, 'abc', { 'Content-Range': 'bytes 0-2/300000' }, { redirect: 'manual' });
            }
            const cancelled = await call('', 'POST', '/upload/drive/v3/files?uploadType=resumable', { name: 'x.txt', parents: [U] });
            if (cancelled.headers.location) {
                label(new URL(cancelled.headers.location).searchParams.get('upload_id'), 'upload_id');
                await call('resumable cancel', 'DELETE', cancelled.headers.location);
                await call('resumable upload after cancel', 'PUT', cancelled.headers.location, 'abc');
            }
            await call('resumable invalid upload_id', 'PUT', '/upload/drive/v3/files?uploadType=resumable&upload_id=invalid', 'abc');
            await call('resumable update unknown file', 'PATCH', '/upload/drive/v3/files/doesnotexist?uploadType=resumable');
            // Files that were created without a parent are not inside of the test folder
            await Promise.all(temp.map(t => call('', 'DELETE', `/drive/v3/files/${t}`)));
        },

        async contains() {
            const S = label(await folder('contains'), 'contains');
            const names = ['Hello World', 'camelCase', 'one-two_three.four', 'doc42x', 'WAL-abc-1700000000.json', 'zz', '10', '9', '_u', 'B', 'a', 'é', 'transaction.json'];
            for (const n of names) await create(n, { parents: [S] });
            const first = (await call('', 'GET', `/drive/v3/files?q=${enc(`'${S}' in parents and name = 'Hello World'`)}`)).json.files[0].id;
            await call('', 'PATCH', `/drive/v3/files/${first}`, { starred: true });
            const tokens = ['world hello', 'hello x', 'wor', 'orld', 'case', 'camel', 'two', 'three', 'four', 'two_three', 'one-two', 'one two', '-two', '_three', '.four', '42', 'x', 'doc4', 'WAL-', 'wal-abc', 'abc-17', '1700', '700', 'json', 'e', 'é', 'z', '_', '-', 'transaction.json', 'transaction.js', 'action.json', ' world ', 'h w'];
            await Promise.all(tokens.map(async t => {
                const r = await call('', 'GET', `/drive/v3/files?q=${enc(`'${S}' in parents and name contains '${t}'`)}`);
                note(`contains [${t}]`, r.json?.files?.map(f => f.name).sort() ?? r.json);
            }));
            for (const o of ['name', 'name_natural', 'name desc', 'name_natural desc']) {
                const r = await call('', 'GET', `/drive/v3/files?q=${enc(`'${S}' in parents`)}&orderBy=${enc(o)}`);
                note(`order of special names by ${o}`, r.json?.files?.map(f => f.name));
            }
            // Default order: created or modified last?
            const a = await create('order-a', { parents: [S] });
            await create('order-b', { parents: [S] });
            await call('', 'PATCH', `/drive/v3/files/${a}`, { description: 'changed' });
            for (const [v, u] of [['v3', ''], ['v2', '']]) {
                const r = await call('', 'GET', `/drive/${v}/files?q=${enc(`'${S}' in parents and ${v === 'v3' ? 'name' : 'title'} contains 'order'`)}${u}`);
                note(`default order ${v} after changing the first file`, (r.json?.files || r.json?.items)?.map(f => f.name || f.title));
            }
            for (const o of ['recency', 'viewedByMeTime', 'quotaBytesUsed', 'starred', 'modifiedTime desc', 'folder']) {
                const r = await call('', 'GET', `/drive/v3/files?q=${enc(`'${S}' in parents and name contains 'order'`)}&orderBy=${enc(o)}`);
                note(`order by ${o} after changing the first file`, r.json?.files?.map(f => f.name));
            }
            await call('', 'PATCH', `/drive/v3/files/${a}`, { trashed: true });
            const t = await call('', 'GET', `/drive/v3/files?q=${enc(`'${S}' in parents and name = 'order-a'`)}`);
            note('trashed files are listed without a trashed filter', t.json?.files?.length);
        },

        async limits() {
            const L = label(await folder('limits'), 'limits');
            // Binary search for the longest allowed name, in chars and with 2 and 3 byte chars
            for (const [n, c] of [['x', 'x'], ['umlaut', 'ü'], ['euro', '€'], ['emoji', '😀']]) {
                let ok = 1000, bad = 33000;
                while (bad - ok > 1) {
                    const mid = Math.floor((ok + bad) / 2);
                    const r = await call('', 'POST', '/drive/v3/files?fields=id', { name: c.repeat(mid), parents: [L] });
                    if (r.status === 200) ok = mid; else if (r.status === 400) bad = mid; else break;
                }
                note(`longest name of ${n}`, ok);
            }
        },

        async details() {
            const D = label(await folder('details'), 'details');
            const id = label(await create('details.json', { parents: [D] }), 'file');
            for (const [n, body] of Object.entries({ id: { id: 'x' }, 'same id': { id }, kind: { kind: 'drive#file' }, 'other kind': { kind: 'x' }, parents: { parents: [F] }, 'same parents': { parents: [D] }, createdTime: { createdTime: '2020-01-01T00:00:00Z' }, md5Checksum: { md5Checksum: 'x' }, version: { version: '9' }, webViewLink: { webViewLink: 'x' }, starred: { starred: true }, mimeType: { mimeType: 'text/plain' }, description: { description: 'd' }, appProperties: { appProperties: { a: 'b' } }, properties: { properties: { c: 'd' } }, trashed: { trashed: false }, explicitlyTrashed: { explicitlyTrashed: true }, originalFilename: { originalFilename: 'q' }, etag: { etag: 'x' }, content: { content: 'x' } })) {
                const p = await call('', 'PATCH', `/drive/v3/files/${id}?fields=id,name,mimeType,starred,createdTime,parents,trashed,version`, body);
                note(`patch ${n}`, { status: p.status, body: p.status === 200 ? { ...p.json, version: undefined, createdTime: p.json.createdTime?.startsWith('2020') } : p.json });
                const c = await call('', 'POST', '/drive/v3/files?fields=name,mimeType,starred,createdTime,parents,trashed,description,appProperties,properties', { name: 'c', parents: [D], ...body });
                note(`create with ${n}`, { status: c.status, body: c.status === 200 ? { ...c.json, createdTime: c.json.createdTime?.startsWith('2020') } : c.json });
            }
            // Versions and etags
            const v = label(await create('versions.json', { parents: [D] }), 'file');
            const state = async () => { const a = await metaV2(v), b = await metaV3(v); return { version: b.version, etag: a.etag, modified: b.modifiedTime }; };
            const log = {};
            let last = await state();
            note('version after create', last.version);
            for (const [n, fn] of Object.entries({
                starred: () => call('', 'PATCH', `/drive/v3/files/${v}`, { starred: true }),
                'starred again': () => call('', 'PATCH', `/drive/v3/files/${v}`, { starred: true }),
                description: () => call('', 'PATCH', `/drive/v3/files/${v}`, { description: 'x' }),
                modifiedTime: () => call('', 'PATCH', `/drive/v3/files/${v}`, { modifiedTime: '2021-01-01T00:00:00Z' }),
                'empty v3': () => call('', 'PATCH', `/drive/v3/files/${v}`, {}),
                'empty v2 patch': () => call('', 'PATCH', `/drive/v2/files/${v}`, {}),
                'empty v2 put': () => call('', 'PUT', `/drive/v2/files/${v}`, {}),
                'upload': () => put('', v, 'x'),
                trashed: () => call('', 'PATCH', `/drive/v3/files/${v}`, { trashed: true }),
                untrashed: () => call('', 'PATCH', `/drive/v3/files/${v}`, { trashed: false }),
                touch: () => call('', 'POST', `/drive/v2/files/${v}/touch`),
                'addParents+removeParents': () => call('', 'PATCH', `/drive/v3/files/${v}?addParents=${F}&removeParents=${D}`, {})
            })) {
                const r = await fn();
                const now = await state();
                log[n] = { status: r.status, version: Number(now.version) - Number(last.version), etag: now.etag !== last.etag, modified: now.modified !== last.modified };
                last = now;
            }
            note('effects of changes', log);
            await call('addParents without removeParents', 'PATCH', `/drive/v3/files/${id}?addParents=${F}&fields=parents`, {});
            await call('addParents unknown', 'PATCH', `/drive/v3/files/${id}?addParents=doesnotexist&removeParents=${D}&fields=parents`, {});
            await call('removeParents not a parent', 'PATCH', `/drive/v3/files/${id}?removeParents=${top.json.id.replace(/.$/, 'x')}&fields=parents`, {});
            await call('v2 addParents without removeParents', 'PATCH', `/drive/v2/files/${id}?addParents=${D}&fields=parents(id)`, {});
            // Default mime types by extension
            for (const e of ['json', 'txt', 'html', 'csv', 'xml', 'js', 'css', 'md', 'png', 'jpg', 'pdf', 'zip', 'bin', 'JSON', 'sqlite', 'log', 'yaml', 'ts']) {
                const r = await call('', 'POST', '/drive/v3/files?fields=mimeType', { name: `m.${e}`, parents: [D] });
                note(`mime of .${e}`, r.json?.mimeType);
            }
            const ren = await call('', 'PATCH', `/drive/v3/files/${id}?fields=mimeType`, { name: 'now.txt' });
            note('mime after rename', ren.json?.mimeType);
            for (const type of ['application/json; charset=utf-8', 'text/plain;charset=UTF-8', undefined, 'invalid']) {
                const u = await call('', 'PATCH', `/upload/drive/v3/files/${id}?uploadType=media&fields=mimeType`, new Uint8Array([97]), type ? { 'Content-Type': type } : {});
                note(`mime after upload with ${type}`, u.json);
            }
            await call('upload content to a folder', 'PATCH', `/upload/drive/v3/files/${D}?uploadType=media`, 'a', { 'Content-Type': 'text/plain' });
            await call('range invalid', 'GET', `/drive/v3/files/${id}?alt=media`, undefined, { Range: 'bytes=100-200' });
            await call('range suffix', 'GET', `/drive/v3/files/${id}?alt=media`, undefined, { Range: 'bytes=-1' });
            await call('If-None-Match other on v2 PUT upload', 'PUT', `/upload/drive/v2/files/${id}?uploadType=media&fields=id`, 'a', { 'If-None-Match': '"x"' });
            await call('If-None-Match other on v2 POST upload', 'POST', `/upload/drive/v2/files?uploadType=multipart&fields=title`, `--b1\r\nContent-Type: application/json\r\n\r\n{"title":"n","parents":[{"id":"${D}"}]}\r\n--b1\r\n\r\nx\r\n--b1--`, { 'If-None-Match': '"x"', 'Content-Type': 'multipart/related; boundary=b1' });
            await call('v3 copy', 'POST', `/drive/v3/files/${id}/copy?fields=name,mimeType,parents,size`, {});
            await call('v2 copy', 'POST', `/drive/v2/files/${id}/copy?fields=title,mimeType,fileSize`, {});
            await call('v2 create in unknown parent', 'POST', '/drive/v2/files', { title: 'x', parents: [{ id: 'doesnotexist' }] });
            await call('v2 create without parents', 'POST', '/drive/v2/files?fields=id,parents(isRoot)', { title: `np-${run}` }).then(r => r.json?.id && call('', 'DELETE', `/drive/v3/files/${r.json.id}`));
            await call('v2 list unknown parent', 'GET', `/drive/v2/files?q=${enc("'doesnotexist' in parents")}`);
            await call('v2 invalid date', 'PATCH', `/drive/v2/files/${id}?setModifiedDate=true`, { modifiedDate: 'nodate' });
            await call('v2 patch read-only', 'PATCH', `/drive/v2/files/${id}?fields=id`, { fileSize: '5', etag: 'x' });
            await call('v2 patch unknown property', 'PATCH', `/drive/v2/files/${id}?fields=id`, { foo: 1 });
            for (const f of ['id, name', 'id,id', 'parents/0', 'owners/kind', 'owners(kind)', 'capabilities/canEdit', '*,id', 'id,*', 'id,', 'id(foo)', 'name/foo', 'size', 'headRevisionId,version']) {
                const r = await call('', 'GET', `/drive/v3/files/${id}?fields=${enc(f)}`);
                note(`file fields ${f}`, r.status === 200 ? (Object.keys(r.json).length > 10 ? 'all' : Object.keys(r.json)) : r.json?.error?.message);
            }
            await call('about v3 user and quota', 'GET', '/drive/v3/about?fields=kind,user,storageQuota(usage)');
            await call('about v2', 'GET', '/drive/v2/about?fields=kind,etag,rootFolderId,user(kind)');
        },

        async changes() {
            const C = label(await folder('changes'), 'changes');
            await sleep(1500);
            const start = (await call('', 'GET', '/drive/v3/changes/startPageToken')).json.startPageToken;
            const id = label(await create('changed.json', { parents: [C] }), 'file');
            await call('', 'PATCH', `/drive/v3/files/${id}`, { name: 'changed2.json' });
            await put('', id, 'x');
            const del = label(await create('deleted.json', { parents: [C] }), 'deleted');
            await call('', 'DELETE', `/drive/v3/files/${del}`);
            await sleep(1500);
            const mine = c => c.fileId === id || c.fileId === del;
            const r = await call('', 'GET', `/drive/v3/changes?pageToken=${start}&pageSize=1000`);
            note('changes v3 of one changed and one deleted file', r.json?.changes?.filter(mine));
            note('changes v3 keys', Object.keys(r.json || {}).sort());
            const p = await call('', 'GET', `/drive/v3/changes?pageToken=${start}&pageSize=1`);
            note('changes v3 pageSize=1', { keys: Object.keys(p.json || {}).sort(), length: p.json?.changes?.length });
            const f = await call('', 'GET', `/drive/v3/changes?pageToken=${start}&fields=newStartPageToken,changes(fileId,removed)&includeRemoved=false&pageSize=1000`);
            note('changes v3 includeRemoved=false', f.json?.changes?.filter(mine));
            const v2 = await call('', 'GET', `/drive/v2/changes?pageToken=${start}&maxResults=1000`);
            note('changes v2 keys', Object.keys(v2.json || {}).sort());
            note('changes v2 items', v2.json?.items?.filter(mine).map(c => ({ ...c, id: 'x', file: c.file && Object.keys(c.file).length > 5 })));
            await call('changes v2 without pageToken', 'GET', '/drive/v2/changes?maxResults=1&fields=kind');
            await call('changes v2 startPageToken', 'GET', '/drive/v2/changes/startPageToken');
        },

        async propagation() {
            // How long until children of a trashed, untrashed or deleted folder change
            const delays = { trash: [], untrash: [], deleted: [], listed: [] };
            await Promise.all([1, 2, 3].map(async i => {
                const d = await folder(`propagation-${i}`);
                const child = await create('child', { parents: [d] });
                const until = async (fn, max) => {
                    const start = performance.now();
                    while (performance.now() - start < max) { if (await fn()) return Math.round(performance.now() - start); await sleep(250); }
                    return `not within ${max}`;
                };
                const trashed = async () => (await call('', 'GET', `/drive/v3/files/${child}?fields=trashed`)).json?.trashed;
                await call('', 'PATCH', `/drive/v3/files/${d}`, { trashed: true });
                delays.trash.push(await until(async () => await trashed() === true, base.includes('google') ? 12000 : 1000));
                await call('', 'PATCH', `/drive/v3/files/${d}`, { trashed: false });
                delays.untrash.push(await until(async () => await trashed() === false, base.includes('google') ? 12000 : 1000));
                await call('', 'DELETE', `/drive/v3/files/${d}`);
                delays.deleted.push(await until(async () => (await call('', 'GET', `/drive/v3/files/${child}`)).status === 404, base.includes('google') ? 25000 : 1000));
                delays.listed.push((await call('', 'GET', `/drive/v3/files?q=${enc(`'${d}' in parents`)}`)).status);
                await call('', 'DELETE', `/drive/v3/files/${child}`);
            }));
            note('propagation delays (ignore)', delays);
        },

        async folders() {
            const D = label(await folder('trashme'), 'dir'), sub = label(await folder('sub', D), 'sub');
            const child = label(await create('child.json', { parents: [D] }), 'child'), deep = label(await create('deep.json', { parents: [sub] }), 'deep');
            const flags = async () => {
                const r = {};
                for (const [n, i] of [['folder', D], ['sub', sub], ['child', child], ['deep', deep]]) {
                    const x = await call('', 'GET', `/drive/v3/files/${i}?fields=trashed,explicitlyTrashed`);
                    r[n] = x.status === 200 ? x.json : x.status;
                }
                for (const [n, q] of [['children', `'${D}' in parents`], ['children not trashed', `'${D}' in parents and trashed = false`], ['children trashed', `'${D}' in parents and trashed = true`], ['deep not trashed', `'${sub}' in parents and trashed = false`]]) {
                    const x = await call('', 'GET', `/drive/v3/files?q=${enc(q)}`);
                    r[n] = x.json?.files?.map(f => f.name).sort() ?? x.json;
                }
                return r;
            };
            await call('download a folder', 'GET', `/drive/v3/files/${D}?alt=media`);
            await call('download a folder v2', 'GET', `/drive/v2/files/${D}?alt=media`);
            await call('get folder v3 fields=*', 'GET', `/drive/v3/files/${D}?fields=*`);
            await call('get folder v2', 'GET', `/drive/v2/files/${D}`);
            await call('trash folder', 'PATCH', `/drive/v3/files/${D}?fields=trashed`, { trashed: true });
            note('after trashing a folder', await flags());
            await sleep(4000);
            note('4 seconds after trashing a folder', await flags());
            await call('download a file in a trashed folder', 'GET', `/drive/v3/files/${child}?alt=media`);
            await call('create in a trashed folder', 'POST', '/drive/v3/files?fields=trashed', { name: 'new', parents: [D] });
            await call('', 'PATCH', `/drive/v3/files/${D}`, { trashed: false });
            await sleep(3000);
            note('3 seconds after untrashing the folder', await flags());
            await call('delete folder', 'DELETE', `/drive/v3/files/${D}`);
            note('after deleting a folder', await flags());
            await sleep(5000);
            note('5 seconds after deleting a folder', await flags());
            await call('delete folder again', 'DELETE', `/drive/v3/files/${D}`);
            await call('create in a deleted folder', 'POST', '/drive/v3/files', { name: 'new', parents: [D] });
        },

        /**
         * The hidden folder of the app. Everything that is created in it is deleted at the end,
         * because deleting the test folder does not delete it.
         * scopeTokens runs some requests with tokens that have other scopes.
         */
        async appdata() {
            const A = 'appDataFolder';
            const created = [];
            const keep = (r, name) => { const id = r?.json?.id; if (id && !created.includes(id)) { label(id, name); created.push(id); } return r; };
            const n = name => `${name}-${run}`;
            const inA = (extra = {}) => ({ parents: [A], ...extra });
            const multipart = (meta, content) => `--b1\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--b1\r\nContent-Type: application/json\r\n\r\n${content}\r\n--b1--`;
            const MP = { 'Content-Type': 'multipart/related; boundary=b1' };
            const ofRun = items => items?.filter(f => (f.name || f.title || '').includes(run)).map(f => normalize(f.name || f.title)).sort();
            const list = async (name, params, { v2 = false, opt = {} } = {}) => {
                const r = await call('', 'GET', `/drive/${v2 ? 'v2' : 'v3'}/files?${params}&${v2 ? 'maxResults' : 'pageSize'}=1000`, undefined, {}, opt);
                const items = r.json?.files || r.json?.items;
                results[name] = { request: normalize(`${v2 ? 'v2 ' : ''}${decodeURIComponent(params)}`), status: r.status, value: items ? ofRun(items) : clean(r.json ?? r.text.slice(0, 300)) };
                if (!items) results[name].value = JSON.parse(normalize(JSON.stringify(results[name].value)));
                return r;
            };
            const part = (line, body) => 'Content-Type: application/http\r\n\r\n' + line + '\r\n' + (body ? `Content-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n` : '\r\n');
            const batch = async (name, parts, version = 'v3') => {
                const r = await call(name, 'POST', `/batch/drive/${version}`, parts.map(p => `--b1\r\n${p}`).join('') + '--b1--', { 'Content-Type': 'multipart/mixed; boundary=b1' });
                const boundary = r.headers['content-type']?.split('boundary=')[1];
                if (boundary && results[name]) results[name].body = normalize(r.text.split(boundary).join('<boundary>')).replace(/^Date: .*$/gm, 'Date: <date>').replace(/^Expires: .*$/gm, 'Expires: <date>').slice(0, 8000);
                return r;
            };
            const state = async id => {
                const r = await call('', 'GET', `/drive/v3/files/${id}?fields=parents,spaces,trashed`);
                return r.status === 200 ? r.json : r.status;
            };
            const startToken = (await call('', 'GET', '/drive/v3/changes/startPageToken')).json?.startPageToken;
            try {
                // The folder itself
                const root = await call('appdata v3 get alias', 'GET', `/drive/v3/files/${A}`);
                const AID = root.json?.id && root.json.id !== A ? label(root.json.id, 'appdata') : undefined;
                note('appdata id is well formed', AID ? /^[01][A-Za-z0-9_-]{18,}$/.test(AID) : null);
                note('appdata id length and prefix', AID ? { length: AID.length, prefix: AID.slice(0, 2) } : null);
                await call('appdata v3 get alias fields=*', 'GET', `/drive/v3/files/${A}?fields=*`);
                await call('appdata v3 get alias download', 'GET', `/drive/v3/files/${A}?alt=media`);
                await call('appdata v3 get lowercase alias', 'GET', `/drive/v3/files/appdatafolder`);
                await call('appdata v2 get alias', 'GET', `/drive/v2/files/${A}`);
                await call('appdata v2 get alias fields', 'GET', `/drive/v2/files/${A}?fields=id,title,mimeType,parents,spaces,appDataContents,labels`);
                await call('appdata v2 parents of alias', 'GET', `/drive/v2/files/${A}/parents`);
                if (AID) {
                    await call('appdata v3 get real id', 'GET', `/drive/v3/files/${AID}?fields=id,name,mimeType,parents,spaces,trashed`);
                    await call('appdata v2 get real id', 'GET', `/drive/v2/files/${AID}?fields=id,title,mimeType,parents,spaces,appDataContents`);
                }
                await call('appdata v3 empty patch of alias', 'PATCH', `/drive/v3/files/${A}?fields=id,name`, {});
                await call('appdata v3 generateIds', 'GET', `/drive/v3/files/generateIds?count=1&space=${A}&fields=kind,space`);
                await call('appdata v3 generateIds unknown space', 'GET', '/drive/v3/files/generateIds?count=1&space=foo&fields=kind,space');
                await call('appdata v2 generateIds', 'GET', `/drive/v2/files/generateIds?maxResults=1&space=${A}&fields=kind,space`);

                // Creating with the alias, with the id and in sub folders
                const fields3 = 'fields=id,name,mimeType,parents,spaces';
                const fields2 = 'fields=id,title,mimeType,parents(id,isRoot),spaces,appDataContents';
                const f1 = keep(await call('appdata v3 create', 'POST', `/drive/v3/files?${fields3}`, inA({ name: n('a.json'), mimeType: 'application/json' })), 'a')?.json?.id;
                const sub = keep(await call('appdata v3 create folder', 'POST', `/drive/v3/files?${fields3}`, inA({ name: n('sub'), mimeType: FOLDER })), 'sub')?.json?.id;
                const m = keep(await call('appdata v3 multipart', 'POST', `/upload/drive/v3/files?uploadType=multipart&${fields3},size`, multipart(inA({ name: n('m.json') }), '{"m":1}'), MP), 'm')?.json?.id;
                keep(await call('appdata v3 media upload', 'POST', `/upload/drive/v3/files?uploadType=media&${fields3}`, '{"m":0}', JSON_TYPE), 'media');
                const v2file = keep(await call('appdata v2 create', 'POST', `/drive/v2/files?${fields2}`, { title: n('v2.json'), parents: [{ id: A }] }), 'v2')?.json?.id;
                keep(await call('appdata v2 multipart', 'POST', `/upload/drive/v2/files?uploadType=multipart&${fields2}`, multipart({ title: n('m2.json'), parents: [{ id: A }] }, '{"m":2}'), MP), 'm2');
                for (const [version, url, meta] of [
                    ['v3', `/upload/drive/v3/files?uploadType=resumable&${fields3}`, inA({ name: n('r.txt') })],
                    ['v2', `/upload/drive/v2/files?uploadType=resumable&${fields2}`, { title: n('r2.txt'), parents: [{ id: A }] }]
                ]) {
                    const init = await call(`appdata resumable ${version} start`, 'POST', url, meta, { 'X-Upload-Content-Type': 'text/plain' });
                    if (results[`appdata resumable ${version} start`]?.headers?.location) results[`appdata resumable ${version} start`].headers.location = '<location>';
                    if (init.headers.location) keep(await call(`appdata resumable ${version} upload`, 'PUT', init.headers.location, 'hello', {}, { noAuth: true }), `r${version}`);
                }
                let deep;
                if (sub) {
                    deep = keep(await call('appdata v3 create in sub folder', 'POST', `/drive/v3/files?${fields3}`, { name: n('deep.json'), parents: [sub] }), 'deep')?.json?.id;
                    keep(await call('appdata v3 create folder in sub folder', 'POST', `/drive/v3/files?${fields3}`, { name: n('subsub'), parents: [sub], mimeType: FOLDER }), 'subsub');
                    keep(await call('appdata v2 create in sub folder', 'POST', `/drive/v2/files?${fields2}`, { title: n('deep2.json'), parents: [{ id: sub }] }), 'deep2');
                }
                if (AID) {
                    keep(await call('appdata v3 create with the real id', 'POST', `/drive/v3/files?${fields3}`, { name: n('real.json'), parents: [AID] }), 'real');
                    keep(await call('appdata v2 create with the real id', 'POST', `/drive/v2/files?${fields2}`, { title: n('real2.json'), parents: [{ id: AID }] }), 'real2');
                }
                keep(await call('appdata v3 create with alias and drive folder', 'POST', `/drive/v3/files?${fields3}`, { name: n('two.json'), parents: [A, F] }), 'two');
                keep(await call('appdata v3 create with lowercase alias', 'POST', `/drive/v3/files?${fields3}`, { name: n('lower.json'), parents: ['appdatafolder'] }), 'lower');
                const D = keep(await call('', 'POST', `/drive/v3/files?${fields3}`, { name: n('drive.json'), parents: [F] }), 'drivefile')?.json?.id;
                const DF = keep(await call('', 'POST', `/drive/v3/files?${fields3}`, { name: n('drivefolder'), parents: [F], mimeType: FOLDER }), 'drivefolder')?.json?.id;
                if (DF) keep(await call('appdata v3 create in appdata and drive folder', 'POST', `/drive/v3/files?${fields3}`, { name: n('mixed.json'), parents: [DF, A] }), 'mixed');

                if (f1) {
                    await call('appdata v3 get file fields=*', 'GET', `/drive/v3/files/${f1}?fields=*`);
                    await call('appdata v2 get file', 'GET', `/drive/v2/files/${f1}`);
                    await call('appdata v2 parents of file', 'GET', `/drive/v2/files/${f1}/parents`);
                    await call('appdata v2 alias parent of file', 'GET', `/drive/v2/files/${f1}/parents/${A}`);
                }
                if (sub) await call('appdata v3 get folder fields=*', 'GET', `/drive/v3/files/${sub}?fields=*`);
                if (deep) await call('appdata v3 get file in sub folder', 'GET', `/drive/v3/files/${deep}?fields=id,parents,spaces`);

                // Listing, wait until the search index has the files
                const q = (query, extra = '') => `q=${enc(query)}${extra}`;
                for (let i = 0; i < 40; i++) {
                    const r = await call('', 'GET', `/drive/v3/files?${q(`'${A}' in parents`)}&spaces=${A}&pageSize=1000`);
                    const r2 = await call('', 'GET', `/drive/v3/files?spaces=${A}&pageSize=1000`);
                    if ((r.json?.files || []).some(f => f.id === f1) && (r2.json?.files || []).some(f => f.id === deep)) break;
                    await sleep(500);
                }
                for (const [v, v2] of [['v3', false], ['v2', true]]) {
                    const L = (name, params) => list(`appdata ${v} list ${name}`, params, { v2 });
                    await L('alias in parents, spaces=appDataFolder', `${q(`'${A}' in parents`)}&spaces=${A}`);
                    await L('alias in parents and trashed = false, spaces=appDataFolder', `${q(`'${A}' in parents and trashed = false`)}&spaces=${A}`);
                    await L('spaces=appDataFolder without q', `spaces=${A}`);
                    await L('alias in parents without spaces', q(`'${A}' in parents`));
                    await L('alias in parents, spaces=drive', `${q(`'${A}' in parents`)}&spaces=drive`);
                    await L('alias in parents, spaces=drive,appDataFolder', `${q(`'${A}' in parents`)}&spaces=drive,${A}`);
                    await L('alias in parents, spaces=appDataFolder,drive', `${q(`'${A}' in parents`)}&spaces=${A},drive`);
                    await L('spaces=drive,appDataFolder without q', `spaces=drive,${A}`);
                    await L('spaces=drive without q', 'spaces=drive');
                    await L('without q and spaces', '');
                    await L('name of an appdata file', q(`name = '${n('a.json')}'`));
                    await L('name of an appdata file, spaces=appDataFolder', `${q(`name = '${n('a.json')}'`)}&spaces=${A}`);
                    await L('name of an appdata file, spaces=drive', `${q(`name = '${n('a.json')}'`)}&spaces=drive`);
                    await L('drive folder in parents, spaces=appDataFolder', `${q(`'${F}' in parents`)}&spaces=${A}`);
                    await L('drive folder in parents, spaces=drive,appDataFolder', `${q(`'${F}' in parents`)}&spaces=drive,${A}`);
                    await L('root in parents, spaces=appDataFolder', `${q("'root' in parents")}&spaces=${A}`);
                    await L('alias or drive folder in parents, spaces=drive,appDataFolder', `${q(`'${A}' in parents or '${F}' in parents`)}&spaces=drive,${A}`);
                    await L('not alias in parents, spaces=appDataFolder', `${q(`not '${A}' in parents`)}&spaces=${A}`);
                    await L('folders, spaces=appDataFolder', `${q(`mimeType = '${FOLDER}'`)}&spaces=${A}`);
                    await L('lowercase alias, spaces=appDataFolder', `${q("'appdatafolder' in parents")}&spaces=${A}`);
                    await L('spaces=appdatafolder', `${q(`'${A}' in parents`)}&spaces=appdatafolder`);
                    await L('spaces=foo', `${q(`'${A}' in parents`)}&spaces=foo`);
                    await L('spaces=photos', 'spaces=photos');
                    await L('spaces empty', `${q(`'${A}' in parents`)}&spaces=`);
                    await L('spaces=appDataFolder orderBy createdTime', `${q(`'${A}' in parents and trashed = false`)}&spaces=${A}&orderBy=${v2 ? 'createdDate' : 'createdTime'} asc`);
                    if (AID) {
                        await L('real id in parents, spaces=appDataFolder', `${q(`'${AID}' in parents`)}&spaces=${A}`);
                        await L('real id in parents without spaces', q(`'${AID}' in parents`));
                    }
                    if (sub) {
                        await L('sub folder in parents, spaces=appDataFolder', `${q(`'${sub}' in parents`)}&spaces=${A}`);
                        await L('sub folder in parents without spaces', q(`'${sub}' in parents`));
                        await L('sub folder in parents, spaces=drive', `${q(`'${sub}' in parents`)}&spaces=drive`);
                        await L('name in sub folder, spaces=appDataFolder', `${q(`name = '${n('deep.json')}' and '${sub}' in parents and trashed = false`)}&spaces=${A}`);
                        await L('folder by name in alias, spaces=appDataFolder', `${q(`name = '${n('sub')}' and '${A}' in parents and trashed = false and mimeType = '${FOLDER}'`)}&spaces=${A}`);
                    }
                }
                await list('appdata v3 list fields of files', `${q(`'${A}' in parents`)}&spaces=${A}&fields=files(name,parents,spaces)`);
                const withFields = await call('', 'GET', `/drive/v3/files?${q(`'${A}' in parents`)}&spaces=${A}&fields=files(name,parents,spaces)&pageSize=1000`);
                note('appdata v3 list parents and spaces', withFields.json?.files?.filter(f => f.name.includes(run)).map(f => ({ name: f.name, parents: f.parents, spaces: f.spaces })).sort((a, b) => a.name < b.name ? -1 : 1));
                await call('appdata v3 list pageToken', 'GET', `/drive/v3/files?${q(`'${A}' in parents`)}&spaces=${A}&pageSize=1&fields=nextPageToken,files(kind)`);

                // Writing
                if (f1) {
                    const before = await metaV3(f1);
                    const before2 = await metaV2(f1);
                    await sleep(1100);
                    await call('appdata v3 patch rename', 'PATCH', `/drive/v3/files/${f1}?fields=name,parents,spaces,version`, { name: n('a2.json') });
                    await call('appdata v3 upload media', 'PATCH', `/upload/drive/v3/files/${f1}?uploadType=media&fields=size,parents,spaces`, '{"x":1}', JSON_TYPE);
                    await call('appdata v3 download', 'GET', `/drive/v3/files/${f1}?alt=media`);
                    await call('appdata v2 download', 'GET', `/drive/v2/files/${f1}?alt=media`);
                    const after = await metaV3(f1);
                    note('appdata modifiedTime and version change on writes', { modifiedTime: before?.modifiedTime !== after?.modifiedTime, version: before?.version !== after?.version });
                    await call('appdata v2 PATCH If-Match old', 'PATCH', `/drive/v2/files/${f1}?fields=title`, { title: n('x.json') }, { 'If-Match': before2?.etag });
                    await call('appdata v2 PATCH If-Match current', 'PATCH', `/drive/v2/files/${f1}?fields=title`, { title: n('a3.json') }, { 'If-Match': (await metaV2(f1))?.etag });
                    await put('appdata v2 PUT media If-Match old', f1, '{"y":1}', { 'If-Match': before2?.etag });
                    await put('appdata v2 PUT media If-Match current', f1, '{"y":2}', { 'If-Match': (await metaV2(f1))?.etag });
                    await call('appdata v2 PUT metadata', 'PUT', `/drive/v2/files/${f1}?fields=title,parents(id),spaces`, { title: n('a4.json') });
                    await call('appdata v2 get etag after writes', 'GET', `/drive/v2/files/${f1}?fields=etag,title,modifiedDate`);
                    await call('appdata v3 trash', 'PATCH', `/drive/v3/files/${f1}?fields=trashed,explicitlyTrashed,parents,spaces`, { trashed: true });
                    await list('appdata v3 list after trash, trashed = false', `${q(`'${A}' in parents and trashed = false`)}&spaces=${A}`);
                    await list('appdata v3 list after trash, trashed = true', `${q(`'${A}' in parents and trashed = true`)}&spaces=${A}`);
                    await call('appdata v3 untrash', 'PATCH', `/drive/v3/files/${f1}?fields=trashed,explicitlyTrashed`, { trashed: false });
                    await call('appdata v2 trash', 'POST', `/drive/v2/files/${f1}/trash?fields=labels/trashed`);
                    await call('appdata v2 untrash', 'POST', `/drive/v2/files/${f1}/untrash?fields=labels/trashed`);
                    if (sub) {
                        await call('appdata v3 move into sub folder', 'PATCH', `/drive/v3/files/${f1}?addParents=${sub}&removeParents=${A}&fields=parents,spaces`, {});
                        await call('appdata v3 move back with the alias', 'PATCH', `/drive/v3/files/${f1}?addParents=${A}&removeParents=${sub}&fields=parents,spaces`, {});
                        await call('appdata v2 move into sub folder', 'PATCH', `/drive/v2/files/${f1}?fields=parents(id)`, { parents: [{ id: sub }] });
                        await call('appdata v2 move back with the alias', 'PATCH', `/drive/v2/files/${f1}?fields=parents(id)`, { parents: [{ id: A }] });
                    }
                    keep(await call('appdata v3 copy without parents', 'POST', `/drive/v3/files/${f1}/copy?${fields3}`, {}), 'copy');
                    keep(await call('appdata v3 copy into drive folder', 'POST', `/drive/v3/files/${f1}/copy?${fields3}`, { parents: [F] }), 'copytodrive');
                    keep(await call('appdata v2 copy without parents', 'POST', `/drive/v2/files/${f1}/copy?${fields2}`, {}), 'copy2');
                }

                // Moving between the spaces, the state is checked because an error may still change something
                if (D) {
                    await call('appdata v3 move drive file into appdata', 'PATCH', `/drive/v3/files/${D}?addParents=${A}&removeParents=${F}&fields=parents,spaces`, {});
                    note('appdata drive file after v3 move', await state(D));
                    await call('appdata v3 add appdata parent to drive file', 'PATCH', `/drive/v3/files/${D}?addParents=${A}&fields=parents,spaces`, {});
                    await call('appdata v2 move drive file into appdata', 'PATCH', `/drive/v2/files/${D}?fields=parents(id),spaces`, { parents: [{ id: A }] });
                    await call('appdata v2 insert appdata parent to drive file', 'POST', `/drive/v2/files/${D}/parents?fields=id`, { id: A });
                    note('appdata drive file after all moves', await state(D));
                    keep(await call('appdata v3 copy drive file into appdata', 'POST', `/drive/v3/files/${D}/copy?${fields3}`, inA({ name: n('copyfromdrive.json') })), 'copyfromdrive');
                }
                if (m) {
                    await call('appdata v3 move appdata file into drive', 'PATCH', `/drive/v3/files/${m}?addParents=${F}&removeParents=${A}&fields=parents,spaces`, {});
                    note('appdata file after v3 move', await state(m));
                    await call('appdata v3 remove alias parent', 'PATCH', `/drive/v3/files/${m}?removeParents=${A}&fields=parents,spaces`, {});
                    note('appdata file after removing the parent', await state(m));
                    await call('appdata v2 move appdata file into drive', 'PATCH', `/drive/v2/files/${m}?fields=parents(id),spaces`, { parents: [{ id: F }] });
                    await call('appdata v2 delete alias parent', 'DELETE', `/drive/v2/files/${m}/parents/${A}`);
                    note('appdata file after all moves', await state(m));
                }
                if (sub && DF) {
                    await call('appdata v3 move appdata folder into drive folder', 'PATCH', `/drive/v3/files/${sub}?addParents=${DF}&removeParents=${A}&fields=parents,spaces`, {});
                    await call('appdata v3 move drive folder into appdata folder', 'PATCH', `/drive/v3/files/${DF}?addParents=${sub}&removeParents=${F}&fields=parents,spaces`, {});
                    await call('appdata v3 create in drive folder with an appdata folder', 'POST', `/drive/v3/files?${fields3}`, { name: n('x'), parents: [sub, DF] }).then(r => keep(r, 'x'));
                }

                // Batch
                if (f1) {
                    const b = await batch('appdata batch v3', [
                        part(`GET /drive/v3/files/${A}?fields=id,name,mimeType,parents`),
                        part(`GET /drive/v3/files/${f1}?fields=id,parents,spaces`),
                        part(`POST /drive/v3/files?${fields3}`, inA({ name: n('batch.json') })),
                        part(`PATCH /drive/v3/files/${f1}?fields=name`, { name: n('b.json') }),
                        part(`GET /drive/v3/files?spaces=${A}&${q(`'${A}' in parents and name = '${n('b.json')}'`)}&fields=files(name)`),
                        part(`GET /drive/v3/files?${q(`'${A}' in parents`)}&fields=files(name)`),
                        part(`GET /drive/v3/files/${f1}?alt=media`)
                    ]);
                    for (const match of b.text.matchAll(/"id": "([^"]+)"/g)) {
                        if (![AID, f1].includes(match[1]) && !created.includes(match[1])) { label(match[1], 'batchfile'); created.push(match[1]); }
                    }
                    await batch('appdata batch v2', [part(`GET /drive/v2/files/${A}?fields=id,title`), part(`GET /drive/v2/files?spaces=${A}&${q(`title = '${n('b.json')}'`)}&fields=items(title)`)], 'v2');
                }

                // Changes, they may need some time
                const changed = id => created.includes(id) || id === AID;
                const changes = async (name, params, v2 = false) => {
                    const url = v2 ? `/drive/v2/changes?pageToken=${startToken}&maxResults=1000&${params}` : `/drive/v3/changes?pageToken=${startToken}&pageSize=1000&${params}`;
                    const r = await call('', 'GET', url);
                    const items = r.json?.changes || r.json?.items;
                    results[name] = { request: normalize(`${url}`), status: r.status, value: items ? [...new Set(items.filter(c => changed(c.fileId)).map(c => normalize(c.fileId)))].sort() : clean(r.json ?? r.text.slice(0, 300)) };
                    return r;
                };
                for (let i = 0; i < 20; i++) {
                    const r = await call('', 'GET', `/drive/v3/changes?pageToken=${startToken}&pageSize=1000&spaces=${A}`);
                    if ((r.json?.changes || []).some(c => c.fileId === f1)) break;
                    await sleep(1000);
                }
                await changes('appdata changes v3 spaces=appDataFolder', `spaces=${A}`);
                await changes('appdata changes v3 default spaces', '');
                await changes('appdata changes v3 spaces=drive', 'spaces=drive');
                await changes('appdata changes v3 spaces=drive,appDataFolder', `spaces=drive,${A}`);
                await changes('appdata changes v3 spaces=foo', 'spaces=foo');
                await changes('appdata changes v2 spaces=appDataFolder', `spaces=${A}`, true);
                await changes('appdata changes v2 default spaces', '', true);
                const fileOfChange = await call('', 'GET', `/drive/v3/changes?pageToken=${startToken}&pageSize=1000&spaces=${A}&fields=changes(fileId,removed,file(name,parents,spaces))`);
                note('appdata changes v3 file of a change', fileOfChange.json?.changes?.filter(c => c.fileId === f1).slice(-1).map(c => JSON.parse(normalize(JSON.stringify(c)))));
                await call('appdata startPageToken v3 spaces', 'GET', `/drive/v3/changes/startPageToken?spaces=${A}`);

                // Tokens with other scopes
                for (const [scope, other] of Object.entries(scopeTokens)) {
                    if (!other) continue;
                    const o = { token: other };
                    const s = `appdata scope ${scope}`;
                    await call(`${s} v3 get alias`, 'GET', `/drive/v3/files/${A}`, undefined, {}, o);
                    if (f1) await call(`${s} v3 get file`, 'GET', `/drive/v3/files/${f1}?fields=id,parents,spaces`, undefined, {}, o);
                    if (f1) await call(`${s} v3 download file`, 'GET', `/drive/v3/files/${f1}?alt=media`, undefined, {}, o);
                    if (f1) await call(`${s} v2 get file`, 'GET', `/drive/v2/files/${f1}?fields=id`, undefined, {}, o);
                    await list(`${s} v3 list alias in parents, spaces=appDataFolder`, `${q(`'${A}' in parents`)}&spaces=${A}`, { opt: o });
                    await list(`${s} v3 list spaces=appDataFolder without q`, `spaces=${A}`, { opt: o });
                    await list(`${s} v3 list alias in parents without spaces`, q(`'${A}' in parents`), { opt: o });
                    await list(`${s} v3 list drive folder`, q(`'${F}' in parents`), { opt: o });
                    await list(`${s} v2 list spaces=appDataFolder`, `${q(`'${A}' in parents`)}&spaces=${A}`, { v2: true, opt: o });
                    keep(await call(`${s} v3 create in appdata`, 'POST', `/drive/v3/files?${fields3}`, inA({ name: n(`${scope}.json`) }), {}, o), `${scope}file`);
                    keep(await call(`${s} v3 multipart in appdata`, 'POST', `/upload/drive/v3/files?uploadType=multipart&${fields3}`, multipart(inA({ name: n(`${scope}m.json`) }), '{}'), MP, o), `${scope}mfile`);
                    keep(await call(`${s} v3 create in drive folder`, 'POST', `/drive/v3/files?${fields3}`, { name: n(`${scope}d.json`), parents: [F] }, {}, o), `${scope}dfile`);
                    keep(await call(`${s} v3 create without parents`, 'POST', `/drive/v3/files?${fields3}`, { name: n(`${scope}r.json`) }, {}, o), `${scope}rfile`);
                    if (f1) await call(`${s} v3 patch file`, 'PATCH', `/drive/v3/files/${f1}?fields=name`, { name: n('a5.json') }, {}, o);
                    if (f1) await call(`${s} v2 put media`, 'PUT', `/upload/drive/v2/files/${f1}?uploadType=media&fields=id`, '{"s":1}', JSON_TYPE, o);
                    await call(`${s} changes v3 spaces=appDataFolder`, 'GET', `/drive/v3/changes?pageToken=${startToken}&pageSize=1&spaces=${A}&fields=kind`, undefined, {}, o);
                    await call(`${s} generateIds appDataFolder`, 'GET', `/drive/v3/files/generateIds?count=1&space=${A}&fields=space`, undefined, {}, o);
                    await call(`${s} batch`, 'POST', '/batch/drive/v3', `--b1\r\n${part(`GET /drive/v3/files/${A}?fields=id`)}--b1--`, { 'Content-Type': 'multipart/mixed; boundary=b1' }, o)
                        .then(r => { const b = r.headers['content-type']?.split('boundary=')[1]; if (b) results[`${s} batch`].body = normalize(r.text.split(b).join('<boundary>')).replace(/^Date: .*$/gm, 'Date: <date>').replace(/^Expires: .*$/gm, 'Expires: <date>'); });
                    const victim = keep(await call('', 'POST', `/drive/v3/files?fields=id`, inA({ name: n(`${scope}victim.json`) })), `${scope}victim`)?.json?.id;
                    if (victim) await call(`${s} v3 delete file`, 'DELETE', `/drive/v3/files/${victim}`, undefined, {}, o);
                }

                // Deleting
                if (v2file) {
                    await call('appdata v2 delete file', 'DELETE', `/drive/v2/files/${v2file}`);
                    await call('appdata v3 get deleted file', 'GET', `/drive/v3/files/${v2file}?fields=id`);
                }
                if (sub) {
                    // The folder may be in the drive folder if the move above worked
                    await call('appdata v3 delete folder', 'DELETE', `/drive/v3/files/${sub}`);
                    await sleep(3000);
                    if (deep) await call('appdata v3 get file of a deleted folder', 'GET', `/drive/v3/files/${deep}?fields=id`);
                }
                if (f1) await call('appdata v3 delete file', 'DELETE', `/drive/v3/files/${f1}`);
            } finally {
                for (const id of [...created].reverse()) await call('', 'DELETE', `/drive/v3/files/${id}`);
                // Also the files that were created by requests that were not expected to create them
                const left = await call('', 'GET', `/drive/v3/files?spaces=${A}&pageSize=1000&fields=files(id,name)`);
                const leftovers = (left.json?.files || []).filter(f => f.name.includes(run));
                for (const f of leftovers) await call('', 'DELETE', `/drive/v3/files/${f.id}`);
                const end = await call('', 'GET', `/drive/v3/files?spaces=${A}&pageSize=1000&fields=files(id,name)`);
                note('appdata cleanup', { leftoversFound: leftovers.length, remaining: (end.json?.files || []).filter(f => f.name.includes(run)).length, status: end.status });
            }
        }
    };

    try {
        await Promise.all(Object.entries(sections).filter(([name]) => !only || only.includes(name)).map(async ([name, fn]) => {
            try { await fn(); } catch (e) { results[`section ${name} failed`] = { value: String(e.stack || e).slice(0, 600) }; }
        }));
    } finally {
        const end = await call('', 'DELETE', `/drive/v3/files/${F}`);
        results['cleanup status'] = { value: end.status };
    }
    return results;
}

function startMock() {
    createRequire(import.meta.url)('ts-node').register({ transpileOnly: true, cwd: root });
    const { startServer } = createRequire(import.meta.url)('../src/index.ts');
    return new Promise(resolve => {
        const server = startServer(0, '127.0.0.1');
        server.on('listening', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
    });
}

// Values that are different on every run
const VOLATILE = /^(date|content-length|x-guploader-uploadid|server|alt-svc|connection|keep-alive|transfer-encoding|x-powered-by)$/;
export function comparable(entry) {
    return JSON.parse(JSON.stringify(entry ?? { missing: true }, (k, v) => {
        if (k === 'ms' || VOLATILE.test(k)) return undefined;
        if (k === 'request' || k === 'requestHeaders') return undefined;
        // Either a fixed date in the past or the time of the response
        if (k === 'expires' && typeof v === 'string' && !v.includes('1990')) return '<now>';
        // The real API changes the order and repeats vary, only the set of headers matters
        if (k === 'access-control-expose-headers' && typeof v === 'string') {
            return [...new Set(v.split(',').map(h => h.trim().toLowerCase()))].sort().join(',');
        }
        if (typeof v === 'string') {
            return v
                .replace(/"?\\?"[A-Za-z0-9+/_=-]{12,40}\\?""?/g, '<etag>')
                .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, '<time>')
                .replace(/boundary=\S+/g, 'boundary=<boundary>');
        }
        return v;
    }));
}

/** Tokens of the same OAuth client, used by the appdata section */
const SCOPE_TOKENS = {
    // https://www.googleapis.com/auth/drive.file
    driveFile: 'GDRIVE_TOKEN_DRIVE_FILE',
    // https://www.googleapis.com/auth/drive.appdata
    appdataOnly: 'GDRIVE_TOKEN_APPDATA_ONLY',
    // https://www.googleapis.com/auth/drive
    drive: 'GDRIVE_TOKEN_DRIVE'
};

/** The default tokens of the mock with the same scopes, the mock does not know the scope drive */
const MOCK_SCOPE_TOKENS = { driveFile: 'drive-file-token', appdataOnly: 'app-data-token', drive: 'valid-token' };

async function main() {
    const targets = process.argv.slice(2).filter(a => a === 'mock' || a === 'real');
    // Run only some sections: npm run compare -- --only=search,batch
    const only = process.argv.find(a => a.startsWith('--only='))?.slice(7).split(',');
    const all = targets.length ? targets : ['mock', 'real'];
    dotenv.config({ path: path.join(root, '.ENV'), quiet: true });
    fs.mkdirSync(outDir, { recursive: true });

    // Optional tokens with other scopes for the appdata section
    const scopeTokens = Object.fromEntries(Object.entries(SCOPE_TOKENS)
        .map(([key, env]) => [key, (process.env[env] || '').trim()])
        .filter(([, value]) => value));

    const { server, base } = await startMock();
    const page = http.createServer((req, res) => res.setHeader('Content-Type', 'text/html').end('<title>compare</title>'));
    await new Promise(r => page.listen(0, 'localhost', r));
    const browser = await chromium.launch();
    try {
        await Promise.all(all.flatMap(target => ['node', 'browser'].map(async where => {
            const args = target === 'real'
                ? { base: 'https://www.googleapis.com', token: (process.env.GDRIVE_TOKEN || '').trim(), only, scopeTokens }
                : { base, token: 'valid-token', only, scopeTokens: Object.fromEntries(Object.keys(scopeTokens).map(key => [key, MOCK_SCOPE_TOKENS[key]])) };
            let result;
            if (where === 'node') {
                result = await probe(args);
            } else {
                const tab = await browser.newPage();
                await tab.goto(`http://localhost:${page.address().port}/`);
                result = await tab.evaluate(`(${probe.toString()})(${JSON.stringify(args)})`);
            }
            fs.writeFileSync(path.join(outDir, `${target}-${where}.json`), JSON.stringify(result, null, 2));
            console.log(`${target} ${where}: ${Object.keys(result).length} results, cleanup ${result['cleanup status'].value}`);
        })));
    } finally {
        await browser.close();
        page.close();
        server.close();
    }

    for (const where of ['node', 'browser']) {
        const read = target => {
            const file = path.join(outDir, `${target}-${where}.json`);
            return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
        };
        const mock = read('mock'), real = read('real');
        if (!mock || !real) continue;
        const names = [...new Set([...Object.keys(real), ...Object.keys(mock)])].filter(n => !n.includes('(ignore)'));
        const different = names.filter(n => JSON.stringify(comparable(mock[n])) !== JSON.stringify(comparable(real[n])));
        fs.writeFileSync(path.join(outDir, `diff-${where}.json`), JSON.stringify(Object.fromEntries(different.map(n => [n, { real: real[n], mock: mock[n] }])), null, 2));
        console.log(`${where}: ${different.length} of ${names.length} results are different, see compare-results/diff-${where}.json`);
    }
    process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
