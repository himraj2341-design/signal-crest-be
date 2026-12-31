import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createLeadsRouter } from './routes/leads.js';
import { sendResponse } from './utils/response.js';
import { logger } from './utils/logger.js';

export function createApp(config, freshwayClient, ipChecker, maxcashClient) {
  const app = express();

  // Behind nginx: lets req.ip be the consumer's IP from X-Forwarded-For.
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(
    cors({
      origin: config.corsOrigins.length ? config.corsOrigins : false,
      methods: ['GET', 'POST'],
      exposedHeaders: ['X-Request-Id'],
    }),
  );
  app.use(express.json({ limit: '20kb' }));

  app.get('/health', (req, res) => sendResponse(res, 200, true, 'OK'));
  app.use('/api', createLeadsRouter(config, freshwayClient, ipChecker, maxcashClient));

  app.use((req, res) => sendResponse(res, 404, false, 'Not found.'));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') {
      return sendResponse(res, 400, false, 'Request body must be valid JSON.');
    }
    if (err.type === 'entity.too.large') {
      return sendResponse(res, 413, false, 'Request body is too large.');
    }
    // Log the error name and message only; never the request body.
    logger.error('unhandled_error', { name: err.name, message: err.message, path: req.path });
    return sendResponse(res, 500, false, 'Something went wrong. Please try again.');
  });

  return app;
}
