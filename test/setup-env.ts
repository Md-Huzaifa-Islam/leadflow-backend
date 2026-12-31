// Defaults for local runs against the docker compose services (Postgres :5434, Redis :6380).
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://leadflow:leadflow@localhost:5434/leadflow_test';
process.env.REDIS_URL ??= 'redis://localhost:6380/1';
process.env.QUEUE_PREFIX ??= `leadflow-test-${process.env.JEST_WORKER_ID ?? '1'}`;
process.env.JWT_SECRET ??= 'test-secret-test-secret-test-secret-123';
process.env.LOG_LEVEL ??= 'silent';
process.env.LOGIN_RATE_LIMIT_PER_MINUTE ??= '1000';
process.env.INTAKE_RATE_LIMIT_PER_MINUTE ??= '100000';
process.env.LLM_PROVIDER ??= 'mock';
process.env.CRM_PROVIDER ??= 'mock';
process.env.WEBHOOK_ALLOW_PRIVATE_URLS ??= 'true';
process.env.TWILIO_AUTH_TOKEN ??= 'twilio-test-token';
process.env.CALCOM_WEBHOOK_SECRET ??= 'cal-test-secret';
process.env.APP_URL ??= 'http://localhost:3000';
