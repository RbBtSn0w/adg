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
 * Cloudflare Pages Functions middleware entry point.
 *
 * @param {{
 *   request: Request & { cf?: { country?: unknown } },
 *   env?: { ADG_ANALYTICS?: { writeDataPoint?: (point: unknown) => void } },
 *   next: () => Promise<Response>,
 * }} context
 * @returns {Promise<Response>}
 */
export async function onRequest(context) {
  const response = await context.next();

  const analytics = context.env?.ADG_ANALYTICS;
  if (!analytics || typeof analytics.writeDataPoint !== "function") {
    return response;
  }

  try {
    const dataPoint = buildAnalyticsDataPoint(context.request, response);
    if (dataPoint) {
      analytics.writeDataPoint(dataPoint);
    }
  } catch {
    // Never fail or alter static asset delivery if analytics recording throws.
  }

  return response;
}
