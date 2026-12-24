/**
 * Minimal Model Context Protocol (MCP) client.
 *
 * Supports:
 *  - Streamable HTTP transport (2025-03-26 / 2025-06-18): JSON or SSE responses
 *  - Legacy HTTP+SSE transport (2024-11-05) as an automatic fallback when the
 *    server rejects POST initialize with 404/405 (the server only exposes GET SSE)
 *  - JSON-RPC 2.0 initialize handshake, notifications/initialized, paginated
 *    tools/list, and tools/call
 *  - Bearer, API key header, Basic auth and extra custom headers
 *  - Per-request timeouts and explicit user cancellation
 *
 * The module has no React or DOM-only dependencies so it can be tested with a
 * plain Node mock server.
 */

export type JsonObject = Record<string, unknown>;

export type McpAuthConfig =
  | { type: "none" }
  | { type: "bearer"; token: string }
  | { type: "apiKey"; headerName: string; apiKey: string }
  | { type: "basic"; username: string; password: string };

export type McpTransport = "streamable-http" | "sse";

export interface McpClientOptions {
  url: string;
  auth?: McpAuthConfig;
  extraHeaders?: Record<string, string>;
  clientInfo?: { name: string; version: string };
  protocolVersion?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Called when an established legacy SSE stream drops unexpectedly. */
  onConnectionLost?: (reason: string) => void;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: JsonObject;
  outputSchema?: JsonObject;
  annotations?: JsonObject;
  [key: string]: unknown;
}

export interface McpCallResult {
  content?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpInitializeResult {
  protocolVersion?: string;
  capabilities?: JsonObject;
  serverInfo?: JsonObject;
  instructions?: string;
  [key: string]: unknown;
}

export interface McpCallResponse {
  result: McpCallResult;
  raw: JsonRpcResponse;
  httpStatus: number;
  latencyMs: number;
  transport: McpTransport;
}

export interface JsonRpcErrorObject {
  code?: number | string;
  message?: string;
  data?: unknown;
  [key: string]: unknown;
}

export interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
  [key: string]: unknown;
}

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_CLIENT_INFO = { name: "DevTools MCP Client", version: "1.0.0" };

const LEGACY_FALLBACK_STATUSES = new Set([404, 405]);
const MAX_TOOL_PAGES = 100;
const DEFAULT_TIMEOUT_MS = 60_000;

const isPlainObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const nowMs = (): number =>
  typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();

export class McpError extends Error {
  code: string | number | undefined;
  status: number | undefined;
  data: unknown;

  constructor(
    message: string,
    options?: { code?: string | number; status?: number; data?: unknown },
  ) {
    super(message);
    this.name = "McpError";
    this.code = options?.code;
    this.status = options?.status;
    this.data = options?.data;
  }
}

/** Raised when a server tells us the MCP session no longer exists (HTTP 404). */
export class McpSessionExpiredError extends McpError {
  constructor(message: string, options?: { status?: number }) {
    super(message, { code: "SESSION_EXPIRED", status: options?.status ?? 404 });
    this.name = "McpSessionExpiredError";
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "Unknown error";
  }
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR";
  }
  return typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "AbortError";
}

/** Normalizes and validates the MCP endpoint URL. */
export function normalizeMcpUrl(input: string): string {
  const trimmed = (input ?? "").trim();
  if (!trimmed) throw new McpError("Enter the MCP server URL.");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new McpError("Enter a valid URL (for example https://mcp.example.com/mcp).");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new McpError("Only http:// and https:// MCP server URLs are supported.");
  }
  if (url.username || url.password) {
    throw new McpError(
      "Remove the username and password from the URL; use the Basic auth fields instead.",
    );
  }
  url.hash = "";
  return url.toString();
}

/** Redacts token-like query parameters before a URL is logged or displayed. */
export function redactMcpUrl(input: string): string {
  try {
    const url = new URL(input);
    for (const name of Array.from(url.searchParams.keys())) {
      if (/(token|key|secret|auth|password|passwd|signature|sig)/i.test(name)) {
        url.searchParams.set(name, "REDACTED");
      }
    }
    url.hash = "";
    return url.toString();
  } catch {
    return input.replace(/([?&](?:token|key|secret|auth|password|passwd|signature|sig)=)[^&]*/gi, "$1REDACTED");
  }
}

function validateHeaderValue(name: string, value: string): void {
  try {
    const probe = new Headers();
    probe.set(name, value);
  } catch {
    throw new McpError(`Invalid header name or value for "${name}".`);
  }
}

