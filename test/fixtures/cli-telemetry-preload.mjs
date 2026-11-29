import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { trace } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";

const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
trace.setGlobalTracerProvider(provider);

const failingLockPath = process.env.ADG_TEST_CLI_FAILING_LOCK_PATH;
if (failingLockPath) {
  const readFileSync = fs.readFileSync;
  fs.readFileSync = (file, ...args) => {
    if (file === failingLockPath) throw new TypeError("synthetic lock read failure");
    return readFileSync(file, ...args);
  };
  syncBuiltinESMExports();
}

process.on("exit", () => {
  const spans = exporter.getFinishedSpans().map(({ name, kind, status, attributes }) => ({ name, kind, status, attributes }));
  fs.writeFileSync(process.env.ADG_TEST_CLI_SPANS_FILE, JSON.stringify(spans));
});
