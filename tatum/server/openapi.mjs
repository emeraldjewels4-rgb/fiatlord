// OpenAPI 3.0 description of the Tatum wallet API.
// Served at GET /openapi.json and GET /api/tatum/openapi.json.
export const openapi = {
  openapi: '3.0.3',
  info: {
    title: 'Tatum wallet dispenser API',
    version: '0.1.0',
    description:
      'Wallet generation, balances, exports, and operator refills. Private keys never leave the server. ' +
      'This document is served at /openapi.json and at /api/tatum/openapi.json.',
  },
  servers: [{ url: '/api/tatum' }],
  tags: [
    { name: 'Auth', description: 'Login and session tokens.' },
    { name: 'Wallets', description: 'Wallet reads and writes.' },
    { name: 'Admin', description: 'Operator and maintenance routes.' },
    { name: 'Ops', description: 'Health, readiness, and metrics.' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'opaque' },
    },
    schemas: {
      Error: {
        type: 'object',
        required: ['error'],
        properties: {
          error: { type: 'string' },
          cause: { type: 'string' },
        },
      },
      Wallet: {
        type: 'object',
        required: ['address', 'balance'],
        properties: {
          address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
          label: { type: 'string', maxLength: 64 },
          balance: { type: 'number' },
        },
      },
      GeneratedWallet: {
        type: 'object',
        required: ['address', 'balance'],
        properties: {
          address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
          balance: { type: 'number' },
          label: { type: 'string', maxLength: 64 },
        },
      },
      State: {
        type: 'object',
        required: ['wallets', 'count'],
        properties: {
          wallets: { type: 'array', items: { $ref: '#/components/schemas/Wallet' } },
          count: { type: 'integer' },
        },
      },
      Status: {
        type: 'object',
        properties: {
          status: { type: 'string', example: 'ok' },
          hasKey: { type: 'boolean' },
          authRequired: { type: 'boolean' },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['password'],
        properties: { password: { type: 'string', format: 'password' } },
      },
      LoginResponse: {
        type: 'object',
        required: ['token', 'userId'],
        properties: {
          token: { type: 'string' },
          userId: { type: 'string' },
        },
      },
      GenerateRequest: {
        type: 'object',
        properties: {
          count: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
          labels: {
            type: 'array',
            maxItems: 100,
            items: { type: 'string', minLength: 1, maxLength: 64 },
          },
        },
      },
      GenerateResponse: {
        type: 'object',
        required: ['generated', 'wallets'],
        properties: {
          generated: { type: 'integer' },
          wallets: { type: 'array', items: { $ref: '#/components/schemas/GeneratedWallet' } },
        },
      },
      TopupRequest: {
        type: 'object',
        required: ['address'],
        properties: {
          address: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
          amount: { type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 200, default: 0.01 },
        },
      },
      TopupResponse: {
        type: 'object',
        required: ['address', 'balance'],
        properties: {
          address: { type: 'string' },
          balance: { type: 'number' },
          label: { type: 'string' },
          txId: { type: 'string' },
        },
      },
      FillRequest: {
        type: 'object',
        required: ['addresses'],
        properties: {
          addresses: {
            type: 'array',
            maxItems: 1000,
            items: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
          },
          amount: { type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 200, default: 0.01 },
        },
      },
      FillResult: {
        type: 'object',
        properties: {
          address: { type: 'string' },
          balance: { type: 'number' },
          label: { type: 'string' },
          txId: { type: 'string' },
          error: { type: 'string' },
        },
      },
      FillResponse: {
        type: 'object',
        required: ['filled', 'results'],
        properties: {
          filled: { type: 'integer' },
          results: { type: 'array', items: { $ref: '#/components/schemas/FillResult' } },
        },
      },
      RefillResponse: {
        type: 'object',
        required: ['refilled', 'results'],
        properties: {
          refilled: { type: 'integer' },
          results: { type: 'array', items: { $ref: '#/components/schemas/FillResult' } },
        },
      },
      ResetResponse: {
        type: 'object',
        properties: {
          reset: { type: 'boolean' },
          count: { type: 'integer' },
        },
      },
      OnchainBalance: {
        type: 'object',
        properties: {
          address: { type: 'string' },
          chain: { type: 'string' },
          onchainBalance: { type: 'string' },
          label: { type: 'string' },
        },
      },
      ExportResponse: {
        type: 'object',
        properties: {
          exported: { type: 'integer' },
          wallets: { type: 'array', items: { $ref: '#/components/schemas/Wallet' } },
          format: { type: 'string', enum: ['json'] },
        },
      },
      MigrationResult: {
        type: 'object',
        properties: {
          status: { type: 'string', example: 'dry-run' },
          changes: { type: 'object' },
        },
      },
      BackupResult: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          backupFile: { type: 'string' },
          entries: { type: 'integer' },
        },
      },
      Readiness: {
        type: 'object',
        required: ['ready'],
        properties: {
          ready: { type: 'boolean' },
          walletStoreAccessible: { type: 'boolean' },
          hasWalletKey: { type: 'boolean' },
          hasAuthPassword: { type: 'boolean' },
        },
      },
      Metrics: {
        type: 'object',
        properties: {
          requestCount: { type: 'integer' },
          errorCount: { type: 'integer' },
          errorRate: { type: 'string' },
          uptime: { type: 'number' },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
    },
    responses: {
      Unauthorized: {
        description: 'Missing or invalid bearer token.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      RateLimited: {
        description: 'Too many requests.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      BadRequest: {
        description: 'Invalid input.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      TatumKeyMissing: {
        description: 'Tatum API key is not configured.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
      ServerError: {
        description: 'Unexpected server error.',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
      },
    },
  },
  security: [{ bearerAuth: [] }],
  paths: {
    '/openapi.json': {
      get: {
        tags: ['Ops'],
        summary: 'This OpenAPI document',
        security: [],
        responses: {
          200: {
            description: 'OpenAPI 3.0 description of this API.',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/status': {
      get: {
        tags: ['Auth'],
        summary: 'Public status',
        security: [],
        responses: {
          200: {
            description: 'Server status.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Status' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Exchange the shared password for a bearer token',
        security: [],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/LoginRequest' } } },
        },
        responses: {
          200: {
            description: 'Token issued.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/LoginResponse' } } },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/state': {
      get: {
        tags: ['Wallets'],
        summary: 'List wallets and balances',
        description:
          'Balances can come from a short cache instead of a fresh on-chain read. ' +
          'The cache lasts TATUM_BALANCE_CACHE_MS milliseconds, 30 seconds by default. ' +
          'A cached value is returned at once and refreshed in the background, so the same wallet can show a different balance on a later call.',
        responses: {
          200: {
            description: 'Current wallets.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/State' } } },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
        },
      },
    },
    '/wallets/onchain-balance': {
      get: {
        tags: ['Wallets'],
        summary: 'Read an on-chain balance from Tatum',
        parameters: [
          {
            name: 'address',
            in: 'query',
            required: true,
            schema: { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' },
          },
          {
            name: 'chain',
            in: 'query',
            required: false,
            schema: { type: 'string', default: 'ethereum' },
            description: 'Chain alias such as ethereum, polygon, bsc, avalanche, or arbitrum.',
          },
        ],
        responses: {
          200: {
            description: 'On-chain balance.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/OnchainBalance' } } },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          404: {
            description: 'Wallet not owned by this user.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
          502: {
            description: 'Tatum API failure.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          503: { $ref: '#/components/responses/TatumKeyMissing' },
        },
      },
    },
    '/wallets/export': {
      get: {
        tags: ['Wallets'],
        summary: 'Export wallets without private keys',
        parameters: [
          {
            name: 'format',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['json', 'csv'], default: 'json' },
          },
        ],
        responses: {
          200: {
            description: 'JSON export, or CSV text when format=csv.',
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ExportResponse' } },
              'text/csv': { schema: { type: 'string' } },
            },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/wallets/generate': {
      post: {
        tags: ['Wallets'],
        summary: 'Generate wallets',
        requestBody: {
          required: false,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/GenerateRequest' } } },
        },
        responses: {
          200: {
            description: 'Wallets created.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/GenerateResponse' } } },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
        },
      },
    },
    '/wallets/fill-sequence': {
      post: {
        tags: ['Wallets'],
        summary: 'Top up a list of wallets in sequence',
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            description: 'Retry-safe key. A repeated key returns the first response without sending again.',
            schema: { type: 'string', minLength: 1, maxLength: 128 },
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/FillRequest' } } },
        },
        responses: {
          200: {
            description: 'Per-wallet results.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/FillResponse' } } },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
          503: { $ref: '#/components/responses/TatumKeyMissing' },
        },
      },
    },
    '/wallets/topup': {
      post: {
        tags: ['Wallets'],
        summary: 'Top up one wallet',
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            description: 'Retry-safe key. A repeated key returns the first response without sending again.',
            schema: { type: 'string', minLength: 1, maxLength: 128 },
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/TopupRequest' } } },
        },
        responses: {
          200: {
            description: 'Updated wallet.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/TopupResponse' } } },
          },
          400: { $ref: '#/components/responses/BadRequest' },
          401: { $ref: '#/components/responses/Unauthorized' },
          404: {
            description: 'Wallet not found.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
          503: { $ref: '#/components/responses/TatumKeyMissing' },
        },
      },
    },
    '/wallets/reset': {
      post: {
        tags: ['Wallets'],
        summary: 'Remove all wallets for the user',
        responses: {
          200: {
            description: 'Wallets cleared.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/ResetResponse' } } },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
        },
      },
    },
    '/operator/refill': {
      post: {
        tags: ['Admin'],
        summary: 'Refill a list of wallets with the operator key (admin only)',
        description:
          'Needs the x-admin-password header. Real sends count against the per-user daily cap, set by TATUM_DAILY_TOPUP_CAP.',
        parameters: [
          {
            name: 'x-admin-password',
            in: 'header',
            required: true,
            schema: { type: 'string', format: 'password' },
          },
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: false,
            description: 'Retry-safe key. A repeated key returns the first response without sending again.',
            schema: { type: 'string', minLength: 1, maxLength: 128 },
          },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/FillRequest' } } },
        },
        responses: {
          200: {
            description: 'Per-wallet results.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/RefillResponse' } } },
          },
          400: {
            description: 'Invalid input, or the daily operator topup limit was reached.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          401: {
            description: 'Missing or wrong admin password.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
          503: {
            description: 'Admin password or Tatum API key is not configured.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/migration/dry-run': {
      post: {
        tags: ['Admin'],
        summary: 'Preview store migration changes without writing',
        parameters: [
          {
            name: 'x-admin-password',
            in: 'header',
            required: false,
            schema: { type: 'string', format: 'password' },
          },
        ],
        responses: {
          200: {
            description: 'Preview of pending changes.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/MigrationResult' } } },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
          503: {
            description: 'TATUM_ADMIN_PASSWORD is not configured.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/admin/backup': {
      post: {
        tags: ['Admin'],
        summary: 'Copy the encrypted wallet store to <store>.bak',
        parameters: [
          {
            name: 'x-admin-password',
            in: 'header',
            required: false,
            schema: { type: 'string', format: 'password' },
          },
        ],
        responses: {
          200: {
            description: 'Backup written.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/BackupResult' } } },
          },
          401: { $ref: '#/components/responses/Unauthorized' },
          404: {
            description: 'Wallet store does not exist yet.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
          500: { $ref: '#/components/responses/ServerError' },
          503: {
            description: 'TATUM_ADMIN_PASSWORD is not configured.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } },
          },
        },
      },
    },
    '/healthz': {
      get: {
        tags: ['Ops'],
        summary: 'Liveness probe',
        security: [],
        responses: {
          200: {
            description: 'Process is alive.',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    status: { type: 'string' },
                    walletsFile: { type: 'string', nullable: true },
                    hasKey: { type: 'boolean' },
                  },
                },
              },
            },
          },
          429: { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
    '/readyz': {
      get: {
        tags: ['Ops'],
        summary: 'Readiness probe',
        security: [],
        responses: {
          200: {
            description: 'Ready to serve.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Readiness' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
          503: {
            description: 'Not ready.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Readiness' } } },
          },
        },
      },
    },
    '/metrics': {
      get: {
        tags: ['Ops'],
        summary: 'Request and error counts',
        security: [],
        responses: {
          200: {
            description: 'Current metrics.',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Metrics' } } },
          },
          429: { $ref: '#/components/responses/RateLimited' },
        },
      },
    },
  },
}
