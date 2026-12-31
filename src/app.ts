import { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { cleanupOpenApiDoc } from 'nestjs-zod';
import { AppModule } from './app.module';
import { env } from './config/env';

export function configureApp(app: NestExpressApplication): INestApplication {
  const config = env();
  app.useLogger(app.get(Logger));
  app.set('trust proxy', config.TRUST_PROXY ? 1 : false);
  app.use(helmet());
  app.use(cookieParser());
  // Public intake endpoints are called by forms embedded on any website (no credentials);
  // the CRM API only answers the configured origins, with credentials.
  app.enableCors((req: { url?: string }, cb: (err: Error | null, options: object) => void) =>
    cb(
      null,
      req.url?.startsWith('/api/v1/intake/')
        ? { origin: '*', credentials: false, exposedHeaders: ['x-correlation-id'] }
        : { origin: config.corsOrigins, credentials: true, exposedHeaders: ['x-correlation-id'] },
    ),
  );
  app.setGlobalPrefix('api/v1');
  const doc = SwaggerModule.createDocument(
    app,
    new DocumentBuilder()
      .setTitle('LeadFlow API')
      .setDescription('Lead intake, AI enrichment and scoring, transactional routing and CRM sync.')
      .setVersion('1.0')
      .addBearerAuth()
      .build(),
  );
  SwaggerModule.setup('api/docs', app, cleanupOpenApiDoc(doc), { jsonDocumentUrl: 'api/docs/json' });
  return app;
}

export async function createApp(): Promise<NestExpressApplication> {
  // rawBody: provider webhooks (Cal.com) are verified against the exact bytes they signed.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: true, rawBody: true });
  configureApp(app);
  return app;
}
