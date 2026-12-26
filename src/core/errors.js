'use strict';

class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function badRequest(code, message, details) {
  return new AppError(400, code, message, details);
}

function unauthorized(code = 'UNAUTHORIZED', message = 'Authentication required', details) {
  return new AppError(401, code, message, details);
}

function forbidden(code = 'FORBIDDEN', message = 'You do not have permission for this action', details) {
  return new AppError(403, code, message, details);
}

function notFound(code = 'NOT_FOUND', message = 'Resource not found', details) {
  return new AppError(404, code, message, details);
}

function conflict(code = 'CONFLICT', message = 'Resource conflict', details) {
  return new AppError(409, code, message, details);
}

function unprocessable(code = 'VALIDATION_ERROR', message = 'Validation failed', details) {
  return new AppError(422, code, message, details);
}

function tooManyRequests(message = 'Rate limit exceeded', details) {
  return new AppError(429, 'RATE_LIMIT_EXCEEDED', message, details);
}

function formatErrorBody(err, requestId) {
  if (err instanceof AppError) {
    const body = {
      error: {
        code: err.code,
        message: err.message,
        request_id: requestId,
      },
    };
    if (err.details !== undefined) {
      body.error.details = err.details;
    }
    return { statusCode: err.statusCode, body };
  }

  return {
    statusCode: 500,
    body: {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
        request_id: requestId,
      },
    },
  };
}

module.exports = {
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  unprocessable,
  tooManyRequests,
  formatErrorBody,
};
