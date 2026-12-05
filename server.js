import { mountFrontend } from './server/services/frontendHosting.js';
import './server/loadEnvironment.js';
import { checkProductionReadiness } from './server/services/releaseReadiness.js';
// server.js
// Main application entry point for the Clear-Flow backend.

import { assertVaultConfiguration } from './server/utils/secureVault.js';
import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import { configuredOrigins, isAllowedBrowserOrigin } from './server/middleware/corsOrigins.js';
import plaidApiRoutes from './server/routes/plaid.js';
import erpRoutes from './server/routes/erp.js';
import storageRoutes from './server/routes/storage.js';
import authRoutes from './server/routes/auth.js';
import assistantRoutes from './server/routes/assistant.js';
import mercuryRoutes from './server/routes/mercury.js';
import b2bRoutes from './server/routes/b2b.js';
import { applyOwnerBootstrapPatchFromEnv } from './server/services/ownerDatabase.js';

assertVaultConfiguration();
await checkProductionReadiness();

const app = express();
const PORT = process.env.PORT || 8000;

// --- Middleware ---
// Enable CORS for all routes to allow frontend requests
const allowedOrigins = configuredOrigins(process.env.CLEARFLOW_ALLOWED_ORIGINS);
app.use(cors({
  credentials: true,
  origin(origin, callback) {
    if (isAllowedBrowserOrigin(origin, allowedOrigins)) return callback(null, true);
    return callback(new Error('Origin not allowed by CORS policy'));
  },
}));
// Use JSON parser for all incoming request bodies
// Note: Webhook verification needs the raw body, so it's handled separately.
app.use('/api/plaid/webhook', bodyParser.raw({ type: 'application/json' }));
app.use('/api/mercury/webhook', bodyParser.raw({ type: 'application/json' }));
// All other routes can use the standard JSON parser.
app.use(bodyParser.json({ limit: '25mb' }));


// --- API Routes ---
// Mount the modular Plaid router at the /api/plaid base path.
app.use('/api/plaid', plaidApiRoutes);
app.use('/api/erp', erpRoutes);
app.use('/api/storage', storageRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/assistant', assistantRoutes);
app.use('/api/mercury', mercuryRoutes);
app.use('/api/b2b', b2bRoutes);

// --- Health Check Endpoint ---
app.get('/health', async (req, res) => {
  try {
    await checkProductionReadiness();
    res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
  } catch {
    res.status(503).json({ status: 'not_ready' });
  }
});

if (process.env.CLEARFLOW_SERVE_FRONTEND === 'true') mountFrontend(app);

// =================================================================
// SERVER START
// =================================================================

app.listen(PORT, () => {
  console.log(`Clear-Flow server is running on http://localhost:${PORT}`);
  console.log(`Plaid environment: ${process.env.PLAID_ENV || 'sandbox'}`);
  console.log(
    `SMTP delivery: ${
      process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_FROM_EMAIL
        ? 'configured'
        : 'not configured'
    }`
  );
  if (!process.env.PLAID_CLIENT_ID || !process.env.PLAID_SECRET) {
    console.warn('WARNING: Plaid client ID or secret not configured. API calls will fail.');
  }

  void applyOwnerBootstrapPatchFromEnv()
    .then((result) => {
      if (result.applied) {
        console.log(
          `Owner profile bootstrap applied: ${result.patchId || 'unnamed'} (${result.touchedEntityIds.join(', ')})`
        );
      }
    })
    .catch((error) => {
      console.error('Owner profile bootstrap failed.', error);
    });
});
