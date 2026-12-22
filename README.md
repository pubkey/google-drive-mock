# google-drive-mock
![google-drive-mock](google-drive-mock.png)

<br />

<p style="text-align: center;">
Mock-Server that simulates being google-drive.<br />
Used for testing the <a href="https://rxdb.info/replication-google-drive.html" target="_blank">RxDB Google-Drive-Sync</a>.<br />
Sister project to <a href="https://github.com/pubkey/microsoft-onedrive-mock" target="_blank">microsoft-onedrive-mock</a>.<br />
Mostly Vibe-Coded.<br />
</p>


## Installation

```bash
npm install google-drive-mock
```

## Usage

```typescript
import { startServer } from 'google-drive-mock';

// start the server
const port = 3000;
const server = startServer(port);

// Store a file
const createResponse = await fetch('http://localhost:3000/drive/v3/files', {
    method: 'POST',
    headers: {
        'Authorization': 'Bearer valid-token',
        'Content-Type': 'application/json'
    },
    body: JSON.stringify({
        name: 'test-file.txt',
        mimeType: 'text/plain'
    })
});
const file = await createResponse.json();
console.log('Created File:', file);

// Read the file
const readResponse = await fetch(`http://localhost:3000/drive/v3/files/${file.id}`, {
    method: 'GET',
    headers: {
        'Authorization': 'Bearer valid-token'
    }
});
const fileContent = await readResponse.json();
console.log('Read File:', fileContent);

// Stop the server
server.close();

```

### Simulate the response times of Google Drive

By default the mock answers almost immediately. Set `simulateDelay` to `true` to make each operation take about as long as on the real Google Drive API:

```typescript
const server = startServer(3000, 'localhost', { simulateDelay: true });
```

The times were measured once on the real API with small files. For example, reading metadata takes about 0.3 seconds, creating a file 0.7 seconds and uploading content 1.3 seconds. They vary randomly within the measured range and do not depend on the file size.

With `simulateDelay`, trashing, restoring or deleting a folder also reaches the files inside of it only after some time (about 1.9, 2.3 and 0.7 seconds), like on the real API.

### The appDataFolder

The mock supports the [application data folder](https://developers.google.com/workspace/drive/api/guides/appdata) like the real API:

- The alias `appDataFolder` (case sensitive) can be used as file ID, as parent when creating files, in `addParents`/`removeParents` and in `q` (`'appDataFolder' in parents`). The folder itself is named `App Data`, has no parents and can not be changed or downloaded.
- Each file has the space of its parent folder in the `spaces` field (v2 also has `appDataContents`). Files can not be moved or created between the `drive` space and the `appDataFolder`, but they can be copied.
- `files.list` and `changes.list` accept the `spaces` parameter. Without it, v3 searches only the `drive` space and v2 searches all spaces, so a v3 search for `'appDataFolder' in parents` needs `spaces=appDataFolder`.
- IDs of `generateIds` with `space=appDataFolder` can only be used for files in the appDataFolder, other IDs only for files in the drive space.

### Tokens and scopes

The mock accepts these tokens:

| Token | Scopes |
| --- | --- |
| `valid-token`, `another-valid-token` | `drive.file` and `drive.appdata` |
| `drive-file-token` | `drive.file` |
| `app-data-token` | `drive.appdata` |

Other tokens can be set with the `tokens` option, which replaces the default ones:

```typescript
const server = startServer(3000, 'localhost', {
    tokens: { 'my-token': ['https://www.googleapis.com/auth/drive.appdata'] }
});
```

Like on the real API, a token without `drive.appdata` can not use the appDataFolder or `spaces=appDataFolder` and does not find the files in it, and a token with only `drive.appdata` can not use the drive space. The mock has only one app, so `drive.file` gives access to all files of the drive space. Other scopes like `drive` are not supported. In error messages, the ID of the app is `000000000000`.

## Tech

- TypeScript
- Express
- Vitest

## Browser Testing

To run tests inside a headless browser (Chromium):

```bash
npm run test:browser
```

## Real Google Drive API Testing

To run tests against the real Google Drive API instead of the mock:

1. Create a `.ENV` file (see `.ENV_EXAMPLE`):
   ```
   TEST_TARGET=real
   GDRIVE_TOKEN=your-access-token
   ```
2. Run tests:
   ```bash
   npm test:real
   ```

### Comparing the mock with the real API

`npm run compare` sends the same requests (about 560) to the mock and to the real API, once from Node.js and once from Chromium, and writes every difference to the git-ignored folder `compare-results/`. It needs a `GDRIVE_TOKEN` with the scopes `drive.file` and `drive.appdata` and creates all files inside of one folder that is deleted at the end; the files in the appDataFolder are deleted one by one. To also compare the errors of other scopes, add tokens of the same OAuth client with only `drive.file` (`GDRIVE_TOKEN_DRIVE_FILE`) and only `drive.appdata` (`GDRIVE_TOKEN_APPDATA_ONLY`); the tests in `test/app_data_folder.test.ts` use them too and skip the scope tests on the real API without them. The scope can be chosen in `npm run example:login`. Use `npm run compare -- --only=search,batch` to run only some sections.

## Contributing

GitHub issues for this project are closed. If you find a bug, please create a Pull Request with a test case reproducing the issue.

