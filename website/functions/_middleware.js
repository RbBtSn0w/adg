/**
 * Cloudflare Pages Functions middleware for zero-client-JS, privacy-preserving
 * server-side funnel analytics on the ADG marketing site.
 *
 * Privacy guarantees:
 * - Zero client-side JavaScript (retains `script-src 'none'` in `website/_headers`).
 * - Zero cookies read or set.
 * - Zero IP addresses, User-Agent strings, query parameters, or full Referer URLs stored.
 * - Graceful no-op when `env.ADG_ANALYTICS` is not bound (local preview or unconfigured).
 * - Never alters or blocks static asset responses.
 *
 * Cloudflare Analytics Engine data point schema:
 * - indexes[0]: event name (`"page_view"` | `"demo_video"` | `"demo_gif"`)
 * - blobs[0]:   event name
 * - blobs[1]:   normalized route path (`"/"` | `"/assets/workflow.mp4"` | `"/assets/workflow.gif"`)
 * - blobs[2]:   sanitized referer host (`"direct"` | `"self"` | lowercase hostname)
 * - blobs[3]:   coarse 2-letter ISO country code from `request.cf.country`, or `"unknown"`
 * - doubles[0]: count (always `1`)
 * - doubles[1]: HTTP response status code (2xx/3xx)
 */

const INITIAL_RANGE_RE = /^bytes=0-/i;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const MAX_REFERER_HOST_LENGTH = 128;

/**
 * Classifies an incoming request into an anonymous funnel event, or returns
 * `null` for non-GET methods, continuation byte ranges, and untracked assets.
 *
 * @param {Request} request
 * @returns {{ event: string, path: string } | null}
 */
export function classifyEvent(request) {
  if (!request || request.method !== "GET") {
    return null;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }

  switch (url.pathname) {
    case "/":
    case "/index.html":
      return { event: "page_view", path: "/" };

    case "/assets/workflow.mp4": {
      const range = request.headers.get("range");
      if (range && !INITIAL_RANGE_RE.test(range.trim())) {
        return null;
      }
      return { event: "demo_video", path: "/assets/workflow.mp4" };
    }

    case "/assets/workflow.gif":
      return { event: "demo_gif", path: "/assets/workflow.gif" };

    default:
      return null;
  }
}

/**
 * Extracts only the sanitized lowercase hostname from the `Referer` header,
 * stripping credentials, port, path, query string, and fragment.
 *
 * @param {Request} request
 * @param {URL} requestUrl
 * @returns {string}
 */
export function extractRefererHost(request, requestUrl) {
  const raw = request.headers.get("referer");
  if (!raw) {
    return "direct";
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return "direct";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "direct";
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || IPV4_RE.test(host) || host.includes(":")) {
    return "direct";
  }

  if (host === requestUrl.hostname.toLowerCase()) {
    return "self";
  }

  return host.slice(0, MAX_REFERER_HOST_LENGTH);
}

/**
 * Extracts only a coarse 2-letter ISO country code if provided by Cloudflare.
 *
 * @param {Request & { cf?: { country?: unknown } }} request
 * @returns {string}
 */
function extractCountry(request) {
  const country = request?.cf?.country;
  if (typeof country === "string" && COUNTRY_RE.test(country) && country !== "XX") {
    return country;
  }
  return "unknown";
}

/**
 * Builds an Analytics Engine data point for a tracked request/response pair,
 * or returns `null` when the request should not be recorded.
 *
 * @param {Request & { cf?: { country?: unknown } }} request
 * @param {Response} response
 * @returns {{ indexes: string[], blobs: string[], doubles: number[] } | null}
 */
export function buildAnalyticsDataPoint(request, response) {
  if (!response || response.status < 200 || response.status >= 400) {
    return null;
  }

  const classified = classifyEvent(request);
  if (!classified) {
    return null;
  }

  const requestUrl = new URL(request.url);
  const refererHost = extractRefererHost(request, requestUrl);
  const country = extractCountry(request);

  return {
    indexes: [classified.event],
    blobs: [classified.event, classified.path, refererHost, country],
    doubles: [1, response.status],
  };
}

/**
 * Resolves an optional OTLP/HTTP JSON trace endpoint from env, respecting
 * standard telemetry opt-out flags. Never defaults to the CLI protobuf gateway.
 *
 * @param {Record<string, unknown> | undefined} env
 * @returns {string | null}
 */
