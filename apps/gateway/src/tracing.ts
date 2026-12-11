import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { diag, DiagConsoleLogger, DiagLogLevel } from "@opentelemetry/api";

if (process.env.NODE_ENV !== "production") {
  diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.WARN);
}

let sdk: NodeSDK | null = null;

export function initTracing(opts?: {
  otlpTracesEndpoint?: string;
  jaegerEndpoint?: string;
  serviceName?: string;
}): void {
  const otlpTracesEndpoint =
    opts?.otlpTracesEndpoint ||
    opts?.jaegerEndpoint ||
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ||
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ||
    process.env.JAEGER_ENDPOINT ||
    "http://localhost:4318/v1/traces";
  const serviceName =
    opts?.serviceName || process.env.OTEL_SERVICE_NAME || "api-center";

  const traceExporter = new OTLPTraceExporter({
    url: otlpTracesEndpoint,
  });

  sdk = new NodeSDK({
    serviceName,
    spanProcessors: [new BatchSpanProcessor(traceExporter)],
    instrumentations: [
      getNodeAutoInstrumentations({
        "@opentelemetry/instrumentation-fs": { enabled: false },
      }),
    ],
  });

  sdk.start();
  console.log(
    `[Tracing] OpenTelemetry initialized — exporting via OTLP HTTP to ${otlpTracesEndpoint}`,
  );

  process.on("SIGTERM", () => {
    sdk?.shutdown().catch(console.error);
  });
}
