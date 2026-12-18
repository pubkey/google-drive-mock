import express, { Request } from 'express';
import cors from 'cors';
import { driveStore } from './store';
import { handleBatchRequest } from './batch';
import { createV2Router } from './routes/v2';
import { createV3Router } from './routes/v3';
import { sendInvalidCredentials, sendMissingCredentials, setCorsAndCacheHeaders } from './responses';
import { simulateDelay } from './simulate-delay';
import { AppConfig } from './types';

const createApp = (config: AppConfig = {}) => {
    // If apiEndpoint is not provided, default to localhost or empty (relative)
    if (!config.apiEndpoint) {
        config.apiEndpoint = "";
    }

    const app = express();
    if (config.simulateDelay) {
        // Must run before cors() to also delay the preflight requests
        app.use(simulateDelay);
    }
    app.use(cors());
    app.use((req, res, next) => {
        setCorsAndCacheHeaders(res);
        next();
    });
    app.set('etag', false); // Disable default ETag generation to match Real API behavior

    // Random delay to simulate real-world network latency (0-20ms)
    app.use(async (req, res, next) => {
        const delay = Math.floor(Math.random() * 21); // 0 to 20ms
        if (delay > 0) {
            await new Promise(resolve => setTimeout(resolve, delay));
        }
        next();
    });

    app.use(async (req, res, next) => {
        if (config.serverLagBefore && config.serverLagBefore > 0) {
            await new Promise(resolve => setTimeout(resolve, config.serverLagBefore));
        }

        if (config.serverLagAfter && config.serverLagAfter > 0) {
            const originalSend = res.send;
            res.send = function (...args) {
                setTimeout(() => {
                    originalSend.apply(res, args);
                }, config.serverLagAfter);
                return res;
            };
        }
        next();
    });

    app.use(express.json({
        verify: (req: Request, res, buf) => {
            req.rawBody = buf;
        }
    }));
    app.use(express.text({
        type: ['multipart/mixed', 'multipart/related', 'text/*', 'application/xml'],
        verify: (req: Request, res, buf) => {
            req.rawBody = buf;
        }
    }));

    // Batch Route
    app.post('/batch', handleBatchRequest);
    app.post('/batch/drive/v3', handleBatchRequest);

    // Debug Route (for testing)
    app.post('/debug/clear', (req, res) => {
        driveStore.clear();
        res.status(200).send('Cleared');
    });

    // Health Check
    app.get('/', (req, res) => {
        res.status(200).send('OK');
    });

    // Auth Middleware
    const validTokens = ['valid-token', 'another-valid-token'];
    app.use((req, res, next) => {
        const authHeaderVal = req.headers.authorization;
        const authHeader = Array.isArray(authHeaderVal) ? authHeaderVal[0] : authHeaderVal;

        if (!authHeader) {
            sendMissingCredentials(res);
            return;
        }

        const token = authHeader.split(' ')[1];
        if (!validTokens.includes(token)) {
            sendInvalidCredentials(res);
            return;
        }
        next();
    });

    // Mount Routers
    app.use(createV3Router());
    app.use(createV2Router(config));

    return app;
};

const startServer = (port: number, host: string = 'localhost', config: AppConfig = {}) => {
    const app = createApp(config);
    return app.listen(port, host, () => {
        console.log(`Server is running on http://${host}:${port}`);
    });
};

if (require.main === module) {
    const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
    startServer(port);
}

export { createApp, startServer };
