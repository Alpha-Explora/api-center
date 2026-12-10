import { initTracing } from "./tracing";
initTracing();

import { NestFactory } from "@nestjs/core";
import express, { Request } from "express";
import { ValidationPipe } from "@nestjs/common";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import helmet from "helmet";
import { AppModule } from "./app.module";
import { LoggerService } from "./shared/logger.service";
import { ConfigService } from "./config/config.service";
import { loadGcpSecretsIntoEnv } from "./config/gcp-secret-loader";
import { AllExceptionsFilter } from "./shared/filters/all-exceptions.filter";
import { CorrelationIdInterceptor } from "./shared/interceptors/correlation-id.interceptor";
import { AuditLogInterceptor } from "./shared/interceptors/audit-log.interceptor";
import { MetricsInterceptor } from "./metrics/metrics.interceptor";

async function bootstrap() {
  await loadGcpSecretsIntoEnv({
    info: (message: string) => console.log(`[Bootstrap] ${message}`),
    warn: (message: string) => console.warn(`[Bootstrap] ${message}`),
  });

  const app = await NestFactory.create(AppModule, {
    bufferLogs: true,
    bodyParser: false,
  });

  const captureRawBody = (
    request: Request,
    _response: unknown,
    body: Buffer,
  ) => {
    (request as Request & { rawBody?: Buffer }).rawBody = Buffer.from(body);
  };
  app.use(express.json({ limit: "100kb", verify: captureRawBody }));
  app.use(
    express.urlencoded({
      extended: true,
      limit: "100kb",
      verify: captureRawBody,
    }),
  );

  const logger = app.get(LoggerService);
  const config = app.get(ConfigService);
  app.useLogger(logger);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      contentSecurityPolicy: false,
    }),
  );

  app.enableCors({
    origin: config.cors.origin,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Correlation-ID",
      "X-Platform-Secret",
      "Idempotency-Key",
      "APICenter-Version",
      "APICenter-SDK",
    ],
    exposedHeaders: [
      "X-Correlation-ID",
      "Retry-After",
      "x-idempotency-replayed",
      "X-Next-Cursor",
    ],
    credentials: true,
    maxAge: 86_400,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalInterceptors(
    app.get(CorrelationIdInterceptor),
    app.get(AuditLogInterceptor),
    app.get(MetricsInterceptor),
  );

  app.useGlobalFilters(app.get(AllExceptionsFilter));

  app.setGlobalPrefix("api/v1");

  const isSwaggerEnabled = process.env.ENABLE_SWAGGER === "true";
  if (isSwaggerEnabled) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle("APICenter Gateway API")
      .setDescription(
        "Shared services, payments and published APIs for applications with an APICenter key",
      )
      .setVersion("1.0.0")
      .addBearerAuth()
      .build();

    const swaggerDoc = SwaggerModule.createDocument(app, swaggerConfig, {
      deepScanRoutes: true,
    });
    SwaggerModule.setup("api/docs", app, swaggerDoc, {
      jsonDocumentUrl: "api/docs-json",
    });
  }

  app.enableShutdownHooks();

  await app.listen(config.port);

  logger.log(
    `────────────────────────────────────────────────────`,
    "Bootstrap",
  );
  logger.log(`  APICenter gateway  |  port: ${config.port}`, "Bootstrap");
  logger.log(`  environment        |  ${config.nodeEnv}`, "Bootstrap");
  logger.log(
    `  CORS origins       |  ${JSON.stringify(config.cors.origin)}`,
    "Bootstrap",
  );
  logger.log(`  swagger enabled    |  ${isSwaggerEnabled}`, "Bootstrap");
  logger.log(`  shared state       |  Postgres; counters in memory`, "Bootstrap");
  logger.log(
    `────────────────────────────────────────────────────`,
    "Bootstrap",
  );
}

bootstrap();
