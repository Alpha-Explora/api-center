import { Injectable, LoggerService as NestLoggerService } from "@nestjs/common";
import winston from "winston";
import { ConfigService } from "../config/config.service";

const buildBaseFormat = (environment: string) =>
  winston.format.combine(
    winston.format.timestamp({ format: "YYYY-MM-DD HH:mm:ss.SSS" }),
    winston.format.errors({ stack: true }),
    winston.format((info) => {
      info.service = "api-center";
      info.environment = environment;
      return info;
    })(),
  );

const buildDevFormat = (environment: string) =>
  winston.format.combine(
    buildBaseFormat(environment),
    winston.format.colorize(),
    winston.format.printf(({ timestamp, level, message, service, ...meta }) => {
      const metaStr =
        Object.keys(meta).length > 1 ? ` ${JSON.stringify(meta)}` : "";
      return `${timestamp} [${service}] ${level}: ${message}${metaStr}`;
    }),
  );

const buildProdFormat = (environment: string) =>
  winston.format.combine(buildBaseFormat(environment), winston.format.json());

@Injectable()
export class LoggerService implements NestLoggerService {
  private readonly winstonLogger: winston.Logger;

  constructor(private readonly config: ConfigService) {
    const isProduction = this.config.isProduction;
    const environment = this.config.nodeEnv;

    this.winstonLogger = winston.createLogger({
      level: isProduction ? "info" : "debug",
      format: isProduction
        ? buildProdFormat(environment)
        : buildDevFormat(environment),
      defaultMeta: { service: "api-center" },
      transports: [new winston.transports.Console()],
      exitOnError: false,
    });
  }

  log(message: string, context?: string) {
    this.winstonLogger.info(message, { context });
  }

  error(message: string, trace?: string, context?: string) {
    this.winstonLogger.error(message, { trace, context });
  }

  warn(message: string, context?: string) {
    this.winstonLogger.warn(message, { context });
  }

  debug(message: string, context?: string) {
    this.winstonLogger.debug(message, { context });
  }

  verbose(message: string, context?: string) {
    this.winstonLogger.verbose(message, { context });
  }

  info(message: string, meta?: Record<string, unknown>) {
    this.winstonLogger.info(message, meta);
  }

  get morganStream() {
    return {
      write: (msg: string) => {
        this.winstonLogger.info(msg.trim(), { component: "http" });
      },
    };
  }
}