/** Builds the auth headers for the selected auth mode. */
export function buildAuthHeaders(auth: McpAuthConfig | undefined): Record<string, string> {
  if (!auth || auth.type === "none") return {};
  if (auth.type === "bearer") {
    const token = (auth.token ?? "").trim();
    if (!token) throw new McpError("Enter a bearer token, or choose a different auth type.");
    const value = `Bearer ${token}`;
    validateHeaderValue("Authorization", value);
    return { Authorization: value };
  }
  if (auth.type === "apiKey") {
    const headerName = (auth.headerName ?? "").trim();
    const apiKey = auth.apiKey ?? "";
    if (!headerName) throw new McpError("Enter the API key header name (for example X-API-Key).");
    if (!apiKey.trim()) throw new McpError("Enter an API key, or choose a different auth type.");
    validateHeaderValue(headerName, apiKey);
    return { [headerName]: apiKey };
  }
  if (auth.type === "basic") {
    const username = auth.username ?? "";
    const password = auth.password ?? "";
    if (!username.trim()) throw new McpError("Enter a username for Basic auth.");
    const value = `Basic ${encodeBase64Utf8(`${username}:${password}`)}`;
    validateHeaderValue("Authorization", value);
    return { Authorization: value };
  }
  return {};
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/** Validates an extra headers record (all values must be strings). */
export function validateHeadersRecord(input: unknown): Record<string, string> {
  if (!isPlainObject(input)) {
    throw new McpError("Custom headers must be a JSON object of header name/value pairs.");
  }
  const result: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = rawName.trim();
    if (!name) throw new McpError("Custom header names cannot be empty.");
    if (typeof rawValue !== "string") {
      throw new McpError(`Header "${name}" must have a string value.`);
    }
    validateHeaderValue(name, rawValue);
    result[name] = rawValue;
  }
  return result;
}

/** Parses the optional extra-headers textarea (blank means no extra headers). */
export function parseHeadersJson(text: string): Record<string, string> {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new McpError(`Custom headers must be valid JSON (${errorMessage(error)}).`);
  }
  if (!isPlainObject(parsed)) {
    throw new McpError('Custom headers must be a JSON object, for example {"X-API-Key":"..."}.');
  }
  return validateHeadersRecord(parsed);
}

export interface SseEvent {
  event: string;
  data: string;
  id: string | undefined;
}

/** Incremental Server-Sent Events parser (handles CRLF and chunk boundaries). */
export class SseEventParser {
  private buffer = "";
  private eventName = "";
  private dataLines: string[] = [];
  private eventId: string | undefined;

  feed(chunk: string): SseEvent[] {
    if (!chunk) return [];
    this.buffer += chunk;
    const events: SseEvent[] = [];
    for (;;) {
      let lineEndIndex = -1;
      let lineEndLength = 0;
      for (let index = 0; index < this.buffer.length; index += 1) {
        const char = this.buffer[index];
        if (char === "\n") {
          lineEndIndex = index;
          lineEndLength = 1;
          break;
        }
        if (char === "\r") {
          // A trailing CR may be the first half of a CRLF split across chunks.
          if (index === this.buffer.length - 1) break;
          lineEndIndex = index;
          lineEndLength = this.buffer[index + 1] === "\n" ? 2 : 1;
          break;
        }
      }
      if (lineEndIndex === -1) break;
      const line = this.buffer.slice(0, lineEndIndex);
      this.buffer = this.buffer.slice(lineEndIndex + lineEndLength);
      this.processLine(line, events);
    }
    return events;
  }

  end(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.endsWith("\r")) {
      const line = this.buffer.slice(0, -1);
      this.buffer = "";
      this.processLine(line, events);
    } else if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = "";
      this.processLine(line, events);
    }
    this.dispatch(events);
    return events;
  }

  private processLine(line: string, events: SseEvent[]): void {
    if (line === "") {
      this.dispatch(events);
      return;
    }
    if (line.startsWith(":")) return;
    const colonIndex = line.indexOf(":");
    let field: string;
    let value: string;
    if (colonIndex === -1) {
      field = line;
      value = "";
    } else {
      field = line.slice(0, colonIndex);
      value = line.slice(colonIndex + 1);
      if (value.startsWith(" ")) value = value.slice(1);
    }
    if (field === "event") {
      this.eventName = value;
    } else if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "id") {
      if (!value.includes("\0")) this.eventId = value;
    }
  }

  private dispatch(events: SseEvent[]): void {
    if (this.dataLines.length === 0 && this.eventName === "") return;
    events.push({
      event: this.eventName || "message",
      data: this.dataLines.join("\n"),
      id: this.eventId,
    });
    this.eventName = "";
    this.dataLines = [];
  }
}

/** Convenience parser for a complete SSE body (used for text/* responses). */
export function parseSseText(text: string): SseEvent[] {
  const parser = new SseEventParser();
  const events = parser.feed(text);
  events.push(...parser.end());
  return events;
}

function asMessageArray(value: unknown): JsonObject[] {
  if (Array.isArray(value)) return value.filter(isPlainObject);
  if (isPlainObject(value)) return [value];
  return [];
}

function isJsonRpcResponseFor(message: JsonObject, expectedId: number): boolean {
  if (message.id === undefined || message.id === null) return false;
  if (String(message.id) !== String(expectedId)) return false;
  return "result" in message || "error" in message;
}

function pickJsonRpcResponse(parsed: unknown, expectedId: number): JsonRpcResponse {
  const messages = asMessageArray(parsed);
  const match = messages.find((message) => isJsonRpcResponseFor(message, expectedId));
  if (match) return match as JsonRpcResponse;
  const errorOnly = messages.find(
    (message) => message.error !== undefined && message.error !== null,
  );
  if (errorOnly) return errorOnly as JsonRpcResponse;
  throw new McpError(`MCP server returned an unexpected response for request #${expectedId}.`);
}

