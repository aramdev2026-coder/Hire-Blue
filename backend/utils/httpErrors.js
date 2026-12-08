import logger from './logger.js';

/**
 * Turns any thrown error into a safe { status, message } for the client.
 * - Errors we raised on purpose (statusCode < 500, e.g. AppError / validation) keep their message.
 * - Known Prisma request errors become meaningful 4xx responses.
 * - Body-parser errors (malformed JSON, payload too large) keep their 4xx status.
 * - Everything else becomes a generic 500: internal messages are never sent to the client.
 */
export function toClientError(err, fallbackMessage = 'Something went wrong on the server.') {
  const statusCode = err?.statusCode || err?.status;

  if (statusCode && statusCode >= 400 && statusCode < 500) {
    if (err.type === 'entity.parse.failed') return { status: 400, message: 'Request body is not valid JSON' };
    if (err.type === 'entity.too.large') return { status: 413, message: 'Request body is too large' };
    if (err.isOperational || err.expose === undefined || err.expose === true) {
      return { status: statusCode, message: err.message };
    }
  }

  switch (err?.code) {
    case 'P2002':
      return { status: 409, message: 'A record with these details already exists' };
    case 'P2025':
      return { status: 404, message: 'Record not found' };
    case 'P2003':
      return { status: 400, message: 'A referenced record does not exist' };
    default:
      return { status: 500, message: fallbackMessage };
  }
}

/** For routes with their own try/catch: send a safe error response and log server-side details. */
export function sendRouteError(res, err, fallbackMessage, logLabel = fallbackMessage) {
  const { status, message } = toClientError(err, fallbackMessage);
  if (status >= 500) {
    logger.error(`${logLabel}: ${err?.message}`, { stack: err?.stack });
  }
  return res.status(status).json({ error: message });
}

/** Creates an error that toClientError passes through as a 4xx with its message. */
export function badRequest(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode, isOperational: true });
}
