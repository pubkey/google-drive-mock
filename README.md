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

## Contributing

GitHub issues for this project are closed. If you find a bug, please create a Pull Request with a test case reproducing the issue.

