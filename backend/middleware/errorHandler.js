import env from '../config/env.js';
import logger from '../utils/logger.js';
import { toClientError } from '../utils/httpErrors.js';

/**
 * Global Error Handling Middleware.
 * Catches all errors thrown synchronously or passed via next(err).
 * Client-facing messages come from toClientError: intended 4xx errors keep their
 * message, known Prisma/body-parser errors map to 4xx, everything else is a generic 500.
 * Stack traces are only included when EXPOSE_ERROR_DETAILS is explicitly enabled in development.
 */
// eslint-disable-next-line no-unused-vars
export default function errorHandler(err, req, res, next) {
  const { status, message } = toClientError(err);

  if (status >= 500) {
    logger.error(`[${req.method}] ${req.originalUrl} >> ${err.message}`, { stack: err.stack });
  } else {
    logger.warn(`[${req.method}] ${req.originalUrl} >> ${status} ${message}`);
  }

  const body = {
    success: false,
    status: status >= 500 ? 'error' : 'fail',
    error: message,
  };

  if (env.EXPOSE_ERROR_DETAILS) {
    body.detail = err.message;
    body.stack = err.stack;
  }

  return res.status(status).json(body);
}
