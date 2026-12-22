import express, { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import { createBatchHandler, isBatchError } from './batch';
import { ApiError, PlainTextError, invalidCredentials, missingCredentials, sendError, sendJson } from './errors';
import { setCorsAndCacheHeaders } from './headers';
import { createV2Router } from './routes/v2';
import { createV3Router } from './routes/v3';
import { simulateDelay } from './simulate-delay';
import { driveStore } from './store';
import { DEFAULT_TOKENS, parseScopes, runWithScopes } from './scopes';
import { AppConfig } from './types';
import { handleResumableSession, handleUploadPreflight, isResumableSession } from './uploads';

const createAuthorization = (config: AppConfig) => {
    const tokens = config.tokens
        ? Object.fromEntries(Object.entries(config.tokens).map(([token, scopes]) => [token, parseScopes(scopes)]))
        : DEFAULT_TOKENS;
    return (req: Request, res: Response, next: NextFunction) => {
        // 'Bearer' is case-sensitive, everything else is handled like a missing token
        const match = /^Bearer (\S+)$/.exec(req.get('authorization') || '');
        if (!match) throw missingCredentials(req.method);
        if (!Object.prototype.hasOwnProperty.call(tokens, match[1])) throw invalidCredentials();
        runWithScopes(tokens[match[1]], next);
    };
};

function handleError(error: unknown, req: Request, res: Response, next: NextFunction) {
    if (isBatchError(error)) {
        res.locals.cache = 'none';
        sendJson(res.status(error.code), [error.body]);
    } else if (error instanceof ApiError || error instanceof PlainTextError) {
        sendError(res, error);
    } else {
        next(error);
    }
}

/**
 * The real API has no CORS headers here, so in browsers the request fails without a status.
 */
function sendUnknownRoute(req: Request, res: Response) {
    res.removeHeader('Access-Control-Allow-Origin');
    res.locals.isUnknownRoute = true;
    res.locals.cache = 'none';
    res.status(404).type('text/html').send('<!DOCTYPE html><html lang=en><title>Error 404 (Not Found)!!1</title>');
}

/**
 * The API without everything that is network related. It is also used to run the parts of a batch.
 */
const createApi = (config: AppConfig) => {
    const api = express();
    api.set('etag', false); // Disable default ETag generation to match Real API behavior
    api.use((req, res, next) => {
        req.ifNoneMatch = req.get('if-none-match');
        delete req.headers['if-none-match'];
        next();
    });
    api.use(express.raw({
        type: () => true,
        limit: Infinity,
        verify: (req: Request, res, buf) => {
            req.rawBody = buf;
        }
    }));

    // The location of a resumable upload contains everything that is needed, also the authorization
    api.all(['/upload/drive/:version/files', '/upload/drive/:version/files/:fileId'], (req, res, next) => {
        if (isResumableSession(req)) {
            handleResumableSession(req, res, config.apiEndpoint);
        } else {
            next();
        }
    });
    // Must be before the authorization, because only the parts of the batch are checked
    api.post('/batch/drive/v3', createBatchHandler(api, 'v3'));
    api.post('/batch/drive/v2', createBatchHandler(api, 'v2'));

    api.use(['/drive', '/upload', '/download'], createAuthorization(config));
    api.use(createV3Router(config));
    api.use(createV2Router(config));
    api.use(sendUnknownRoute);
    api.use(handleError);
    return api;
};

const createApp = (config: AppConfig = {}) => {
    const app = express();
    app.set('etag', false);
    if (config.simulateDelay) {
        // Must run before cors() to also delay the preflight requests
        app.use(simulateDelay);
    }
    app.use('/upload', (req, res, next) => req.method === 'OPTIONS' ? handleUploadPreflight(req, res, next) : next());
    app.use(cors({
        origin: true,
        methods: 'DELETE,GET,HEAD,OPTIONS,PATCH,POST,PUT',
        maxAge: 3600,
        optionsSuccessStatus: 200
    }));
    app.use(setCorsAndCacheHeaders);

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
            const originalEnd = res.end as (...args: unknown[]) => Response;
            res.end = ((...args: unknown[]) => {
                setTimeout(() => originalEnd.apply(res, args), config.serverLagAfter);
                return res;
            }) as typeof res.end;
        }
        next();
    });

    // Debug Route (for testing)
    app.post('/debug/clear', (req, res) => {
        driveStore.clear();
        res.status(200).send('Cleared');
    });

    // Health Check
    app.get('/', (req, res) => {
        res.status(200).send('OK');
    });

    app.use(createApi(config));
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