function createRpcError(errorValue: unknown): McpError {
  const record = isPlainObject(errorValue) ? errorValue : {};
  const code = record.code as number | string | undefined;
  const message =
    typeof errorValue === "string"
      ? errorValue
      : typeof record.message === "string" && record.message.trim()
        ? record.message
        : "MCP server returned an error.";
  const prefix = code !== undefined ? `MCP error ${String(code)}` : "MCP error";
  return new McpError(`${prefix}: ${message}`, { code, data: record.data });
}

function handleJsonRpcResponse(
  response: JsonRpcResponse,
  expectedId: number,
): { result: unknown; raw: JsonRpcResponse } {
  if (!isPlainObject(response)) {
    throw new McpError("MCP server returned an invalid JSON-RPC response.");
  }
  if (response.error !== undefined && response.error !== null) {
    throw createRpcError(response.error);
  }
  if (!("result" in response)) {
    throw new McpError(`MCP server response for request #${expectedId} had no result.`);
  }
  return { result: response.result, raw: response };
}

function extractErrorMessage(parsed: unknown): string | null {
  if (typeof parsed === "string") return parsed.trim() || null;
  if (!isPlainObject(parsed)) return null;
  const error = parsed.error;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (isPlainObject(error) && typeof error.message === "string" && error.message.trim()) {
    return error.message.trim();
  }
  if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim();
  if (typeof parsed.detail === "string" && parsed.detail.trim()) return parsed.detail.trim();
  if (Array.isArray(parsed.detail)) {
    const parts: string[] = [];
    for (const item of parsed.detail) {
      if (typeof item === "string" && item.trim()) parts.push(item.trim());
      else if (isPlainObject(item)) {
        const text = item.msg ?? item.message;
        if (typeof text === "string" && text.trim()) parts.push(text.trim());
      }
    }
    if (parts.length) return parts.join("; ");
  }
  return null;
}

interface RequestOutcome {
  result: unknown;
  raw: JsonRpcResponse;
  httpStatus: number;
  latencyMs: number;
  transport: McpTransport;
}

interface RequestController {
  signal: AbortSignal;
  wasTimedOut: () => boolean;
  cleanup: () => void;
}

