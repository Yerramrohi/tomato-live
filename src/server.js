'use strict';

const http = require('node:http');
const { createApp } = require('./app');

const app = createApp();
const server = http.createServer(app.handleRequest);
server.on('upgrade', app.handleUpgrade);

server.listen(app.config.port, app.config.host, () => {
  app.logger.info('server_started', {
    port: app.config.port,
    host: app.config.host,
    node_env: app.config.nodeEnv,
    database_path: app.config.databasePath,
    eval_hooks_enabled: app.config.enableEvalHooks,
    batch_enabled: app.config.batchEnabled,
    surge_enabled: app.config.surgeEnabled,
    rate_limit_enabled: app.config.rateLimitEnabled,
    docs_url: `http://localhost:${app.config.port}/docs`,
    dashboard_url: `http://localhost:${app.config.port}/`,
  });

  if (app.config.jwtSecretWasGenerated) {
    app.logger.warn('jwt_secret_auto_generated', {
      message: 'JWT_SECRET env var not set; using ephemeral secret for this process.',
    });
  }
  if (app.config.webhookSecretWasUnset) {
    app.logger.warn('webhook_secret_unset', {
      message: 'PAYMENT_WEBHOOK_SECRET not set; set it in production/evaluation deployment.',
    });
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.logger.info('server_shutting_down', { signal });

  server.close(() => {
    app.close();
    app.logger.info('server_stopped');
    process.exit(0);
  });

  // Force exit if connections hang past 8 seconds.
  setTimeout(() => {
    app.close();
    process.exit(1);
  }, 8000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
