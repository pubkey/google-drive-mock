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

`npm run compare` sends the same requests (about 560) to the mock and to the real API, once from Node.js and once from Chromium, and writes every difference to the git-ignored folder `compare-results/`. It needs a `GDRIVE_TOKEN` with the scope `drive.file` and creates all files inside of one folder that is deleted at the end. Use `npm run compare -- --only=search,batch` to run only some sections.

## Contributing

GitHub issues for this project are closed. If you find a bug, please create a Pull Request with a test case reproducing the issue.