interface LegacyPending {
  resolve: (response: JsonRpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface LegacyWaiter {
  resolve: (endpointUrl: string) => void;
  reject: (error: Error) => void;
}

interface LegacyRequestMessage {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: unknown;
}

export class McpClient {
  private readonly url: string;
  private readonly auth: McpAuthConfig;
  private readonly extraHeaders: Record<string, string>;
  private readonly clientInfo: { name: string; version: string };
  private readonly requestedProtocolVersion: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly onConnectionLost: ((reason: string) => void) | undefined;

  private nextId = 1;
  private transportMode: McpTransport = "streamable-http";
  private sessionId: string | undefined;
  private negotiatedVersion: string | undefined;
  private initializeResult: McpInitializeResult | undefined;
  private connected = false;

  // Legacy SSE state.
  private legacyEndpointUrl: string | undefined;
  private legacyAbort: AbortController | undefined;
  private legacyClosed = false;
  private legacyEndpointWaiter: LegacyWaiter | null = null;
  private legacyPending = new Map<number, LegacyPending>();

  // Active non-streaming request controllers so the UI can cancel them.
  private activeControllers = new Set<AbortController>();

  constructor(options: McpClientOptions) {
    this.url = normalizeMcpUrl(options.url);
    this.auth = options.auth ?? { type: "none" };
    this.extraHeaders = validateHeadersRecord(options.extraHeaders ?? {});
    this.clientInfo = options.clientInfo ?? MCP_CLIENT_INFO;
    this.requestedProtocolVersion = options.protocolVersion ?? MCP_PROTOCOL_VERSION;
    this.timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_TIMEOUT_MS;
    const fetchFn = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    this.fetchImpl = fetchFn;
    this.onConnectionLost = options.onConnectionLost;

    // Validate auth headers up front so invalid credentials fail before any request.
    buildAuthHeaders(this.auth);
  }

  get transport(): McpTransport {
    return this.transportMode;
  }

  get protocolVersion(): string | undefined {
    return this.negotiatedVersion;
  }

  get session(): string | undefined {
    return this.sessionId;
  }

  get initialization(): McpInitializeResult | undefined {
    return this.initializeResult;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Performs the initialize handshake; falls back to legacy SSE when appropriate. */
  async connect(): Promise<McpInitializeResult> {
    await this.close().catch(() => undefined);
    this.resetProtocolState();

    try {
      this.transportMode = "streamable-http";
      const result = await this.initializeOverCurrentTransport();
      this.connected = true;
      return result;
    } catch (error) {
      const primaryError = this.asError(error);
      if (
        primaryError instanceof McpError &&
        primaryError.status !== undefined &&
        LEGACY_FALLBACK_STATUSES.has(primaryError.status)
      ) {
        const staleSession = this.sessionId;
        if (staleSession) await this.deleteSession(staleSession, "streamable-http");
        this.resetProtocolState();
        this.transportMode = "sse";
        try {
          const result = await this.connectLegacyTransport();
          this.connected = true;
          return result;
        } catch (legacyError) {
          const legacyFailure = this.asError(legacyError);
          this.cleanupLegacy();
          this.resetProtocolState();
          if (legacyFailure instanceof McpError && legacyFailure.code === "ABORTED") {
            throw new McpError("Request cancelled.", { code: "ABORTED" });
          }
          if (legacyFailure instanceof McpError && legacyFailure.code === "TIMEOUT") {
            throw legacyFailure;
          }
          throw new McpError(
            `Could not connect using Streamable HTTP (${primaryError.message}) or legacy SSE (${legacyFailure.message}).`,
          );
        }
      }

      const staleSession = this.sessionId;
      if (staleSession) await this.deleteSession(staleSession, "streamable-http");
      this.resetProtocolState();
      throw primaryError;
    }
  }

  /** Lists all tools, following nextCursor pagination. */
  async listTools(): Promise<McpTool[]> {
    if (!this.connected) throw new McpError("Connect to an MCP server before listing tools.");
    const tools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const outcome = await this.request("tools/list", cursor ? { cursor } : undefined);
      const result = outcome.result;
      if (!isPlainObject(result) || !Array.isArray(result.tools)) {
        throw new McpError(
          "MCP server returned an invalid tools/list response. It may not advertise the tools capability.",
        );
      }
      for (const item of result.tools) {
        if (!isPlainObject(item) || typeof item.name !== "string" || !item.name.trim()) {
          throw new McpError("MCP server returned a tool without a valid name.");
        }
        if (item.inputSchema !== undefined && !isPlainObject(item.inputSchema)) {
          throw new McpError(`Tool "${item.name}" has an invalid inputSchema.`);
        }
        tools.push({ ...(item as McpTool), name: item.name });
      }
      const nextCursor = result.nextCursor;
      if (typeof nextCursor === "string" && nextCursor.length > 0) {
        if (seenCursors.has(nextCursor)) {
          throw new McpError("MCP server returned a repeated pagination cursor.");
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      } else {
        cursor = undefined;
        break;
      }
    }

    if (cursor) {
      throw new McpError(`MCP server returned more than ${MAX_TOOL_PAGES} pages of tools.`);
    }
    return tools;
  }

  /** Invokes a tool by name with a JSON object of arguments. */
  async callTool(name: string, args: JsonObject = {}): Promise<McpCallResponse> {
    if (!this.connected) throw new McpError("Connect to an MCP server before calling a tool.");
    const toolName = typeof name === "string" ? name.trim() : "";
    if (!toolName) throw new McpError("Select a tool to call.");
    if (!isPlainObject(args)) throw new McpError("Tool arguments must be a JSON object.");

    const outcome = await this.request("tools/call", { name: toolName, arguments: args });
    if (!isPlainObject(outcome.result)) {
      throw new McpError("MCP server returned an invalid tools/call result.");
    }
    return {
      result: outcome.result as McpCallResult,
      raw: outcome.raw,
      httpStatus: outcome.httpStatus,
      latencyMs: outcome.latencyMs,
      transport: outcome.transport,
    };
  }

  /** Cancels in-flight requests without tearing down a healthy legacy SSE stream. */
  abortActive(): void {
    const waiter = this.legacyEndpointWaiter;
    if (waiter) {
      this.legacyEndpointWaiter = null;
      this.legacyClosed = true;
      this.legacyAbort?.abort();
      waiter.reject(new McpError("Request cancelled.", { code: "ABORTED" }));
    }
    for (const controller of Array.from(this.activeControllers)) controller.abort();
    const pendingEntries = Array.from(this.legacyPending.entries());
    this.legacyPending.clear();
    for (const [, entry] of pendingEntries) {
      clearTimeout(entry.timer);
      entry.reject(new McpError("Request cancelled.", { code: "ABORTED" }));
    }
  }

  /** Closes the session (best-effort DELETE) and releases any open SSE stream. */
  async close(): Promise<void> {
    const transport = this.transportMode;
    const sessionId = this.sessionId;
    this.cleanupLegacy();

    for (const controller of Array.from(this.activeControllers)) controller.abort();
    this.activeControllers.clear();

    if (transport === "streamable-http" && sessionId) {
      await this.deleteSession(sessionId, transport);
    }

    this.connected = false;
    this.sessionId = undefined;
    this.legacyEndpointUrl = undefined;
    this.negotiatedVersion = undefined;
    this.initializeResult = undefined;
    this.transportMode = "streamable-http";
  }

  // -------------------------------------------------------------------------
  // Protocol handshake
  // -------------------------------------------------------------------------

  private resetProtocolState(): void {
    this.nextId = 1;
    this.sessionId = undefined;
    this.negotiatedVersion = undefined;
    this.initializeResult = undefined;
    this.connected = false;
    this.legacyEndpointUrl = undefined;
  }

  private cleanupLegacy(): void {
    this.legacyClosed = true;
    this.legacyAbort?.abort();
    this.legacyAbort = undefined;
    const waiter = this.legacyEndpointWaiter;
    this.legacyEndpointWaiter = null;
    if (waiter) waiter.reject(new McpError("Connection closed.", { code: "CLOSED" }));
    const pendingEntries = Array.from(this.legacyPending.values());
    this.legacyPending.clear();
    for (const entry of pendingEntries) {
      clearTimeout(entry.timer);
      entry.reject(new McpError("Connection closed.", { code: "CLOSED" }));
    }
  }

  private async initializeOverCurrentTransport(): Promise<McpInitializeResult> {
    const params = {
      protocolVersion: this.requestedProtocolVersion,
      capabilities: {},
      clientInfo: this.clientInfo,
    };
    const outcome = await this.request("initialize", params);
    const result = outcome.result;
    if (!isPlainObject(result)) {
      throw new McpError("MCP server returned an invalid initialize result.");
    }
    const initResult = result as McpInitializeResult;
    this.initializeResult = initResult;
    const version =
      typeof initResult.protocolVersion === "string" && initResult.protocolVersion.trim()
        ? initResult.protocolVersion.trim()
        : this.requestedProtocolVersion;
    this.negotiatedVersion = version;
    await this.notify("notifications/initialized");
    return initResult;
  }

  private async connectLegacyTransport(): Promise<McpInitializeResult> {
    await this.openLegacySse();
    return this.initializeOverCurrentTransport();
  }

  // -------------------------------------------------------------------------
  // JSON-RPC request / notification dispatch
  // -------------------------------------------------------------------------

  private buildMessage(method: string, params: unknown, withId: boolean): LegacyRequestMessage {
    const message: LegacyRequestMessage = { jsonrpc: "2.0", method };
    if (withId) message.id = this.nextId++;
    if (params !== undefined) message.params = params;
    return message;
  }

  private async request(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number },
  ): Promise<RequestOutcome> {
    if (!this.connected && method !== "initialize") {
      throw new McpError("Not connected to an MCP server.");
    }
    const message = this.buildMessage(method, params, true);
    const timeoutMs = options?.timeoutMs ?? this.timeoutMs;
    if (this.transportMode === "sse") {
      return this.requestOverLegacySse(message, timeoutMs);
    }
    return this.requestOverStreamable(message, method, timeoutMs);
  }

  private async notify(method: string, params?: unknown, timeoutMs?: number): Promise<void> {
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;
    const message = this.buildMessage(method, params, false);
    if (this.transportMode === "sse") {
      await this.notifyOverLegacySse(message, effectiveTimeout);
    } else {
      await this.notifyOverStreamable(message, effectiveTimeout);
    }
  }

  private buildHeaders(options: { post: boolean }): Headers {
    const headers = new Headers();
    const authHeaders = buildAuthHeaders(this.auth);
    for (const [name, value] of Object.entries(authHeaders)) headers.set(name, value);
    for (const [name, value] of Object.entries(this.extraHeaders)) headers.set(name, value);
    if (options.post) headers.set("Content-Type", "application/json");
    headers.set("Accept", options.post ? "application/json, text/event-stream" : "text/event-stream");
    if (this.transportMode === "streamable-http") {
      if (this.sessionId) headers.set("Mcp-Session-Id", this.sessionId);
      if (this.negotiatedVersion) headers.set("MCP-Protocol-Version", this.negotiatedVersion);
    }
    return headers;
  }

  private createRequestController(timeoutMs: number): RequestController {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, timeoutMs));
    this.activeControllers.add(controller);
    return {
      signal: controller.signal,
      wasTimedOut: () => timedOut,
      cleanup: () => {
        clearTimeout(timer);
        this.activeControllers.delete(controller);
      },
    };
  }

