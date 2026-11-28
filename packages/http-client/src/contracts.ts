/**
 * Public contracts of `@factoria-js/http-client`.
 *
 * The client is a thin layer over `fetch` that adds JSON helpers, timeouts,
 * retries with backoff, a concurrency-limited pool, test fakes and SSRF
 * protection for URLs that originate from users.
 */

/** A single resolved address of a host. */
export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/** Resolves a host name to every address it points to. */
export type HostResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

/** Retry policy: `count` extra attempts, waiting `backoffMs[attempt]` between them. */
export interface RetryOptions {
  readonly count: number;
  readonly backoffMs: readonly number[];
  /**
   * Response status codes that trigger a retry. Network errors always do.
   * Defaults to `[502, 503, 504]`. Include `429` to retry rate-limited responses;
   * `Retry-After` (seconds or HTTP-date) is honoured and capped by the max `backoffMs` entry.
   */
  readonly on: readonly number[];
}

/** Per-exchange settings a transport receives besides the request. */
export interface TransportOptions {
  /** The proxy for this exchange (`http`, `https`, `socks5`, `socks5h`), already checked against `noProxy`. */
  readonly proxyUrl?: string;
}

/**
 * Performs one HTTP exchange without following redirects.
 * `pinned` is set in untrusted mode: the socket MUST connect to that address.
 */
export type HttpTransport = (request: Request, pinned?: ResolvedAddress, options?: TransportOptions) => Promise<Response>;

export type Awaitable<T> = T | Promise<T>;

/** Anything `fetch` accepts as a request body. */
export type RequestBody = NonNullable<RequestInit['body']>;

export interface HttpClientOptions {
  /** Prefix for relative request URLs. */
  readonly baseUrl?: string;
  /** Per-attempt timeout. Default 10 000 ms. */
  readonly timeoutMs?: number;
  readonly retries?: Partial<RetryOptions>;
  /** Maximum simultaneous in-flight requests. Default 8. */
  readonly concurrency?: number;
  /** Headers sent with every request. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Treat every URL as user supplied (SSRF protection). Default false. */
  readonly untrusted?: boolean;
  /** Hostnames allowed for outbound requests (exact host or `*.domain`). Checked on the first URL and every redirect hop; others throw `FCT_E106`. */
  readonly allowedHosts?: readonly string[];
  /** Redirects followed (each hop is re-vetted in untrusted mode). Default 5. */
  readonly maxRedirects?: number;
  /** Host resolver; defaults to `node:dns/promises` `lookup(all)`. */
  readonly resolver?: HostResolver;
  /** Transport override (tests, custom agents). */
  readonly transport?: HttpTransport;
  /**
   * Proxy for every request: `http://`, `https://`, `socks5://` or `socks5h://` (the proxy resolves the
   * hostname), with optional `user:pass@`. Each proxy keeps its own connection pool. Malformed: FCT_E504.
   */
  readonly proxyUrl?: string;
  /** Hosts that skip the proxy: `*`, `host`, `.domain` / `*.domain`, `host:port`, an IP or a CIDR range. */
  readonly noProxy?: readonly string[];
}

export interface RequestOptions {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Raw body. */
  readonly body?: RequestBody | null;
  /** JSON body; sets `content-type: application/json`. */
  readonly json?: unknown;
  readonly timeoutMs?: number;
  readonly retries?: Partial<RetryOptions>;
  readonly untrusted?: boolean;
  /** Overrides `HttpClientOptions.allowedHosts` for this request. */
  readonly allowedHosts?: readonly string[];
  readonly maxRedirects?: number;
  readonly signal?: AbortSignal;
  /** Proxy for this request, overriding `HttpClientOptions.proxyUrl`; `null` sends it direct. */
  readonly proxyUrl?: string | null;
  /** Overrides `HttpClientOptions.noProxy` for this request. */
  readonly noProxy?: readonly string[];
}

/** A canned reply for {@link HttpClient.fake}. */
export type FakeResponder =
  | Response
  | ((request: Request) => Awaitable<Response>)
  | {
      readonly status?: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly body?: string;
      readonly json?: unknown;
    };

/** Fake table: URL pattern (a `*` matches any run of characters) to reply. */
export type FakeTable = Readonly<Record<string, FakeResponder>>;

/** A request seen by the client, kept for assertions in tests. */
export interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | null;
  readonly faked: boolean;
}

export interface HttpClient {
  request(url: string, options?: RequestOptions): Promise<Response>;
  get(url: string, options?: RequestOptions): Promise<Response>;
  post(url: string, options?: RequestOptions): Promise<Response>;
  put(url: string, options?: RequestOptions): Promise<Response>;
  patch(url: string, options?: RequestOptions): Promise<Response>;
  delete(url: string, options?: RequestOptions): Promise<Response>;
  /** Sends the request and parses a successful JSON response. */
  json<T = unknown>(url: string, options?: RequestOptions): Promise<T>;
  /** A copy of this client that treats every URL as user supplied. */
  userUrl(url: string, options?: RequestOptions): Promise<Response>;
  /** Registers fakes. Requests matching a pattern never touch the network. */
  fake(table?: FakeTable): HttpClient;
  /** Unfaked requests fail with FCT_E106 while faking is active. */
  preventStrayRequests(): HttpClient;
  allowStrayRequests(): HttpClient;
  /** Requests handled since the client was created (or {@link clearRecorded}). */
  recorded(): readonly RecordedRequest[];
  clearRecorded(): void;
}
