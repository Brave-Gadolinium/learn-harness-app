/**
 * Детерминированные проверки Host/Origin для локального режима.
 * Модель и тело запроса никогда не участвуют в этих проверках.
 */

export type HostInfo = {
  hostname: string;
  host: string;
};

export type OriginCheckOptions = {
  /** Для изменяющих состояние запросов Origin обязателен. */
  requireOrigin?: boolean;
  /** Для login/setup — дополнительный заголовок, который нельзя послать простой HTML-формой. */
  requireClientHeader?: boolean;
};

export type OriginFailureReason =
  | "HOST_NOT_ALLOWED"
  | "ORIGIN_NOT_ALLOWED"
  | "ORIGIN_MISSING"
  | "CROSS_SITE_REQUEST"
  | "CLIENT_HEADER_MISSING";

export type OriginCheckResult =
  | { ok: true; origin: string; host: string }
  | { ok: false; status: 403; reason: OriginFailureReason };

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const LOCAL_CLIENT_HEADER = "x-local-ai-client";
export const LOCAL_CLIENT_HEADER_VALUE = "1";

/** Разбирает только корректный заголовок Host без userinfo, пути, пробелов и запятых. */
export function parseHostHeader(raw: string | null | undefined): HostInfo | null {
  if (!raw) return null;
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 255) return null;
  if (/[\s/\\@?#,]/.test(host)) return null;

  let url: URL;
  try {
    url = new URL(`http://${host}/`);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  if (url.port === "0") return null;
  if (url.host.toLowerCase() !== host) return null;
  return { hostname: url.hostname.toLowerCase(), host };
}

export function isLoopbackHostHeader(raw: string | null | undefined): boolean {
  const parsed = parseHostHeader(raw);
  return Boolean(parsed && LOOPBACK_HOSTNAMES.has(parsed.hostname));
}

/**
 * В 0.9 LAN выключен, поэтому допустимы только loopback Host.
 * Origin должен точно совпадать со схемой и Host запроса.
 */
export function validateRequestOrigin(
  request: Pick<Request, "headers" | "url" | "method">,
  options: OriginCheckOptions = {},
): OriginCheckResult {
  const hostInfo = parseHostHeader(request.headers.get("host"));
  if (!hostInfo || !LOOPBACK_HOSTNAMES.has(hostInfo.hostname)) {
    return { ok: false, status: 403, reason: "HOST_NOT_ALLOWED" };
  }

  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url);
  } catch {
    return { ok: false, status: 403, reason: "HOST_NOT_ALLOWED" };
  }
  if (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:") {
    return { ok: false, status: 403, reason: "HOST_NOT_ALLOWED" };
  }

  const expectedOrigin = `${requestUrl.protocol}//${hostInfo.host}`;

  const fetchSite = request.headers.get("sec-fetch-site");
  if (
    fetchSite !== null &&
    fetchSite !== "" &&
    fetchSite.toLowerCase() !== "same-origin" &&
    fetchSite.toLowerCase() !== "none"
  ) {
    return { ok: false, status: 403, reason: "CROSS_SITE_REQUEST" };
  }

  const originHeader = request.headers.get("origin");
  if (originHeader === null) {
    if (options.requireOrigin) {
      return { ok: false, status: 403, reason: "ORIGIN_MISSING" };
    }
  } else {
    let origin: URL;
    try {
      origin = new URL(originHeader);
    } catch {
      return { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" };
    }
    if (
      (origin.protocol !== "http:" && origin.protocol !== "https:") ||
      origin.origin !== expectedOrigin
    ) {
      return { ok: false, status: 403, reason: "ORIGIN_NOT_ALLOWED" };
    }
  }

  if (
    options.requireClientHeader &&
    request.headers.get(LOCAL_CLIENT_HEADER) !== LOCAL_CLIENT_HEADER_VALUE
  ) {
    return { ok: false, status: 403, reason: "CLIENT_HEADER_MISSING" };
  }

  return { ok: true, origin: expectedOrigin, host: hostInfo.host };
}