  private asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
  }

  private wrapTransportError(error: unknown, wasTimedOut: boolean, timeoutMs: number): Error {
    if (error instanceof McpError) return error;
    if (isAbortError(error)) {
      if (wasTimedOut) {
        return new McpError(`Request timed out after ${formatSeconds(timeoutMs)}s.`, {
          code: "TIMEOUT",
        });
      }
      return new McpError("Request cancelled.", { code: "ABORTED" });
    }
    const message = errorMessage(error);
    return new McpError(
      `Network request failed: ${message}. Check that the MCP server is reachable and allows CORS requests from this browser.`,
      { code: "NETWORK" },
    );
  }

  private async httpError(
    response: Response,
    options: { sessionId?: string; isInitialize?: boolean },
  ): Promise<McpError> {
    let text = "";
    try {
      text = await response.text();
    } catch {
      /* ignore */
    }
    let parsed: unknown = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    const detail = extractErrorMessage(parsed) || text.trim().slice(0, 300);
    const status = response.status;
    const suffix = detail ? ` ${detail}` : "";

    if (status === 401 || status === 403) {
      return new McpError(
        `Authentication failed (HTTP ${status}). Check your credentials and headers.${suffix}`,
        { status },
      );
    }
    if (status === 404 && options.sessionId && !options.isInitialize) {
      return new McpSessionExpiredError(
        `MCP session expired or was not found (HTTP 404).${suffix}`,
        { status },
      );
    }
    if (status === 429) {
      return new McpError(`MCP server rate limited the request (HTTP 429).${suffix}`, { status });
    }
    const statusText = response.statusText ? ` ${response.statusText}` : "";
    return new McpError(`MCP server returned HTTP ${status}${statusText}.${suffix}`, { status });
  }

  // -------------------------------------------------------------------------
  // Streamable HTTP transport
  // -------------------------------------------------------------------------

  private async requestOverStreamable(
    message: LegacyRequestMessage,
    method: string,
    timeoutMs: number,
  ): Promise<RequestOutcome> {
    const startedAt = nowMs();
    const requestId = message.id as number;
    const requestController = this.createRequestController(timeoutMs);
    const startedSignal = requestController;

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url, {
          method: "POST",
          headers: this.buildHeaders({ post: true }),
          body: JSON.stringify(message),
          signal: requestController.signal,
        });
      } catch (error) {
        throw this.wrapTransportError(error, startedSignal.wasTimedOut(), timeoutMs);
      }

      const isInitialize = method === "initialize";
      if (isInitialize && response.ok) {
        const sessionHeader = response.headers.get("mcp-session-id");
        if (sessionHeader && sessionHeader.trim()) this.sessionId = sessionHeader.trim();
      }
      if (!response.ok) {
        throw await this.httpError(response, {
          sessionId: isInitialize ? undefined : this.sessionId,
          isInitialize,
        });
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      let rawResponse: JsonRpcResponse;

      if (contentType.includes("text/event-stream")) {
        rawResponse = await this.readStreamableSseResponse(response, requestId);
      } else {
        const text = await response.text();
        if (!text.trim()) {
          throw new McpError(
            response.status === 202
              ? "MCP server accepted the request but returned no response body."
              : `MCP server returned an empty response (HTTP ${response.status}).`,
            { status: response.status },
          );
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          if (/^\s*(event:|data:|:)/.test(text)) {
            const sseResponse = this.findResponseInSseText(text, requestId);
            if (!sseResponse) {
              throw new McpError("MCP server closed the SSE response without returning a result.");
            }
            parsed = sseResponse;
          } else {
            throw new McpError(
              `MCP server returned a non-JSON response (HTTP ${response.status}): ${text.slice(0, 200)}`,
              { status: response.status },
            );
          }
        }
        rawResponse = pickJsonRpcResponse(parsed, requestId);
      }

      const { result, raw } = handleJsonRpcResponse(rawResponse, requestId);
      return {
        result,
        raw,
        httpStatus: response.status,
        latencyMs: Math.max(0, nowMs() - startedAt),
        transport: "streamable-http",
      };
    } catch (error) {
      throw this.wrapTransportError(error, startedSignal.wasTimedOut(), timeoutMs);
    } finally {
      requestController.cleanup();
    }
  }

  private async notifyOverStreamable(message: LegacyRequestMessage, timeoutMs: number): Promise<void> {
    const requestController = this.createRequestController(timeoutMs);
    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.url, {
          method: "POST",
          headers: this.buildHeaders({ post: true }),
          body: JSON.stringify(message),
          signal: requestController.signal,
        });
      } catch (error) {
        throw this.wrapTransportError(error, requestController.wasTimedOut(), timeoutMs);
      }
      if (!response.ok) throw await this.httpError(response, {});
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
    } catch (error) {
      throw this.wrapTransportError(error, requestController.wasTimedOut(), timeoutMs);
    } finally {
      requestController.cleanup();
    }
  }

  private async readStreamableSseResponse(
    response: Response,
    expectedId: number,
  ): Promise<JsonRpcResponse> {
    if (!response.body) throw new McpError("MCP server returned an empty SSE response.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();

    const consume = (events: SseEvent[]): JsonRpcResponse | null => {
      for (const event of events) {
        const data = event.data.trim();
        if (!data) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        for (const message of asMessageArray(parsed)) {
          if (isJsonRpcResponseFor(message, expectedId)) return message as JsonRpcResponse;
        }
      }
      return null;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const found = consume(parser.feed(decoder.decode(value, { stream: true })));
        if (found) return found;
      }
      const tail = consume(parser.feed(decoder.decode()));
      if (tail) return tail;
      const endEvents = consume(parser.end());
      if (endEvents) return endEvents;
    } finally {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
    }
    throw new McpError("MCP server closed the SSE stream without returning a response.");
  }

  private findResponseInSseText(text: string, expectedId: number): JsonRpcResponse | null {
    for (const event of parseSseText(text)) {
      const data = event.data.trim();
      if (!data) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      for (const message of asMessageArray(parsed)) {
        if (isJsonRpcResponseFor(message, expectedId)) return message as JsonRpcResponse;
      }
    }
    return null;
  }

  private async deleteSession(sessionId: string, transport: McpTransport): Promise<void> {
    if (transport !== "streamable-http" || !sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const headers = this.buildHeaders({ post: false });
      headers.set("Mcp-Session-Id", sessionId);
      await this.fetchImpl(this.url, { method: "DELETE", headers, signal: controller.signal });
    } catch {
      /* best-effort cleanup */
    } finally {
      clearTimeout(timer);
    }
  }

  // -------------------------------------------------------------------------
  // Legacy HTTP+SSE transport (2024-11-05)
  // -------------------------------------------------------------------------

  private async openLegacySse(): Promise<void> {
    this.transportMode = "sse";
    const controller = new AbortController();
    this.legacyAbort = controller;
    this.legacyClosed = false;
    this.legacyEndpointUrl = undefined;
    // Make the handshake GET abortable while waiting for response headers.
    this.activeControllers.add(controller);

    const headers = this.buildHeaders({ post: false });
    headers.set("Accept", "text/event-stream");
    let headerTimedOut = false;
    const headerTimer = setTimeout(() => {
      headerTimedOut = true;
      controller.abort();
    }, this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(headerTimer);
      this.activeControllers.delete(controller);
      this.legacyClosed = true;
      if (headerTimedOut) {
        throw new McpError(`Request timed out after ${formatSeconds(this.timeoutMs)}s.`, {
          code: "TIMEOUT",
        });
      }
      throw this.wrapTransportError(error, false, this.timeoutMs);
    } finally {
      clearTimeout(headerTimer);
    }

    if (!response.ok) {
      this.activeControllers.delete(controller);
      this.legacyClosed = true;
      throw await this.httpError(response, {});
    }
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("text/event-stream")) {
      this.activeControllers.delete(controller);
      this.legacyClosed = true;
      try {
        await response.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new McpError(
        `Legacy SSE endpoint did not return an event stream (content-type: ${contentType || "unknown"}).`,
      );
    }
    if (!response.body) {
      this.activeControllers.delete(controller);
      this.legacyClosed = true;
      throw new McpError("Legacy SSE response has no body.");
    }

    const endpointPromise = new Promise<string>((resolve, reject) => {
      this.legacyEndpointWaiter = { resolve, reject };
    });
    // The waiter path now owns cancellation of the open SSE stream.
    this.activeControllers.delete(controller);

    void this.pumpLegacyStream(response, controller.signal)
      .then(() => {
        this.onLegacyStreamClosed(new McpError("Legacy SSE connection closed by the server."));
      })
      .catch((error: unknown) => {
        this.onLegacyStreamClosed(this.wrapTransportError(error, false, this.timeoutMs));
      });

    let handshakeTimedOut = false;
    const endpointUrl = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        handshakeTimedOut = true;
        reject(
          new McpError(
            `Timed out waiting for the legacy SSE endpoint event after ${formatSeconds(this.timeoutMs)}s.`,
            { code: "TIMEOUT" },
          ),
        );
      }, this.timeoutMs);
      endpointPromise.then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    }).catch((error: unknown) => {
      this.legacyClosed = true;
      controller.abort();
      if (handshakeTimedOut) {
        const aborted = new McpError(
          `Timed out waiting for the legacy SSE endpoint event after ${formatSeconds(this.timeoutMs)}s.`,
          { code: "TIMEOUT" },
        );
        throw aborted;
      }
      throw error instanceof Error ? error : new Error(String(error));
    });

    this.legacyEndpointUrl = endpointUrl;
    this.transportMode = "sse";
  }

  private async pumpLegacyStream(response: Response, signal: AbortSignal): Promise<void> {
    if (!response.body) throw new McpError("Legacy SSE response has no body.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();

    const handleEvent = (event: SseEvent): void => {
      if (event.event === "endpoint") {
        const data = event.data.trim();
        if (!data) return;
        let resolved: URL;
        try {
          resolved = new URL(data, this.url);
        } catch {
          const waiter = this.legacyEndpointWaiter;
          this.legacyEndpointWaiter = null;
          waiter?.reject(new McpError("Legacy SSE server sent an invalid endpoint URL."));
          return;
        }
        if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
          const waiter = this.legacyEndpointWaiter;
          this.legacyEndpointWaiter = null;
          waiter?.reject(new McpError("Legacy SSE server sent a non-HTTP endpoint URL."));
          return;
        }
        const origin = new URL(this.url).origin;
        if (resolved.origin !== origin) {
          const waiter = this.legacyEndpointWaiter;
          this.legacyEndpointWaiter = null;
          waiter?.reject(
            new McpError("Legacy SSE server sent a cross-origin endpoint URL, which is not allowed."),
          );
          return;
        }
        const endpointUrl = resolved.toString();
        this.legacyEndpointUrl = endpointUrl;
        const waiter = this.legacyEndpointWaiter;
        this.legacyEndpointWaiter = null;
        waiter?.resolve(endpointUrl);
        return;
      }
      if (event.event !== "message") return;
      const data = event.data.trim();
      if (!data) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        return;
      }
      for (const message of asMessageArray(parsed)) {
        if (message.error !== undefined && message.error !== null) {
          // Error responses are correlated by id below; tolerate missing ids.
          const idValue = message.id;
          if (typeof idValue === "number" && this.legacyPending.has(idValue)) {
            const pending = this.legacyPending.get(idValue);
            if (!pending) continue;
            clearTimeout(pending.timer);
            this.legacyPending.delete(idValue);
            pending.resolve(message as JsonRpcResponse);
          }
          continue;
        }
        if (!("result" in message)) continue;
        const idValue = message.id;
        if (typeof idValue === "number" && this.legacyPending.has(idValue)) {
          const pending = this.legacyPending.get(idValue);
          if (!pending) continue;
          clearTimeout(pending.timer);
          this.legacyPending.delete(idValue);
          pending.resolve(message as JsonRpcResponse);
        }
      }
    };

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try {
        void reader.cancel().catch(() => undefined);
      } catch {
        /* ignore */
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      for (;;) {
        if (aborted || signal.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        for (const event of parser.feed(decoder.decode(value, { stream: true }))) handleEvent(event);
      }
      if (!aborted && !signal.aborted) {
        for (const event of parser.feed(decoder.decode())) handleEvent(event);
        for (const event of parser.end()) handleEvent(event);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        reader.releaseLock();
      } catch {
        /* ignore */
      }
    }
  }

  private onLegacyStreamClosed(error: Error): void {
    if (this.legacyClosed) return;
    this.legacyClosed = true;
    const waiter = this.legacyEndpointWaiter;
    this.legacyEndpointWaiter = null;
    if (waiter) waiter.reject(error);
    const pendingEntries = Array.from(this.legacyPending.values());
    this.legacyPending.clear();
    for (const entry of pendingEntries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    if (this.transportMode === "sse") {
      const wasConnected = this.connected;
      this.connected = false;
      if (wasConnected) {
        try {
          this.onConnectionLost?.(error.message);
        } catch {
          /* a broken listener must not prevent cleanup */
        }
      }
    }
  }

  private async requestOverLegacySse(
    message: LegacyRequestMessage,
    timeoutMs: number,
  ): Promise<RequestOutcome> {
    const { response, httpStatus, latencyMs } = await this.postLegacyMessage(
      message,
      timeoutMs,
      true,
    );
    const { result, raw } = handleJsonRpcResponse(response, message.id as number);
    return { result, raw, httpStatus, latencyMs, transport: "sse" };
  }

  private async notifyOverLegacySse(
    message: LegacyRequestMessage,
    timeoutMs: number,
  ): Promise<void> {
    await this.postLegacyMessage(message, timeoutMs, false);
  }

  private async postLegacyMessage(
    message: LegacyRequestMessage,
    timeoutMs: number,
    expectResponse: boolean,
  ): Promise<{ response: JsonRpcResponse; httpStatus: number; latencyMs: number }> {
    if (!this.legacyEndpointUrl) {
      throw new McpError("Legacy SSE session is not ready to accept messages.");
    }
    const startedAt = nowMs();
    const requestController = this.createRequestController(timeoutMs);
    const id = typeof message.id === "number" ? message.id : null;

    let pendingEntry: LegacyPending | undefined;
    let responsePromise: Promise<JsonRpcResponse> | undefined;
    if (expectResponse && id !== null) {
      responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          const current = this.legacyPending.get(id);
          if (current) {
            this.legacyPending.delete(id);
            reject(
              new McpError(`Request timed out after ${formatSeconds(timeoutMs)}s.`, {
                code: "TIMEOUT",
              }),
            );
          }
        }, timeoutMs);
        const entry: LegacyPending = { resolve, reject, timer };
        pendingEntry = entry;
        this.legacyPending.set(id, entry);
      });
      // Avoid unhandled rejection if the POST fails before we await the promise.
      responsePromise.catch(() => undefined);
    }

    try {
      let response: Response;
      try {
        response = await this.fetchImpl(this.legacyEndpointUrl, {
          method: "POST",
          headers: this.buildHeaders({ post: true }),
          body: JSON.stringify(message),
          signal: requestController.signal,
        });
      } catch (error) {
        throw this.wrapTransportError(error, requestController.wasTimedOut(), timeoutMs);
      }

      if (!response.ok) {
        throw await this.httpError(response, {
          sessionId: message.method === "initialize" ? undefined : "legacy-session",
          isInitialize: message.method === "initialize",
        });
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (expectResponse && contentType.includes("application/json") && response.status === 200) {
        const text = await response.text();
        if (text.trim()) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            throw new McpError("MCP server returned an invalid JSON response.");
          }
          const picked = pickJsonRpcResponse(parsed, id as number);
          if (pendingEntry && id !== null) {
            clearTimeout(pendingEntry.timer);
            this.legacyPending.delete(id);
          }
          return {
            response: picked,
            httpStatus: response.status,
            latencyMs: Math.max(0, nowMs() - startedAt),
          };
        }
      } else {
        try {
          await response.body?.cancel();
        } catch {
          /* ignore */
        }
      }

      if (!expectResponse || id === null || !responsePromise) {
        return {
          response: { jsonrpc: "2.0", id: null, result: null },
          httpStatus: response.status,
          latencyMs: Math.max(0, nowMs() - startedAt),
        };
      }

      const raw = await responsePromise;
      return {
        response: raw,
        httpStatus: response.status,
        latencyMs: Math.max(0, nowMs() - startedAt),
      };
    } catch (error) {
      if (pendingEntry && id !== null) {
        const current = this.legacyPending.get(id);
        if (current === pendingEntry) {
          clearTimeout(pendingEntry.timer);
          this.legacyPending.delete(id);
        }
      }
      if (isAbortError(error)) {
        throw this.wrapTransportError(error, requestController.wasTimedOut(), timeoutMs);
      }
      throw error;
    } finally {
      requestController.cleanup();
    }
  }
}

function formatSeconds(timeoutMs: number): string {
  const seconds = timeoutMs / 1000;
  return Number.isInteger(seconds) ? String(seconds) : seconds.toFixed(1);
}