export function resolveOtelTracesEndpoint(env) {
  if (!env) return null;
  if (
    env.OTEL_SDK_DISABLED === "true" ||
    env.DISABLE_TELEMETRY === "1" ||
    env.DO_NOT_TRACK === "1"
  ) {
    return null;
  }
  const tracesRaw =
    typeof env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT === "string"
      ? env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT.trim()
      : "";
  const genericRaw =
    typeof env.OTEL_EXPORTER_OTLP_ENDPOINT === "string"
      ? env.OTEL_EXPORTER_OTLP_ENDPOINT.trim()
      : "";
  const raw = tracesRaw || genericRaw;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!tracesRaw) {
      const path = url.pathname.replace(/\/+$/, "");
      url.pathname = path.endsWith("/v1/traces") ? path : `${path}/v1/traces`;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/**
 * Generates lowercase hex trace/span IDs using Web Crypto.
 *
 * @param {number} byteLength
 * @returns {string}
 */
function randomHex(byteLength) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Builds a privacy-safe OTLP/HTTP JSON ExportTraceServiceRequest payload for
 * the analytics recording outcome (no IP, Cookie, UA, query, or raw errors).
 *
 * @param {{
 *   event?: string,
 *   route?: string,
 *   status?: number,
 *   outcome: "recorded" | "skipped" | "error",
 *   startTimeMs: number,
 *   endTimeMs: number,
 * }} input
 * @returns {Record<string, unknown>}
 */
export function buildAnalyticsOtelPayload(input) {
  const attributes = [
    { key: "adg.analytics.outcome", value: { stringValue: input.outcome } },
  ];
  if (input.event) {
    attributes.push({ key: "adg.analytics.event", value: { stringValue: input.event } });
  }
  if (input.route) {
    attributes.push({ key: "adg.analytics.route", value: { stringValue: input.route } });
  }
  if (typeof input.status === "number") {
    attributes.push({ key: "http.response.status_code", value: { intValue: String(input.status) } });
  }
  if (input.outcome === "error") {
    attributes.push({ key: "error.type", value: { stringValue: "analytics_write_failed" } });
  }

  const startNano = `${BigInt(Math.trunc(input.startTimeMs)) * 1_000_000n}`;
  const endNano = `${BigInt(Math.max(Math.trunc(input.endTimeMs), Math.trunc(input.startTimeMs))) * 1_000_000n}`;

  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: "adg-marketing-site" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "adg.marketing.analytics" },
            spans: [
              {
                traceId: randomHex(16),
                spanId: randomHex(8),
                name: "adg.marketing.analytics",
                kind: 1, // SPAN_KIND_INTERNAL
                startTimeUnixNano: startNano,
                endTimeUnixNano: endNano,
                attributes,
                status: input.outcome === "error" ? { code: 2 } : { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  };
}

/**
 * Exports an OTLP/HTTP JSON trace payload fail-open without affecting responses.
 *
 * @param {string} endpoint
 * @param {Record<string, unknown>} payload
 * @returns {Promise<void>}
 */
async function exportOtelPayload(endpoint, payload) {
  try {
    await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    // Fail-open: telemetry export must never impact static asset delivery.
  }
}

/**
 * Cloudflare Pages Functions middleware entry point.
 *
 * @param {{
 *   request: Request & { cf?: { country?: unknown } },
 *   env?: {
 *     ADG_ANALYTICS?: { writeDataPoint?: (point: unknown) => void },
 *     OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string,
 *     OTEL_EXPORTER_OTLP_ENDPOINT?: string,
 *     OTEL_SDK_DISABLED?: string,
 *     DISABLE_TELEMETRY?: string,
 *     DO_NOT_TRACK?: string,
 *   },
 *   next: () => Promise<Response>,
 *   waitUntil?: (promise: Promise<unknown>) => void,
 * }} context
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const response = await context.next();

  const analytics = context.env?.ADG_ANALYTICS;
  const otelEndpoint = resolveOtelTracesEndpoint(context.env);
  const hasAnalytics = Boolean(analytics && typeof analytics.writeDataPoint === "function");

  if (!hasAnalytics && !otelEndpoint) {
    return response;
  }

  const startTimeMs = Date.now();
  let classified = null;
  let outcome = "skipped";

  try {
    classified = classifyEvent(context.request);
    if (hasAnalytics) {
      const dataPoint = buildAnalyticsDataPoint(context.request, response);
      if (dataPoint) {
        analytics.writeDataPoint(dataPoint);
        outcome = "recorded";
      }
    }
  } catch {
    outcome = "error";
    console.error(JSON.stringify({
      name: "adg.marketing.analytics",
      outcome: "error",
      error_type: "analytics_write_failed",
      event: classified?.event ?? "unknown",
    }));
  }

  const isTrackedResponse = Boolean(
    classified && response && response.status >= 200 && response.status < 400,
  );
  const shouldExportSpan = hasAnalytics
    ? outcome === "recorded" || outcome === "error"
    : isTrackedResponse;

  if (otelEndpoint && shouldExportSpan) {
    const payload = buildAnalyticsOtelPayload({
      event: classified?.event,
      route: classified?.path,
      status: response?.status,
      outcome,
      startTimeMs,
      endTimeMs: Date.now(),
    });
    const exportPromise = exportOtelPayload(otelEndpoint, payload);
    if (typeof context.waitUntil === "function") {
      context.waitUntil(exportPromise);
    }
  }

  return response;
}
