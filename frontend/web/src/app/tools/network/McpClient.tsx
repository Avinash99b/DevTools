import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { Link } from "react-router";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Server,
  Shield,
  Wrench,
  X,
} from "lucide-react";
import { registerDevTool } from "../../core/DevToolManager";
import { ToolCategories } from "../../core/CategoryManager";
import {
  McpClient,
  McpError,
  McpSessionExpiredError,
  normalizeMcpUrl,
  parseHeadersJson,
  redactMcpUrl,
  type JsonObject,
  type McpAuthConfig,
  type McpCallResponse,
  type McpTool,
  type McpTransport,
} from "../../core/mcpClient";
import {
  buildArgumentsFromForm,
  enumToken,
  formatEnumLabel,
  formValuesFromArguments,
  getSchemaFields,
  initialFormValues,
  parseArgumentsJson,
  type SchemaField,
} from "../../core/mcpSchema";
import { useIsMobile } from "../../components/ui/use-mobile";

type AuthType = "none" | "bearer" | "apiKey" | "basic";
type ConnectionStatus = "disconnected" | "connecting" | "connected";
type ArgMode = "form" | "json";
type ActivityLevel = "info" | "success" | "warn" | "error";

interface ActivityEntry {
  id: string;
  time: string;
  level: ActivityLevel;
  message: string;
}

const makeId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

const isRecord = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return "Something went wrong.";
  }
}

function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function transportLabel(transport: McpTransport): string {
  return transport === "sse" ? "Legacy SSE" : "Streamable HTTP";
}

function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function makeDataUrl(mimeType: unknown, data: unknown): string | null {
  if (typeof mimeType !== "string" || typeof data !== "string") return null;
  if (!/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(mimeType)) return null;
  const compact = data.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  return `data:${mimeType};base64,${compact}`;
}

const cardStyle: CSSProperties = {
  padding: "var(--dt-space-3)",
  backgroundColor: "var(--dt-bg-tertiary)",
  border: "1px solid var(--dt-border-primary)",
  borderRadius: "var(--dt-radius-md)",
  minWidth: 0,
};

const contentHeaderStyle: CSSProperties = {
  fontSize: "11px",
  fontFamily: "var(--dt-font-mono)",
  color: "var(--dt-text-tertiary)",
  marginBottom: "var(--dt-space-2)",
  display: "flex",
  alignItems: "center",
  gap: "var(--dt-space-2)",
  flexWrap: "wrap",
};

const preStyle: CSSProperties = {
  margin: 0,
  padding: "var(--dt-space-3)",
  backgroundColor: "var(--dt-bg-primary)",
  border: "1px solid var(--dt-border-primary)",
  borderRadius: "var(--dt-radius-sm)",
  color: "var(--dt-text-secondary)",
  fontFamily: "var(--dt-font-mono)",
  fontSize: "var(--dt-text-xs)",
  lineHeight: "var(--dt-leading-normal)",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  overflowX: "auto",
  maxHeight: "420px",
};

function ContentItemView({ item, index }: { item: unknown; index: number }) {
  if (!isRecord(item)) {
    return (
      <div style={cardStyle}>
        <div style={contentHeaderStyle}>item {index + 1}</div>
        <pre style={preStyle}>{prettyJson(item)}</pre>
      </div>
    );
  }
  const type = typeof item.type === "string" ? item.type : "unknown";

  if (type === "text" && typeof item.text === "string") {
    return (
      <div style={cardStyle}>
        <div style={contentHeaderStyle}>text</div>
        <pre style={{ ...preStyle, maxHeight: "460px" }}>{item.text}</pre>
      </div>
    );
  }

  if (type === "image" && typeof item.mimeType === "string" && item.mimeType.startsWith("image/")) {
    const src = makeDataUrl(item.mimeType, item.data);
    if (src) {
      return (
        <div style={cardStyle}>
          <div style={contentHeaderStyle}>
            image <span>{item.mimeType}</span>
          </div>
          <img
            src={src}
            alt={typeof item.alt === "string" && item.alt ? item.alt : `Tool image result ${index + 1}`}
            style={{
              display: "block",
              maxWidth: "100%",
              maxHeight: "420px",
              borderRadius: "var(--dt-radius-sm)",
              objectFit: "contain",
            }}
          />
        </div>
      );
    }
  }

  if (type === "audio" && typeof item.mimeType === "string" && item.mimeType.startsWith("audio/")) {
    const src = makeDataUrl(item.mimeType, item.data);
    if (src) {
      return (
        <div style={cardStyle}>
          <div style={contentHeaderStyle}>
            audio <span>{item.mimeType}</span>
          </div>
          <audio controls src={src} style={{ width: "100%" }} />
        </div>
      );
    }
  }

  if (type === "resource" && isRecord(item.resource)) {
    const resource = item.resource;
    const uri = typeof resource.uri === "string" ? resource.uri : "";
    const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "";
    if (typeof resource.text === "string") {
      return (
        <div style={cardStyle}>
          <div style={contentHeaderStyle}>
            resource <span>{mimeType || "text"}</span>
            {uri && <span style={{ wordBreak: "break-all" }}>{uri}</span>}
          </div>
          <pre style={preStyle}>{resource.text}</pre>
        </div>
      );
    }
    if (mimeType.startsWith("image/")) {
      const src = makeDataUrl(mimeType, resource.blob);
      if (src) {
        return (
          <div style={cardStyle}>
            <div style={contentHeaderStyle}>
              resource image <span>{mimeType}</span>
            </div>
            <img
              src={src}
              alt={uri ? `Resource ${uri}` : `Resource image ${index + 1}`}
              style={{
                display: "block",
                maxWidth: "100%",
                maxHeight: "420px",
                borderRadius: "var(--dt-radius-sm)",
                objectFit: "contain",
              }}
            />
          </div>
        );
      }
    }
    if (mimeType.startsWith("audio/")) {
      const src = makeDataUrl(mimeType, resource.blob);
      if (src) {
        return (
          <div style={cardStyle}>
            <div style={contentHeaderStyle}>
              resource audio <span>{mimeType}</span>
            </div>
            <audio controls src={src} style={{ width: "100%" }} />
          </div>
        );
      }
    }
    return (
      <div style={cardStyle}>
        <div style={contentHeaderStyle}>resource</div>
        <pre style={preStyle}>{prettyJson(resource)}</pre>
      </div>
    );
  }

  if (type === "resource_link" || type === "resourceLink") {
    const uri = typeof item.uri === "string" ? item.uri : "";
    const href = safeHttpUrl(uri);
    const title =
      typeof item.title === "string" && item.title
        ? item.title
        : typeof item.name === "string" && item.name
          ? item.name
          : uri || "Resource link";
    return (
      <div style={cardStyle}>
        <div style={contentHeaderStyle}>resource link</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: "var(--dt-accent-primary)", wordBreak: "break-all", fontSize: "var(--dt-text-sm)" }}
            >
              {title}
            </a>
          ) : (
            <span style={{ color: "var(--dt-text-primary)", wordBreak: "break-all", fontSize: "var(--dt-text-sm)" }}>
              {title}
            </span>
          )}
          {typeof item.description === "string" && item.description && (
            <span style={{ fontSize: "var(--dt-text-xs)", color: "var(--dt-text-secondary)" }}>
              {item.description}
            </span>
          )}
          {uri && (
            <span
              style={{
                fontFamily: "var(--dt-font-mono)",
                fontSize: "11px",
                color: "var(--dt-text-tertiary)",
                wordBreak: "break-all",
              }}
            >
              {uri}
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div style={cardStyle}>
      <div style={contentHeaderStyle}>{type}</div>
      <pre style={preStyle}>{prettyJson(item)}</pre>
    </div>
  );
}

function ToolResultView({ response, isMobile }: { response: McpCallResponse; isMobile: boolean }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const result = response.result;
  const isError = result.isError === true;
  const contentItems = Array.isArray(result.content) ? result.content : [];
  const hasStructured = result.structuredContent !== undefined;
  const rawText = prettyJson(response.raw);

  async function copyRaw() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(rawText);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    window.setTimeout(() => setCopyState("idle"), 1800);
  }

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "var(--dt-space-3)",
        padding: isMobile ? "var(--dt-space-3)" : "var(--dt-space-4)",
        backgroundColor: "var(--dt-bg-secondary)",
        border: "1px solid " + (isError ? "var(--dt-accent-error)" : "var(--dt-border-primary)"),
        borderRadius: "var(--dt-radius-lg)",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
        {isError ? (
          <AlertTriangle size={16} color="var(--dt-accent-error)" />
        ) : (
          <CheckCircle2 size={16} color="var(--dt-accent-success)" />
        )}
        <span
          style={{
            fontSize: "var(--dt-text-sm)",
            fontWeight: "var(--dt-font-semibold)",
            color: isError ? "var(--dt-accent-error)" : "var(--dt-text-primary)",
          }}
        >
          {isError ? "Tool reported an error" : "Tool result"}
        </span>
        <span
          style={{
            fontSize: "11px",
            padding: "1px 7px",
            borderRadius: "var(--dt-radius-full)",
            backgroundColor: isError ? "rgba(239, 68, 68, 0.12)" : "rgba(16, 185, 129, 0.12)",
            color: isError ? "var(--dt-accent-error)" : "var(--dt-accent-success)",
            fontFamily: "var(--dt-font-mono)",
          }}
        >
          {isError ? "isError: true" : "success"}
        </span>
        <span style={{ fontSize: "var(--dt-text-xs)", color: "var(--dt-text-tertiary)", fontFamily: "var(--dt-font-mono)" }}>
          {formatDuration(response.latencyMs)} · HTTP {response.httpStatus} · {transportLabel(response.transport)}
        </span>
        <button
          type="button"
          onClick={() => void copyRaw()}
          title="Copy raw JSON-RPC response"
          aria-label="Copy raw JSON-RPC response"
          style={{
            marginLeft: "auto",
            minHeight: isMobile ? "44px" : "32px",
            padding: "0 var(--dt-space-3)",
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--dt-space-1)",
            backgroundColor: "var(--dt-bg-tertiary)",
            border: "1px solid var(--dt-border-primary)",
            borderRadius: "var(--dt-radius-md)",
            color: copyState === "copied" ? "var(--dt-accent-success)" : "var(--dt-text-secondary)",
            fontSize: "var(--dt-text-xs)",
            cursor: "pointer",
          }}
        >
          {copyState === "copied" ? <Check size={13} /> : <Copy size={13} />}
          {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy JSON"}
        </button>
      </div>

      {contentItems.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-2)" }}>
          {contentItems.map((item, index) => (
            <ContentItemView key={index} item={item} index={index} />
          ))}
        </div>
      )}

      {contentItems.length === 0 && !hasStructured && (
        <div style={{ fontSize: "var(--dt-text-sm)", color: "var(--dt-text-tertiary)" }}>
          The tool returned no content.
        </div>
      )}

      {hasStructured && (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-1)" }}>
          <span style={{ fontSize: "11px", color: "var(--dt-text-tertiary)", textTransform: "uppercase", letterSpacing: "0.04em" }}>
            Structured content
          </span>
          <pre style={{ ...preStyle, maxHeight: "320px" }}>{prettyJson(result.structuredContent)}</pre>
        </div>
      )}

      <details style={{ fontSize: "var(--dt-text-xs)" }}>
        <summary style={{ cursor: "pointer", color: "var(--dt-text-tertiary)" }}>Raw JSON-RPC response</summary>
        <pre style={{ ...preStyle, marginTop: "var(--dt-space-2)", maxHeight: "340px" }}>{rawText}</pre>
      </details>
    </div>
  );
}

function AnnotationBadges({ tool }: { tool: McpTool }) {
  const annotations = isRecord(tool.annotations) ? tool.annotations : {};
  const badges: { label: string; color: string; background: string }[] = [];
  if (annotations.readOnlyHint === true) {
    badges.push({
      label: "Read-only",
      color: "var(--dt-accent-success)",
      background: "rgba(16, 185, 129, 0.12)",
    });
  }
  if (annotations.destructiveHint === true) {
    badges.push({
      label: "Destructive",
      color: "var(--dt-accent-error)",
      background: "rgba(239, 68, 68, 0.12)",
    });
  }
  if (annotations.idempotentHint === true) {
    badges.push({
      label: "Idempotent",
      color: "var(--dt-accent-primary)",
      background: "rgba(99, 102, 241, 0.12)",
    });
  }
  if (annotations.openWorldHint === true) {
    badges.push({
      label: "Open-world",
      color: "var(--dt-text-secondary)",
      background: "var(--dt-bg-elevated)",
    });
  }
  if (badges.length === 0) return null;
  return (
    <div style={{ display: "flex", gap: "var(--dt-space-1)", flexWrap: "wrap" }}>
      {badges.map((badge) => (
        <span
          key={badge.label}
          style={{
            fontSize: "11px",
            padding: "2px 7px",
            borderRadius: "var(--dt-radius-full)",
            backgroundColor: badge.background,
            color: badge.color,
            fontFamily: "var(--dt-font-mono)",
            whiteSpace: "nowrap",
          }}
        >
          {badge.label}
        </span>
      ))}
    </div>
  );
}

function McpClientTool() {
  const isMobile = useIsMobile();

  const [serverUrl, setServerUrl] = useState("");
  const [authType, setAuthType] = useState<AuthType>("none");
  const [bearerToken, setBearerToken] = useState("");
  const [apiKeyHeader, setApiKeyHeader] = useState("X-API-Key");
  const [apiKeyValue, setApiKeyValue] = useState("");
  const [basicUsername, setBasicUsername] = useState("");
  const [basicPassword, setBasicPassword] = useState("");
  const [extraHeadersText, setExtraHeadersText] = useState("");
  const [showExtraHeaders, setShowExtraHeaders] = useState(false);
  const [showSecrets, setShowSecrets] = useState(false);
  const [connectionExpanded, setConnectionExpanded] = useState(true);

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("disconnected");
  const [connectedUrl, setConnectedUrl] = useState("");
  const [transport, setTransport] = useState<McpTransport | null>(null);
  const [protocolVersion, setProtocolVersion] = useState("");
  const [serverInfo, setServerInfo] = useState<JsonObject | undefined>();
  const [serverInstructions, setServerInstructions] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [notice, setNotice] = useState("");

  const [tools, setTools] = useState<McpTool[]>([]);
  const [toolsLoading, setToolsLoading] = useState(false);
  const [toolsError, setToolsError] = useState("");
  const [toolFilter, setToolFilter] = useState("");

  const [selectedToolName, setSelectedToolName] = useState("");
  const [argMode, setArgMode] = useState<ArgMode>("form");
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [extraArgs, setExtraArgs] = useState<JsonObject>({});
  const [argsJson, setArgsJson] = useState("{}");
  const [argsError, setArgsError] = useState("");

  const [isCalling, setIsCalling] = useState(false);
  const [callError, setCallError] = useState("");
  const [callResult, setCallResult] = useState<McpCallResponse | null>(null);
  const [resultToolName, setResultToolName] = useState("");
  const [resultKey, setResultKey] = useState(0);

  const [activity, setActivity] = useState<ActivityEntry[]>([]);

  const clientRef = useRef<McpClient | null>(null);
  const epochRef = useRef(0);
  const callSeqRef = useRef(0);
  const detailPanelRef = useRef<HTMLElement | null>(null);
  const resultRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return () => {
      epochRef.current += 1;
      callSeqRef.current += 1;
      const client = clientRef.current;
      clientRef.current = null;
      if (client) {
        client.abortActive();
        void client.close().catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    if (!callResult) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => {
      resultRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "nearest" });
    });
  }, [callResult, resultKey]);

  function scrollToDetail() {
    if (!isMobile) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.requestAnimationFrame(() => {
      detailPanelRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    });
  }

  function log(level: ActivityLevel, message: string) {
    setActivity((previous) =>
      [
        {
          id: makeId(),
          time: new Date().toLocaleTimeString(),
          level,
          message,
        },
        ...previous,
      ].slice(0, 40),
    );
  }

  const selectedTool = useMemo(
    () => tools.find((tool) => tool.name === selectedToolName),
    [tools, selectedToolName],
  );

  const schemaFields = useMemo(
    () => getSchemaFields(selectedTool?.inputSchema),
    [selectedTool],
  );

  const formPreview = useMemo(
    () => buildArgumentsFromForm(schemaFields, formValues),
    [schemaFields, formValues],
  );

  const filteredTools = useMemo(() => {
    const query = toolFilter.trim().toLowerCase();
    if (!query) return tools;
    return tools.filter((tool) => {
      const title = typeof tool.title === "string" ? tool.title : "";
      const description = typeof tool.description === "string" ? tool.description : "";
      return `${tool.name} ${title} ${description}`.toLowerCase().includes(query);
    });
  }, [tools, toolFilter]);

  const argsPreview = useMemo((): { args: JsonObject; error: string | null } => {
    if (argMode === "json") {
      try {
        return { args: parseArgumentsJson(argsJson), error: null };
      } catch (error) {
        return { args: {}, error: describeError(error) };
      }
    }
    if (formPreview.error) return { args: {}, error: formPreview.error };
    return { args: { ...extraArgs, ...formPreview.args }, error: null };
  }, [argMode, argsJson, formPreview, extraArgs]);

  const jsonEditorError = useMemo(() => {
    if (argMode !== "json") return null;
    try {
      parseArgumentsJson(argsJson);
      return null;
    } catch (error) {
      return describeError(error);
    }
  }, [argMode, argsJson]);

  const displayedArgsError = argsError || jsonEditorError;

  const extraHeaderState = useMemo((): { count: number; invalid: boolean } => {
    if (!extraHeadersText.trim()) return { count: 0, invalid: false };
    try {
      return { count: Object.keys(parseHeadersJson(extraHeadersText)).length, invalid: false };
    } catch {
      return { count: 0, invalid: true };
    }
  }, [extraHeadersText]);

  const serverName =
    typeof serverInfo?.name === "string" && serverInfo.name.trim()
      ? serverInfo.name.trim()
      : "MCP server";
  const serverVersion = typeof serverInfo?.version === "string" ? serverInfo.version.trim() : "";

  function buildAuthConfig(): McpAuthConfig {
    if (authType === "bearer") return { type: "bearer", token: bearerToken };
    if (authType === "apiKey") {
      return { type: "apiKey", headerName: apiKeyHeader, apiKey: apiKeyValue };
    }
    if (authType === "basic") {
      return { type: "basic", username: basicUsername, password: basicPassword };
    }
    return { type: "none" };
  }

  function applyClientMeta(client: McpClient) {
    const init = client.initialization;
    const info =
      init && isRecord(init.serverInfo) ? (init.serverInfo as JsonObject) : undefined;
    setTransport(client.transport);
    setProtocolVersion(client.protocolVersion ?? "");
    setServerInfo(info);
    setServerInstructions(typeof init?.instructions === "string" ? init.instructions : "");
  }

  function clearToolSelection() {
    setSelectedToolName("");
    setArgMode("form");
    setFormValues({});
    setExtraArgs({});
    setArgsJson("{}");
    setArgsError("");
    setCallError("");
    setCallResult(null);
    setResultToolName("");
  }

  function selectTool(tool: McpTool) {
    const fields = getSchemaFields(tool.inputSchema);
    const values = initialFormValues(fields);
    const built = buildArgumentsFromForm(fields, values);
    setSelectedToolName(tool.name);
    setFormValues(values);
    setExtraArgs({});
    setArgMode(fields.length === 0 ? "json" : "form");
    setArgsJson(JSON.stringify(built.error ? {} : built.args, null, 2));
    setArgsError("");
    setCallError("");
    setCallResult(null);
    setResultToolName("");
  }

  function handleToolClick(tool: McpTool) {
    selectTool(tool);
    scrollToDetail();
  }

  async function loadToolsForClient(client: McpClient, epoch: number, autoSelect: boolean) {
    setToolsLoading(true);
    setToolsError("");
    try {
      let loaded: McpTool[];
      try {
        loaded = await client.listTools();
      } catch (error) {
        if (error instanceof McpSessionExpiredError) {
          if (epoch !== epochRef.current) return;
          log("warn", "MCP session expired; reconnecting...");
          await client.connect();
          if (epoch !== epochRef.current) return;
          applyClientMeta(client);
          loaded = await client.listTools();
        } else {
          throw error;
        }
      }
      if (epoch !== epochRef.current) return;
      setTools(loaded);
      log("success", `Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"} from the server.`);
      if (autoSelect) {
        if (loaded.length > 0) selectTool(loaded[0]);
        else clearToolSelection();
      } else {
        const existing = loaded.find((tool) => tool.name === selectedToolName);
        if (!existing) {
          if (loaded.length > 0) selectTool(loaded[0]);
          else clearToolSelection();
        }
      }
    } catch (error) {
      if (epoch !== epochRef.current) return;
      if (error instanceof McpError && error.code === "ABORTED") {
        setNotice("Tool listing cancelled.");
        log("warn", "Tool listing cancelled.");
        return;
      }
      const message = describeError(error);
      setToolsError(message);
      log("error", `Failed to list tools: ${message}`);
      if (!client.isConnected) setConnectionStatus("disconnected");
    } finally {
      if (epoch === epochRef.current) setToolsLoading(false);
    }
  }

  async function connect() {
    if (connectionStatus === "connecting") return;
    let url: string;
    let auth: McpAuthConfig;
    let extraHeaders: Record<string, string>;
    try {
      url = normalizeMcpUrl(serverUrl);
      auth = buildAuthConfig();
      extraHeaders = parseHeadersJson(extraHeadersText);
    } catch (error) {
      setConnectionError(describeError(error));
      return;
    }

    const epoch = ++epochRef.current;
    callSeqRef.current += 1;
    const previousClient = clientRef.current;
    clientRef.current = null;
    if (previousClient) {
      previousClient.abortActive();
      void previousClient.close().catch(() => undefined);
    }

    setConnectionStatus("connecting");
    setConnectionExpanded(true);
    setConnectionError("");
    setNotice("");
    setConnectedUrl("");
    setTransport(null);
    setProtocolVersion("");
    setServerInfo(undefined);
    setServerInstructions("");
    setTools([]);
    setToolsError("");
    setToolsLoading(false);
    setToolFilter("");
    setIsCalling(false);
    setCallError("");
    setActivity([]);
    clearToolSelection();

    let client: McpClient;
    const displayUrl = redactMcpUrl(url);
    try {
      client = new McpClient({
        url,
        auth,
        extraHeaders,
        timeoutMs: 60_000,
        onConnectionLost: (reason) => {
          if (epoch !== epochRef.current || !clientRef.current) return;
          epochRef.current += 1;
          callSeqRef.current += 1;
          setConnectionStatus("disconnected");
          setConnectionExpanded(true);
          setConnectedUrl("");
          setTransport(null);
          setProtocolVersion("");
          setServerInfo(undefined);
          setServerInstructions("");
          setTools([]);
          setToolsError("");
          setToolsLoading(false);
          setToolFilter("");
          clearToolSelection();
          setIsCalling(false);
          setConnectionError(`Connection lost: ${reason}`);
          setNotice("");
          log("error", `Connection lost: ${reason}`);
        },
      });
    } catch (error) {
      setConnectionStatus("disconnected");
      setConnectionError(describeError(error));
      return;
    }
    clientRef.current = client;
    log("info", `Connecting to ${displayUrl}...`);

    try {
      const init = await client.connect();
      if (epoch !== epochRef.current) {
        await client.close().catch(() => undefined);
        return;
      }
      setConnectionStatus("connected");
      setConnectionExpanded(!isMobile);
      setConnectedUrl(displayUrl);
      applyClientMeta(client);
      const infoName =
        init.serverInfo && isRecord(init.serverInfo) && typeof init.serverInfo.name === "string"
          ? init.serverInfo.name
          : "MCP server";
      log(
        "success",
        `Connected to ${infoName} via ${transportLabel(client.transport)} (protocol ${client.protocolVersion ?? "unknown"}).`,
      );
      await loadToolsForClient(client, epoch, true);
    } catch (error) {
      if (epoch !== epochRef.current) return;
      if (error instanceof McpError && error.code === "ABORTED") {
        setConnectionStatus("disconnected");
        setConnectionError("");
        setNotice("Connection cancelled.");
        log("warn", "Connection cancelled.");
      } else {
        const message = describeError(error);
        setConnectionStatus("disconnected");
        setConnectionError(message);
        log("error", `Connection failed: ${message}`);
      }
      if (clientRef.current === client) clientRef.current = null;
      void client.close().catch(() => undefined);
    }
  }

  function disconnect() {
    epochRef.current += 1;
    callSeqRef.current += 1;
    const client = clientRef.current;
    clientRef.current = null;
    if (client) {
      client.abortActive();
      void client.close().catch(() => undefined);
    }
    setConnectionStatus("disconnected");
    setConnectionExpanded(true);
    setConnectedUrl("");
    setTransport(null);
    setProtocolVersion("");
    setServerInfo(undefined);
    setServerInstructions("");
    setTools([]);
    setToolsError("");
    setToolsLoading(false);
    setToolFilter("");
    clearToolSelection();
    setIsCalling(false);
    setConnectionError("");
    setNotice("");
    setShowSecrets(false);
    log("info", "Disconnected.");
  }

  function cancelCurrent() {
    clientRef.current?.abortActive();
  }

  async function refreshTools() {
    const client = clientRef.current;
    if (!client || connectionStatus !== "connected" || toolsLoading) return;
    const epoch = epochRef.current;
    setNotice("");
    log("info", "Refreshing tools...");
    await loadToolsForClient(client, epoch, false);
  }

  function updateFormValue(name: string, value: string) {
    setFormValues((previous) => ({ ...previous, [name]: value }));
    setArgsError("");
    setCallError("");
  }

  function switchArgMode(next: ArgMode) {
    if (next === argMode) return;
    if (next === "json") {
      if (formPreview.error) {
        setArgsError(formPreview.error);
        return;
      }
      const combined = { ...extraArgs, ...formPreview.args };
      setArgsJson(JSON.stringify(combined, null, 2));
      setArgMode("json");
      setArgsError("");
      return;
    }
    try {
      const parsed = parseArgumentsJson(argsJson);
      const mapped = formValuesFromArguments(schemaFields, parsed);
      setFormValues(mapped.values);
      setExtraArgs(mapped.extraArgs);
      setArgMode("form");
      setArgsError("");
    } catch (error) {
      setArgsError(describeError(error));
    }
  }

  function resetArguments() {
    if (!selectedTool) return;
    const fields = getSchemaFields(selectedTool.inputSchema);
    const values = initialFormValues(fields);
    const built = buildArgumentsFromForm(fields, values);
    setFormValues(values);
    setExtraArgs({});
    setArgsJson(JSON.stringify(built.error ? {} : built.args, null, 2));
    setArgsError("");
    setCallError("");
  }

  function formatArgsJson() {
    try {
      const parsed = parseArgumentsJson(argsJson);
      setArgsJson(JSON.stringify(parsed, null, 2));
      setArgsError("");
    } catch (error) {
      setArgsError(describeError(error));
    }
  }

  async function callSelectedTool() {
    const client = clientRef.current;
    if (!client || !selectedTool || isCalling || connectionStatus !== "connected") return;

    let args: JsonObject;
    if (argMode === "json") {
      try {
        args = parseArgumentsJson(argsJson);
      } catch (error) {
        setArgsError(describeError(error));
        return;
      }
    } else {
      const built = buildArgumentsFromForm(schemaFields, formValues);
      if (built.error) {
        setArgsError(built.error);
        return;
      }
      args = { ...extraArgs, ...built.args };
    }

    const toolName = selectedTool.name;
    const epoch = epochRef.current;
    const seq = ++callSeqRef.current;
    setArgsError("");
    setCallError("");
    setCallResult(null);
    setResultToolName("");
    setNotice("");
    setIsCalling(true);
    log("info", `Calling ${toolName}...`);

    try {
      const response = await client.callTool(toolName, args);
      if (seq !== callSeqRef.current || epoch !== epochRef.current) return;
      setCallResult(response);
      setResultToolName(toolName);
      setResultKey((previous) => previous + 1);
      setNotice(
        `Tool "${toolName}" ${response.result.isError ? "reported an error" : "completed"} in ${formatDuration(response.latencyMs)}.`,
      );
      log(
        response.result.isError ? "warn" : "success",
        `${toolName} returned ${response.result.isError ? "a tool error" : "a result"} in ${formatDuration(response.latencyMs)}.`,
      );
    } catch (error) {
      if (seq !== callSeqRef.current || epoch !== epochRef.current) return;
      if (error instanceof McpSessionExpiredError) {
        log("warn", "MCP session expired; opening a new session...");
        try {
          await client.connect();
          if (seq !== callSeqRef.current || epoch !== epochRef.current) return;
          applyClientMeta(client);
          await loadToolsForClient(client, epoch, false);
          if (seq !== callSeqRef.current || epoch !== epochRef.current) return;
          const message =
            "The MCP session expired and a new session was opened. Review the arguments and send the call again.";
          setCallError(message);
          setNotice(message);
          log("warn", "New session opened. The tool call was not retried automatically.");
        } catch (reconnectError) {
          if (seq !== callSeqRef.current || epoch !== epochRef.current) return;
          if (reconnectError instanceof McpError && reconnectError.code === "ABORTED") {
            setNotice("Cancelled.");
            log("warn", "Reconnect cancelled.");
          } else {
            const message = `Session expired and reconnecting failed: ${describeError(reconnectError)}`;
            setCallError(message);
            setConnectionStatus("disconnected");
            log("error", message);
          }
        }
        return;
      }
      if (error instanceof McpError && error.code === "ABORTED") {
        setNotice("Tool call cancelled.");
        log("warn", "Tool call cancelled.");
        return;
      }
      const message = describeError(error);
      setCallError(message);
      log("error", `Tool call failed: ${message}`);
    } finally {
      if (seq === callSeqRef.current && epoch === epochRef.current) setIsCalling(false);
    }
  }

  const inputStyle: CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    minHeight: isMobile ? "44px" : "38px",
    padding: "var(--dt-space-2) var(--dt-space-3)",
    backgroundColor: "var(--dt-bg-tertiary)",
    border: "1px solid var(--dt-border-primary)",
    borderRadius: "var(--dt-radius-md)",
    color: "var(--dt-text-primary)",
    fontSize: isMobile ? "16px" : "var(--dt-text-sm)",
    fontFamily: "var(--dt-font-mono)",
    outline: "none",
  };

  const labelStyle: CSSProperties = {
    display: "block",
    fontSize: "var(--dt-text-xs)",
    color: "var(--dt-text-secondary)",
    marginBottom: "var(--dt-space-1)",
  };

  const panelStyle: CSSProperties = {
    backgroundColor: "var(--dt-bg-secondary)",
    border: "1px solid var(--dt-border-primary)",
    borderRadius: "var(--dt-radius-lg)",
    minWidth: 0,
  };

  const sectionTitleStyle: CSSProperties = {
    fontSize: "var(--dt-text-xs)",
    fontWeight: "var(--dt-font-semibold)",
    color: "var(--dt-text-tertiary)",
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  };

  const errorBoxStyle: CSSProperties = {
    padding: "var(--dt-space-2) var(--dt-space-3)",
    backgroundColor: "rgba(239, 68, 68, 0.1)",
    border: "1px solid var(--dt-accent-error)",
    color: "var(--dt-accent-error)",
    borderRadius: "var(--dt-radius-md)",
    fontSize: "var(--dt-text-xs)",
    lineHeight: "var(--dt-leading-normal)",
    wordBreak: "break-word",
  };

  const metaBadgeStyle: CSSProperties = {
    fontFamily: "var(--dt-font-mono)",
    fontSize: "11px",
    padding: "1px 6px",
    borderRadius: "var(--dt-radius-full)",
    backgroundColor: "var(--dt-bg-elevated)",
    color: "var(--dt-text-tertiary)",
    whiteSpace: "nowrap",
  };

  function renderSecretInput(options: {
    id: string;
    label: string;
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
    name: string;
    flex: string;
  }): ReactNode {
    const { id, label, value, onChange, placeholder, name, flex } = options;
    const toggleLabel = showSecrets ? `Hide ${name}` : `Show ${name}`;
    return (
      <div style={{ flex, minWidth: 0 }}>
        <label htmlFor={id} style={labelStyle}>
          {label}
        </label>
        <div style={{ position: "relative" }}>
          <input
            id={id}
            type={showSecrets ? "text" : "password"}
            value={value}
            onChange={(event) => {
              onChange(event.target.value);
              setConnectionError("");
              setNotice("");
            }}
            placeholder={placeholder}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            style={{ ...inputStyle, paddingRight: isMobile ? "52px" : "44px" }}
          />
          <button
            type="button"
            onClick={() => setShowSecrets((previous) => !previous)}
            aria-label={toggleLabel}
            title={toggleLabel}
            aria-pressed={showSecrets}
            style={{
              position: "absolute",
              right: "2px",
              top: "50%",
              transform: "translateY(-50%)",
              minWidth: isMobile ? "44px" : "34px",
              height: isMobile ? "44px" : "32px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "transparent",
              border: "none",
              borderRadius: "var(--dt-radius-sm)",
              color: "var(--dt-text-tertiary)",
              cursor: "pointer",
              padding: 0,
            }}
          >
            {showSecrets ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        </div>
      </div>
    );
  }

  function renderFieldInput(field: SchemaField, index: number): ReactNode {
    const id = `mcp-field-${index}`;
    const value = formValues[field.name] ?? "";
    const fieldStyle: CSSProperties = {
      ...inputStyle,
      minHeight: isMobile ? "44px" : "38px",
      fontSize: isMobile ? "16px" : "var(--dt-text-sm)",
    };

    if (field.type === "boolean") {
      return (
        <select
          id={id}
          value={value}
          onChange={(event) => updateFormValue(field.name, event.target.value)}
          style={fieldStyle}
        >
          <option value="">Not set</option>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      );
    }

    if (field.type === "enum") {
      return (
        <select
          id={id}
          value={value}
          onChange={(event) => updateFormValue(field.name, event.target.value)}
          style={fieldStyle}
        >
          <option value="">{field.required ? "Select a value..." : "Not set"}</option>
          {field.enumValues.map((option, optionIndex) => {
            const token = enumToken(option);
            return (
              <option key={`${token}-${optionIndex}`} value={token}>
                {formatEnumLabel(option)}
              </option>
            );
          })}
        </select>
      );
    }

    if (field.type === "number" || field.type === "integer") {
      return (
        <input
          id={id}
          type="number"
          inputMode="decimal"
          step={field.type === "integer" ? 1 : "any"}
          value={value}
          onChange={(event) => updateFormValue(field.name, event.target.value)}
          placeholder={field.type === "integer" ? "42" : "3.14"}
          style={fieldStyle}
        />
      );
    }

    if (field.type === "string") {
      return (
        <textarea
          id={id}
          value={value}
          onChange={(event) => updateFormValue(field.name, event.target.value)}
          rows={2}
          spellCheck={false}
          placeholder="Enter text"
          style={{
            ...fieldStyle,
            fontFamily: "var(--dt-font-sans)",
            lineHeight: "var(--dt-leading-normal)",
            resize: "vertical",
            minHeight: "64px",
          }}
        />
      );
    }

    return (
      <textarea
        id={id}
        value={value}
        onChange={(event) => updateFormValue(field.name, event.target.value)}
        rows={3}
        spellCheck={false}
        autoComplete="off"
        placeholder={
          field.type === "array" ? '["item"]' : field.type === "object" ? '{"key":"value"}' : "JSON value"
        }
        style={{
          ...fieldStyle,
          fontFamily: "var(--dt-font-mono)",
          fontSize: isMobile ? "16px" : "var(--dt-text-xs)",
          lineHeight: "var(--dt-leading-normal)",
          resize: "vertical",
          minHeight: "78px",
        }}
      />
    );
  }

  const statusDotColor =
    connectionStatus === "connected"
      ? "var(--dt-status-success)"
      : connectionStatus === "connecting"
        ? "var(--dt-status-running)"
        : "var(--dt-status-idle)";

  const statusText =
    connectionStatus === "connected"
      ? toolsLoading && tools.length === 0
        ? "Connected · loading tools..."
        : `Connected · ${tools.length} tool${tools.length === 1 ? "" : "s"}`
      : connectionStatus === "connecting"
        ? "Connecting..."
        : "Disconnected";

  const hasExtraHeaders = extraHeadersText.trim().length > 0;
  const showConnectionForm = connectionExpanded || connectionStatus !== "connected";

  const toolListPanel = (
    <section
      style={{
        ...panelStyle,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        minHeight: isMobile ? "auto" : "520px",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "var(--dt-space-2)",
          padding: isMobile ? "var(--dt-space-3)" : "var(--dt-space-3) var(--dt-space-4)",
          borderBottom: "1px solid var(--dt-border-primary)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
          <Wrench size={16} color="var(--dt-accent-primary)" />
          <span style={{ fontSize: "var(--dt-text-sm)", fontWeight: "var(--dt-font-semibold)", color: "var(--dt-text-primary)" }}>
            Tools
          </span>
          <span
            data-testid="mcp-tool-count"
            aria-label={`${tools.length} tools available`}
            style={{
              minWidth: "22px",
              textAlign: "center",
              padding: "1px 7px",
              borderRadius: "var(--dt-radius-full)",
              backgroundColor: tools.length > 0 ? "rgba(99, 102, 241, 0.14)" : "var(--dt-bg-elevated)",
              border: "1px solid " + (tools.length > 0 ? "var(--dt-accent-primary)" : "var(--dt-border-primary)"),
              color: tools.length > 0 ? "var(--dt-accent-primary)" : "var(--dt-text-tertiary)",
              fontSize: "var(--dt-text-xs)",
              fontFamily: "var(--dt-font-mono)",
              fontWeight: "var(--dt-font-semibold)",
            }}
          >
            {tools.length}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-1)" }}>
          {toolsLoading && (
            <button
              type="button"
              onClick={cancelCurrent}
              title="Cancel loading tools"
              aria-label="Cancel loading tools"
              style={{
                minWidth: isMobile ? "44px" : "32px",
                height: isMobile ? "44px" : "32px",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: "rgba(239, 68, 68, 0.12)",
                border: "1px solid var(--dt-accent-error)",
                borderRadius: "var(--dt-radius-md)",
                color: "var(--dt-accent-error)",
                cursor: "pointer",
              }}
            >
              <X size={14} />
            </button>
          )}
          <button
            type="button"
            onClick={() => void refreshTools()}
            disabled={connectionStatus !== "connected" || toolsLoading || isCalling}
            title="Refresh tools"
            aria-label="Refresh tools"
            style={{
              minWidth: isMobile ? "44px" : "32px",
              height: isMobile ? "44px" : "32px",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: "var(--dt-bg-tertiary)",
              border: "1px solid var(--dt-border-primary)",
              borderRadius: "var(--dt-radius-md)",
              color: "var(--dt-text-secondary)",
              cursor: connectionStatus === "connected" && !toolsLoading && !isCalling ? "pointer" : "not-allowed",
              opacity: connectionStatus === "connected" && !toolsLoading && !isCalling ? 1 : 0.5,
            }}
          >
            <RefreshCw size={14} style={{ animation: toolsLoading ? "dt-mcp-spin 1s linear infinite" : "none" }} />
          </button>
        </div>
      </div>

      <div style={{ padding: "var(--dt-space-3)", borderBottom: "1px solid var(--dt-border-primary)" }}>
        <div style={{ position: "relative" }}>
          <Search
            size={14}
            style={{
              position: "absolute",
              left: "10px",
              top: "50%",
              transform: "translateY(-50%)",
              color: "var(--dt-text-tertiary)",
              pointerEvents: "none",
            }}
          />
          <input
            type="search"
            value={toolFilter}
            onChange={(event) => setToolFilter(event.target.value)}
            placeholder="Filter tools by name or description"
            aria-label="Filter tools"
            disabled={connectionStatus !== "connected" || tools.length === 0}
            style={{
              ...inputStyle,
              minHeight: isMobile ? "44px" : "36px",
              paddingLeft: "30px",
              fontSize: isMobile ? "16px" : "var(--dt-text-xs)",
              fontFamily: "var(--dt-font-sans)",
              opacity: connectionStatus === "connected" && tools.length > 0 ? 1 : 0.6,
            }}
          />
        </div>
        {connectionStatus === "connected" && tools.length > 0 && (
          <div style={{ marginTop: "var(--dt-space-2)", fontSize: "var(--dt-text-xs)", color: "var(--dt-text-tertiary)" }}>
            {tools.length} tool{tools.length === 1 ? "" : "s"} available
            {toolFilter.trim() ? ` · ${filteredTools.length} shown` : ""}
          </div>
        )}
      </div>

      <div
        className="dt-mcp-scroll"
        style={{
          flex: 1,
          overflowY: "auto",
          padding: "var(--dt-space-2)",
          maxHeight: isMobile ? "300px" : "600px",
          display: "flex",
          flexDirection: "column",
          gap: "var(--dt-space-1)",
        }}
      >
        {connectionStatus !== "connected" && (
          <div
            style={{
              padding: "var(--dt-space-6) var(--dt-space-4)",
              textAlign: "center",
              color: "var(--dt-text-tertiary)",
              fontSize: "var(--dt-text-xs)",
              border: "1px dashed var(--dt-border-secondary)",
              borderRadius: "var(--dt-radius-md)",
              margin: "var(--dt-space-2)",
            }}
          >
            Connect to an MCP server to list its tools.
          </div>
        )}

        {connectionStatus === "connected" && toolsLoading && tools.length === 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "var(--dt-space-2)",
              padding: "var(--dt-space-4)",
              color: "var(--dt-text-tertiary)",
              fontSize: "var(--dt-text-xs)",
            }}
          >
            <Loader2 size={14} style={{ animation: "dt-mcp-spin 1s linear infinite" }} /> Loading tools...
          </div>
        )}

        {connectionStatus === "connected" && !toolsLoading && tools.length === 0 && !toolsError && (
          <div
            style={{
              padding: "var(--dt-space-6) var(--dt-space-4)",
              textAlign: "center",
              color: "var(--dt-text-tertiary)",
              fontSize: "var(--dt-text-xs)",
              border: "1px dashed var(--dt-border-secondary)",
              borderRadius: "var(--dt-radius-md)",
              margin: "var(--dt-space-2)",
            }}
          >
            No tools exposed by this server.
          </div>
        )}

        {toolsError && (
          <div role="alert" style={{ ...errorBoxStyle, margin: "var(--dt-space-2)" }}>
            {toolsError}
          </div>
        )}

        {connectionStatus === "connected" && tools.length > 0 && filteredTools.length === 0 && (
          <div
            style={{
              padding: "var(--dt-space-5) var(--dt-space-3)",
              textAlign: "center",
              color: "var(--dt-text-tertiary)",
              fontSize: "var(--dt-text-xs)",
            }}
          >
            No tools match “{toolFilter.trim()}”.
          </div>
        )}

        {filteredTools.map((tool) => {
          const active = selectedToolName === tool.name;
          const title = typeof tool.title === "string" && tool.title.trim() ? tool.title.trim() : "";
          const description = typeof tool.description === "string" ? tool.description : "";
          return (
            <button
              key={tool.name}
              type="button"
              onClick={() => handleToolClick(tool)}
              title={description || tool.name}
              aria-pressed={active}
              style={{
                textAlign: "left",
                width: "100%",
                boxSizing: "border-box",
                minHeight: isMobile ? "52px" : "44px",
                padding: "var(--dt-space-2) var(--dt-space-3)",
                backgroundColor: active ? "rgba(99, 102, 241, 0.12)" : "transparent",
                border: "1px solid " + (active ? "var(--dt-accent-primary)" : "transparent"),
                borderRadius: "var(--dt-radius-md)",
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                gap: "2px",
                transition: "background-color var(--dt-transition-fast), border-color var(--dt-transition-fast)",
              }}
            >
              <span
                style={{
                  fontFamily: "var(--dt-font-mono)",
                  fontSize: "var(--dt-text-xs)",
                  color: active ? "var(--dt-accent-primary)" : "var(--dt-text-primary)",
                  fontWeight: "var(--dt-font-semibold)",
                  wordBreak: "break-all",
                }}
              >
                {tool.name}
              </span>
              {title && title !== tool.name && (
                <span style={{ fontSize: "var(--dt-text-xs)", color: "var(--dt-text-secondary)" }}>{title}</span>
              )}
              {description && (
                <span
                  style={{
                    fontSize: "11px",
                    color: "var(--dt-text-tertiary)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    maxWidth: "100%",
                  }}
                >
                  {description}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );

  const toolDetailPanel = (
    <section
      ref={detailPanelRef}
      style={{
        ...panelStyle,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        scrollMarginTop: "var(--dt-space-3)",
      }}
    >
      {!selectedTool ? (
        <div
          style={{
            flex: 1,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: "var(--dt-space-2)",
            padding: "var(--dt-space-8) var(--dt-space-4)",
            color: "var(--dt-text-tertiary)",
            textAlign: "center",
            minHeight: "260px",
          }}
        >
          <Wrench size={34} style={{ opacity: 0.4 }} />
          <p style={{ margin: 0, fontSize: "var(--dt-text-sm)", color: "var(--dt-text-secondary)" }}>
            Select a tool to configure and call it.
          </p>
          <p style={{ margin: 0, fontSize: "var(--dt-text-xs)" }}>
            {connectionStatus === "connected"
              ? tools.length > 0
                ? "Choose a tool from the list to see its arguments."
                : "This server did not expose any tools."
              : "Connect to an MCP server and load its tools first."}
          </p>
        </div>
      ) : (
        <>
          <div
            style={{
              padding: isMobile ? "var(--dt-space-3)" : "var(--dt-space-4) var(--dt-space-5)",
              borderBottom: "1px solid var(--dt-border-primary)",
              display: "flex",
              flexDirection: "column",
              gap: "var(--dt-space-2)",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
              <div style={{ flex: "1 1 auto", minWidth: 0 }}>
                <div
                  style={{
                    fontFamily: "var(--dt-font-mono)",
                    fontSize: "var(--dt-text-base)",
                    fontWeight: "var(--dt-font-semibold)",
                    color: "var(--dt-text-primary)",
                    wordBreak: "break-all",
                  }}
                >
                  {selectedTool.name}
                </div>
                {typeof selectedTool.title === "string" &&
                  selectedTool.title.trim() &&
                  selectedTool.title.trim() !== selectedTool.name && (
                    <div style={{ fontSize: "var(--dt-text-xs)", color: "var(--dt-text-secondary)", marginTop: "2px" }}>
                      {selectedTool.title.trim()}
                    </div>
                  )}
              </div>
              <AnnotationBadges tool={selectedTool} />
            </div>
            {typeof selectedTool.description === "string" && selectedTool.description.trim() && (
              <p
                style={{
                  margin: 0,
                  fontSize: "var(--dt-text-sm)",
                  color: "var(--dt-text-secondary)",
                  lineHeight: "var(--dt-leading-normal)",
                }}
              >
                {selectedTool.description.trim()}
              </p>
            )}
            <details style={{ fontSize: "var(--dt-text-xs)" }}>
              <summary style={{ cursor: "pointer", color: "var(--dt-text-tertiary)" }}>View input schema</summary>
              <pre style={{ ...preStyle, marginTop: "var(--dt-space-2)", maxHeight: "240px" }}>
                {prettyJson(selectedTool.inputSchema ?? { type: "object", properties: {} })}
              </pre>
            </details>
          </div>

          <div
            style={{
              padding: isMobile ? "var(--dt-space-3)" : "var(--dt-space-4) var(--dt-space-5)",
              display: "flex",
              flexDirection: "column",
              gap: "var(--dt-space-4)",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-3)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
                <span style={sectionTitleStyle}>Arguments</span>
                <div
                  role="group"
                  aria-label="Arguments editor mode"
                  style={{
                    display: "inline-flex",
                    gap: "2px",
                    padding: "2px",
                    backgroundColor: "var(--dt-bg-tertiary)",
                    border: "1px solid var(--dt-border-primary)",
                    borderRadius: "var(--dt-radius-md)",
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={argMode === "form"}
                    disabled={schemaFields.length === 0}
                    onClick={() => switchArgMode("form")}
                    title={schemaFields.length === 0 ? "This tool has no declared input fields" : "Edit arguments with form fields"}
                    style={{
                      minHeight: isMobile ? "44px" : "30px",
                      padding: "0 var(--dt-space-3)",
                      backgroundColor: argMode === "form" ? "var(--dt-accent-primary)" : "transparent",
                      border: "none",
                      borderRadius: "var(--dt-radius-sm)",
                      color: argMode === "form" ? "white" : "var(--dt-text-secondary)",
                      fontSize: "var(--dt-text-xs)",
                      fontWeight: argMode === "form" ? "var(--dt-font-semibold)" : "var(--dt-font-medium)",
                      cursor: schemaFields.length === 0 ? "not-allowed" : "pointer",
                      opacity: schemaFields.length === 0 ? 0.5 : 1,
                    }}
                  >
                    Form
                  </button>
                  <button
                    type="button"
                    aria-pressed={argMode === "json"}
                    onClick={() => switchArgMode("json")}
                    style={{
                      minHeight: isMobile ? "44px" : "30px",
                      padding: "0 var(--dt-space-3)",
                      backgroundColor: argMode === "json" ? "var(--dt-accent-primary)" : "transparent",
                      border: "none",
                      borderRadius: "var(--dt-radius-sm)",
                      color: argMode === "json" ? "white" : "var(--dt-text-secondary)",
                      fontSize: "var(--dt-text-xs)",
                      fontWeight: argMode === "json" ? "var(--dt-font-semibold)" : "var(--dt-font-medium)",
                      cursor: "pointer",
                    }}
                  >
                    JSON
                  </button>
                </div>
                <div style={{ marginLeft: "auto", display: "flex", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
                  {argMode === "json" && (
                    <button
                      type="button"
                      onClick={formatArgsJson}
                      style={{
                        minHeight: isMobile ? "44px" : "32px",
                        padding: "0 var(--dt-space-3)",
                        backgroundColor: "var(--dt-bg-tertiary)",
                        border: "1px solid var(--dt-border-primary)",
                        borderRadius: "var(--dt-radius-md)",
                        color: "var(--dt-text-secondary)",
                        fontSize: "var(--dt-text-xs)",
                        cursor: "pointer",
                      }}
                    >
                      Format
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={resetArguments}
                    title="Reset arguments to schema defaults"
                    style={{
                      minHeight: isMobile ? "44px" : "32px",
                      padding: "0 var(--dt-space-3)",
                      backgroundColor: "var(--dt-bg-tertiary)",
                      border: "1px solid var(--dt-border-primary)",
                      borderRadius: "var(--dt-radius-md)",
                      color: "var(--dt-text-secondary)",
                      fontSize: "var(--dt-text-xs)",
                      cursor: "pointer",
                    }}
                  >
                    Reset
                  </button>
                </div>
              </div>

              {argMode === "form" ? (
                schemaFields.length === 0 ? (
                  <div
                    style={{
                      padding: "var(--dt-space-3)",
                      fontSize: "var(--dt-text-xs)",
                      color: "var(--dt-text-tertiary)",
                      backgroundColor: "var(--dt-bg-tertiary)",
                      border: "1px dashed var(--dt-border-secondary)",
                      borderRadius: "var(--dt-radius-md)",
                    }}
                  >
                    This tool does not declare any input fields. Use the JSON tab to send arguments.
                  </div>
                ) : (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: isMobile ? "1fr" : "repeat(auto-fit, minmax(260px, 1fr))",
                      gap: "var(--dt-space-3)",
                    }}
                  >
                    {schemaFields.map((field, index) => (
                      <div
                        key={field.name}
                        style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-1)", minWidth: 0 }}
                      >
                        <label
                          htmlFor={`mcp-field-${index}`}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "var(--dt-space-1)",
                            fontSize: "var(--dt-text-xs)",
                            color: "var(--dt-text-secondary)",
                            fontWeight: "var(--dt-font-medium)",
                            flexWrap: "wrap",
                          }}
                        >
                          <span style={{ fontFamily: "var(--dt-font-mono)", color: "var(--dt-text-primary)" }}>
                            {field.name}
                          </span>
                          {field.required && (
                            <span style={{ color: "var(--dt-accent-error)" }} aria-label="required">
                              *
                            </span>
                          )}
                          <span
                            style={{
                              fontSize: "11px",
                              color: "var(--dt-text-tertiary)",
                              padding: "0 5px",
                              backgroundColor: "var(--dt-bg-elevated)",
                              borderRadius: "var(--dt-radius-full)",
                              fontFamily: "var(--dt-font-mono)",
                            }}
                          >
                            {field.type}
                          </span>
                        </label>
                        {renderFieldInput(field, index)}
                        {field.description && (
                          <span
                            style={{
                              fontSize: "11px",
                              color: "var(--dt-text-tertiary)",
                              lineHeight: "var(--dt-leading-normal)",
                            }}
                          >
                            {field.description}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-1)" }}>
                  <label htmlFor="mcp-args-json" style={labelStyle}>
                    Arguments (JSON object)
                  </label>
                  <textarea
                    id="mcp-args-json"
                    value={argsJson}
                    onChange={(event) => {
                      setArgsJson(event.target.value);
                      setArgsError("");
                      setCallError("");
                    }}
                    rows={10}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder='{"text":"hello"}'
                    style={{
                      ...inputStyle,
                      fontFamily: "var(--dt-font-mono)",
                      fontSize: isMobile ? "16px" : "var(--dt-text-xs)",
                      lineHeight: "var(--dt-leading-normal)",
                      resize: "vertical",
                      minHeight: "180px",
                    }}
                  />
                </div>
              )}

              {displayedArgsError && (
                <div role="alert" style={errorBoxStyle}>
                  {displayedArgsError}
                </div>
              )}

              {argMode === "form" && Object.keys(extraArgs).length > 0 && (
                <div style={{ fontSize: "var(--dt-text-xs)", color: "var(--dt-text-tertiary)" }}>
                  Preserving {Object.keys(extraArgs).length} extra argument key
                  {Object.keys(extraArgs).length === 1 ? "" : "s"} from JSON mode:{" "}
                  <code style={{ fontFamily: "var(--dt-font-mono)" }}>{Object.keys(extraArgs).join(", ")}</code>
                </div>
              )}

              {argsPreview.error === null && (
                <details style={{ fontSize: "var(--dt-text-xs)" }}>
                  <summary style={{ cursor: "pointer", color: "var(--dt-text-tertiary)" }}>
                    Preview arguments JSON
                  </summary>
                  <pre style={{ ...preStyle, marginTop: "var(--dt-space-2)", maxHeight: "220px" }}>
                    {prettyJson(argsPreview.args)}
                  </pre>
                </details>
              )}
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "var(--dt-space-2)",
                flexWrap: "wrap",
                paddingTop: "var(--dt-space-3)",
                borderTop: "1px solid var(--dt-border-primary)",
              }}
            >
              <button
                type="button"
                onClick={() => void callSelectedTool()}
                disabled={connectionStatus !== "connected" || isCalling}
                style={{
                  minHeight: isMobile ? "44px" : "40px",
                  padding: "0 var(--dt-space-4)",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "var(--dt-space-2)",
                  backgroundColor: "var(--dt-accent-primary)",
                  color: "white",
                  border: "none",
                  borderRadius: "var(--dt-radius-md)",
                  fontSize: "var(--dt-text-sm)",
                  fontWeight: "var(--dt-font-semibold)",
                  cursor: connectionStatus === "connected" && !isCalling ? "pointer" : "not-allowed",
                  opacity: connectionStatus === "connected" && !isCalling ? 1 : 0.55,
                }}
              >
                {isCalling ? (
                  <>
                    <Loader2 size={14} style={{ animation: "dt-mcp-spin 1s linear infinite" }} /> Calling...
                  </>
                ) : (
                  <>
                    <Play size={14} /> Call tool
                  </>
                )}
              </button>
              {isCalling && (
                <button
                  type="button"
                  onClick={cancelCurrent}
                  style={{
                    minHeight: isMobile ? "44px" : "40px",
                    padding: "0 var(--dt-space-3)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "var(--dt-space-1)",
                    backgroundColor: "rgba(239, 68, 68, 0.12)",
                    border: "1px solid var(--dt-accent-error)",
                    borderRadius: "var(--dt-radius-md)",
                    color: "var(--dt-accent-error)",
                    fontSize: "var(--dt-text-sm)",
                    cursor: "pointer",
                  }}
                >
                  <X size={14} /> Cancel
                </button>
              )}
              <span style={{ fontSize: "var(--dt-text-xs)", color: "var(--dt-text-tertiary)" }}>
                {isCalling ? "Waiting for the MCP server..." : "Sends a JSON-RPC tools/call request."}
              </span>
            </div>

            {callError && (
              <div role="alert" style={errorBoxStyle}>
                {callError}
              </div>
            )}

            {callResult && (
              <div ref={resultRef} style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-2)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
                  <span style={sectionTitleStyle}>Result</span>
                  {resultToolName && (
                    <span
                      style={{
                        fontFamily: "var(--dt-font-mono)",
                        fontSize: "var(--dt-text-xs)",
                        color: "var(--dt-text-tertiary)",
                      }}
                    >
                      {resultToolName}
                    </span>
                  )}
                </div>
                <ToolResultView key={resultKey} response={callResult} isMobile={isMobile} />
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );

  return (
    <div
      className="dt-mcp-root"
      style={{
        padding: isMobile ? "var(--dt-space-3)" : "var(--dt-space-6)",
        width: "100%",
        boxSizing: "border-box",
        display: "flex",
        flexDirection: "column",
        gap: isMobile ? "var(--dt-space-4)" : "var(--dt-space-5)",
      }}
    >
      <div>
        <Link
          to="/"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--dt-space-2)",
            color: "var(--dt-text-tertiary)",
            textDecoration: "none",
            fontSize: "var(--dt-text-sm)",
            minHeight: isMobile ? "44px" : "28px",
          }}
        >
          <ArrowLeft size={16} /> Back to Home
        </Link>
      </div>

      <header
        style={{
          display: "flex",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: "var(--dt-space-4)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ flex: "1 1 280px", minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap", marginBottom: "var(--dt-space-1)" }}>
            <h1
              style={{
                margin: 0,
                fontSize: isMobile ? "var(--dt-text-2xl)" : "var(--dt-text-3xl)",
                fontWeight: "var(--dt-font-bold)",
                color: "var(--dt-text-primary)",
              }}
            >
              MCP Client
            </h1>
            <span
              style={{
                fontSize: "11px",
                padding: "2px 8px",
                borderRadius: "var(--dt-radius-full)",
                backgroundColor: "rgba(99, 102, 241, 0.1)",
                border: "1px solid var(--dt-accent-primary)",
                color: "var(--dt-accent-primary)",
                fontWeight: "var(--dt-font-medium)",
              }}
            >
              Network Tools
            </span>
          </div>
          <p style={{ margin: 0, fontSize: "var(--dt-text-sm)", color: "var(--dt-text-secondary)", lineHeight: "var(--dt-leading-normal)" }}>
            Connect to a Model Context Protocol (MCP) server, see how many tools it exposes, pick a tool, fill in its
            arguments, and send a <code style={{ fontFamily: "var(--dt-font-mono)" }}>tools/call</code> request.
            Supports Streamable HTTP and legacy SSE transports.
          </p>
        </div>
        <div
          aria-live="polite"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "var(--dt-space-2)",
            padding: "var(--dt-space-2) var(--dt-space-3)",
            backgroundColor: "var(--dt-bg-secondary)",
            border: "1px solid var(--dt-border-primary)",
            borderRadius: "var(--dt-radius-full)",
            flexShrink: 0,
            maxWidth: "100%",
          }}
        >
          <span style={{ width: "8px", height: "8px", borderRadius: "50%", backgroundColor: statusDotColor, flexShrink: 0 }} />
          <span
            style={{
              fontSize: "var(--dt-text-xs)",
              color: "var(--dt-text-secondary)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              maxWidth: isMobile ? "72vw" : "320px",
            }}
          >
            {statusText}
          </span>
        </div>
      </header>

      {notice && (
        <div
          role="status"
          style={{
            padding: "var(--dt-space-2) var(--dt-space-3)",
            backgroundColor: "rgba(59, 130, 246, 0.1)",
            border: "1px solid var(--dt-accent-info)",
            color: "var(--dt-accent-info)",
            borderRadius: "var(--dt-radius-md)",
            fontSize: "var(--dt-text-xs)",
          }}
        >
          {notice}
        </div>
      )}

      <section style={{ ...panelStyle, padding: isMobile ? "var(--dt-space-3)" : "var(--dt-space-4) var(--dt-space-5)" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap", marginBottom: "var(--dt-space-3)" }}>
          <Server size={15} color="var(--dt-accent-primary)" />
          <span style={{ fontSize: "var(--dt-text-sm)", fontWeight: "var(--dt-font-semibold)", color: "var(--dt-text-primary)" }}>
            Connection
          </span>
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "var(--dt-space-2)", flexWrap: "wrap" }}>
            {connectionStatus === "connecting" && (
              <button
                type="button"
                onClick={cancelCurrent}
                style={{
                  minHeight: isMobile ? "44px" : "36px",
                  padding: "0 var(--dt-space-3)",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "var(--dt-space-1)",
                  backgroundColor: "rgba(239, 68, 68, 0.12)",
                  border: "1px solid var(--dt-accent-error)",
                  borderRadius: "var(--dt-radius-md)",
                  color: "var(--dt-accent-error)",
                  fontSize: "var(--dt-text-xs)",
                  fontWeight: "var(--dt-font-medium)",
                  cursor: "pointer",
                }}
              >
                <X size={13} /> Cancel
              </button>
            )}
            {connectionStatus === "connected" && (
              <>
                <button
                  type="button"
                  onClick={() => setConnectionExpanded((previous) => !previous)}
                  aria-expanded={connectionExpanded}
                  aria-controls="mcp-connection-form"
                  title={connectionExpanded ? "Collapse connection settings" : "Edit connection settings"}
                  style={{
                    minHeight: isMobile ? "44px" : "36px",
                    padding: "0 var(--dt-space-3)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "var(--dt-space-1)",
                    backgroundColor: "var(--dt-bg-tertiary)",
                    border: "1px solid var(--dt-border-primary)",
                    borderRadius: "var(--dt-radius-md)",
                    color: "var(--dt-text-secondary)",
                    fontSize: "var(--dt-text-xs)",
                    fontWeight: "var(--dt-font-medium)",
                    cursor: "pointer",
                  }}
                >
                  {connectionExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                  {connectionExpanded ? "Hide" : "Edit connection"}
                </button>
                <button
                  type="button"
                  onClick={disconnect}
                  style={{
                    minHeight: isMobile ? "44px" : "36px",
                    padding: "0 var(--dt-space-3)",
                    backgroundColor: "var(--dt-bg-tertiary)",
                    border: "1px solid var(--dt-border-primary)",
                    borderRadius: "var(--dt-radius-md)",
                    color: "var(--dt-text-secondary)",
                    fontSize: "var(--dt-text-xs)",
                    fontWeight: "var(--dt-font-medium)",
                    cursor: "pointer",
                  }}
                >
                  Disconnect
                </button>
              </>
            )}
          </div>
        </div>

        {showConnectionForm && (
          <>
        <div id="mcp-connection-form" style={{ display: "flex", flexWrap: "wrap", gap: "var(--dt-space-3)", alignItems: "flex-end" }}>
          <div style={{ flex: isMobile ? "1 1 100%" : "2 1 280px", minWidth: 0 }}>
            <label htmlFor="mcp-server-url" style={labelStyle}>
              MCP Server URL
            </label>
            <input
              id="mcp-server-url"
              type="url"
              inputMode="url"
              value={serverUrl}
              onChange={(event) => {
                setServerUrl(event.target.value);
                setConnectionError("");
                setNotice("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void connect();
                }
              }}
              placeholder="https://mcp.example.com/mcp"
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              style={inputStyle}
            />
            <span
              style={{
                display: "block",
                marginTop: "var(--dt-space-1)",
                fontSize: "11px",
                color: "var(--dt-text-tertiary)",
                lineHeight: "var(--dt-leading-normal)",
              }}
            >
              Streamable HTTP servers usually end in <code style={{ fontFamily: "var(--dt-font-mono)" }}>/mcp</code>;
              legacy SSE servers often end in <code style={{ fontFamily: "var(--dt-font-mono)" }}>/sse</code>.
            </span>
          </div>
          <div style={{ flex: isMobile ? "1 1 100%" : "1 1 180px", minWidth: 0 }}>
            <label htmlFor="mcp-auth-type" style={labelStyle}>
              Authentication
            </label>
            <select
              id="mcp-auth-type"
              value={authType}
              onChange={(event) => {
                setAuthType(event.target.value as AuthType);
                setConnectionError("");
                setNotice("");
              }}
              style={{ ...inputStyle, fontFamily: "var(--dt-font-sans)" }}
            >
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="apiKey">API key header</option>
              <option value="basic">Basic auth</option>
            </select>
          </div>
        </div>

        {authType !== "none" && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--dt-space-3)", marginTop: "var(--dt-space-3)", alignItems: "flex-end" }}>
            {authType === "bearer" &&
              renderSecretInput({
                id: "mcp-bearer-token",
                label: "Bearer token",
                value: bearerToken,
                onChange: setBearerToken,
                placeholder: "eyJhbGciOi...",
                name: "bearer token",
                flex: isMobile ? "1 1 100%" : "1 1 300px",
              })}
            {authType === "apiKey" && (
              <>
                <div style={{ flex: isMobile ? "1 1 100%" : "1 1 180px", minWidth: 0 }}>
                  <label htmlFor="mcp-api-key-header" style={labelStyle}>
                    Header name
                  </label>
                  <input
                    id="mcp-api-key-header"
                    type="text"
                    value={apiKeyHeader}
                    onChange={(event) => {
                      setApiKeyHeader(event.target.value);
                      setConnectionError("");
                      setNotice("");
                    }}
                    placeholder="X-API-Key"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="none"
                    style={inputStyle}
                  />
                </div>
                {renderSecretInput({
                  id: "mcp-api-key-value",
                  label: "API key",
                  value: apiKeyValue,
                  onChange: setApiKeyValue,
                  placeholder: "your-api-key",
                  name: "API key",
                  flex: isMobile ? "1 1 100%" : "1 1 260px",
                })}
              </>
            )}
            {authType === "basic" && (
              <>
                <div style={{ flex: isMobile ? "1 1 100%" : "1 1 200px", minWidth: 0 }}>
                  <label htmlFor="mcp-basic-username" style={labelStyle}>
                    Username
                  </label>
                  <input
                    id="mcp-basic-username"
                    type="text"
                    value={basicUsername}
                    onChange={(event) => {
                      setBasicUsername(event.target.value);
                      setConnectionError("");
                      setNotice("");
                    }}
                    placeholder="username"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="none"
                    style={inputStyle}
                  />
                </div>
                {renderSecretInput({
                  id: "mcp-basic-password",
                  label: "Password",
                  value: basicPassword,
                  onChange: setBasicPassword,
                  placeholder: "password",
                  name: "password",
                  flex: isMobile ? "1 1 100%" : "1 1 200px",
                })}
              </>
            )}
          </div>
        )}

        <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--dt-space-3)", marginTop: "var(--dt-space-3)", alignItems: "flex-end" }}>
          <div style={{ flex: "1 1 280px", minWidth: 0 }}>
            <button
              type="button"
              onClick={() => setShowExtraHeaders((previous) => !previous)}
              aria-expanded={showExtraHeaders}
              aria-controls="mcp-extra-headers"
              style={{
                minHeight: isMobile ? "44px" : "38px",
                padding: "0 var(--dt-space-3)",
                display: "inline-flex",
                alignItems: "center",
                gap: "var(--dt-space-2)",
                backgroundColor: showExtraHeaders || hasExtraHeaders ? "rgba(99, 102, 241, 0.12)" : "var(--dt-bg-tertiary)",
                border: "1px solid " + (showExtraHeaders || hasExtraHeaders ? "var(--dt-accent-primary)" : "var(--dt-border-primary)"),
                borderRadius: "var(--dt-radius-md)",
                color: showExtraHeaders || hasExtraHeaders ? "var(--dt-accent-primary)" : "var(--dt-text-secondary)",
                fontSize: "var(--dt-text-xs)",
                fontWeight: "var(--dt-font-medium)",
                cursor: "pointer",
              }}
            >
              <Shield size={13} /> Extra headers
              {extraHeaderState.invalid ? (
                <span style={{ color: "var(--dt-accent-error)", fontSize: "11px" }}>invalid JSON</span>
              ) : extraHeaderState.count > 0 ? (
                <span
                  style={{
                    fontSize: "11px",
                    padding: "0 6px",
                    borderRadius: "var(--dt-radius-full)",
                    backgroundColor: "var(--dt-accent-primary)",
                    color: "white",
                    fontFamily: "var(--dt-font-mono)",
                  }}
                >
                  {extraHeaderState.count}
                </span>
              ) : (
                <span style={{ opacity: 0.7 }}>(optional)</span>
              )}
            </button>
          </div>
          <div style={{ display: "flex", gap: "var(--dt-space-2)", flexWrap: "wrap", flex: isMobile ? "1 1 100%" : "0 0 auto" }}>
            <button
              type="button"
              onClick={() => void connect()}
              disabled={connectionStatus === "connecting" || toolsLoading || isCalling}
              style={{
                width: isMobile ? "100%" : undefined,
                flex: isMobile ? "1 1 auto" : undefined,
                minHeight: isMobile ? "46px" : "40px",
                padding: "0 var(--dt-space-4)",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "var(--dt-space-2)",
                backgroundColor: "var(--dt-accent-primary)",
                color: "white",
                border: "none",
                borderRadius: "var(--dt-radius-md)",
                fontSize: "var(--dt-text-sm)",
                fontWeight: "var(--dt-font-semibold)",
                cursor: connectionStatus === "connecting" || toolsLoading || isCalling ? "not-allowed" : "pointer",
                opacity: connectionStatus === "connecting" || toolsLoading || isCalling ? 0.6 : 1,
              }}
            >
              {connectionStatus === "connecting" ? (
                <>
                  <Loader2 size={14} style={{ animation: "dt-mcp-spin 1s linear infinite" }} /> Connecting...
                </>
              ) : (
                <>{connectionStatus === "connected" ? "Reconnect" : "Connect"}</>
              )}
            </button>
          </div>
        </div>

        {showExtraHeaders && (
          <div id="mcp-extra-headers" style={{ marginTop: "var(--dt-space-3)" }}>
            <label htmlFor="mcp-extra-headers-input" style={labelStyle}>
              Extra headers as a JSON object (sent with every MCP request)
            </label>
            <textarea
              id="mcp-extra-headers-input"
              value={extraHeadersText}
              onChange={(event) => {
                setExtraHeadersText(event.target.value);
                setConnectionError("");
                setNotice("");
              }}
              rows={3}
              spellCheck={false}
              autoComplete="off"
              placeholder='{"X-Organization":"acme"}'
              style={{
                ...inputStyle,
                fontFamily: "var(--dt-font-mono)",
                fontSize: isMobile ? "16px" : "var(--dt-text-xs)",
                lineHeight: "var(--dt-leading-normal)",
                resize: "vertical",
                minHeight: "76px",
              }}
            />
          </div>
        )}

        {connectionError && (
          <div role="alert" style={{ ...errorBoxStyle, marginTop: "var(--dt-space-3)" }}>
            {connectionError}
          </div>
        )}

        <p style={{ margin: "var(--dt-space-3) 0 0 0", fontSize: "11px", color: "var(--dt-text-tertiary)", lineHeight: "var(--dt-leading-normal)" }}>
          Requests go directly from this browser to the MCP server. Credentials are kept in memory for this tab and are
          not persisted. If a server blocks browser requests with CORS, connect to an endpoint that allows this origin.
        </p>
          </>
        )}

        {connectionStatus === "connected" && (
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-2)", marginTop: showConnectionForm ? "var(--dt-space-3)" : 0 }}>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "var(--dt-space-2)",
                padding: "var(--dt-space-2) var(--dt-space-3)",
                backgroundColor: "var(--dt-bg-tertiary)",
                border: "1px solid var(--dt-border-primary)",
                borderRadius: "var(--dt-radius-md)",
                fontSize: "var(--dt-text-xs)",
              }}
            >
              <span style={{ color: "var(--dt-text-secondary)", fontWeight: "var(--dt-font-medium)" }}>
                {serverName}
                {serverVersion ? ` v${serverVersion}` : ""}
              </span>
              {transport && <span style={metaBadgeStyle}>{transportLabel(transport)}</span>}
              {protocolVersion && <span style={metaBadgeStyle}>Protocol {protocolVersion}</span>}
              <span style={metaBadgeStyle}>
                {toolsLoading && tools.length === 0
                  ? "Loading tools..."
                  : `${tools.length} tool${tools.length === 1 ? "" : "s"}`}
              </span>
              <span
                style={{
                  fontFamily: "var(--dt-font-mono)",
                  color: "var(--dt-text-tertiary)",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  maxWidth: "100%",
                  minWidth: 0,
                }}
              >
                {connectedUrl}
              </span>
            </div>
            {serverInstructions && (
              <details style={{ fontSize: "var(--dt-text-xs)" }}>
                <summary style={{ cursor: "pointer", color: "var(--dt-text-tertiary)" }}>
                  Server instructions
                </summary>
                <div
                  style={{
                    marginTop: "var(--dt-space-2)",
                    padding: "var(--dt-space-2) var(--dt-space-3)",
                    backgroundColor: "var(--dt-bg-tertiary)",
                    border: "1px solid var(--dt-border-primary)",
                    borderRadius: "var(--dt-radius-sm)",
                    color: "var(--dt-text-secondary)",
                    whiteSpace: "pre-wrap",
                    lineHeight: "var(--dt-leading-normal)",
                  }}
                >
                  {serverInstructions}
                </div>
              </details>
            )}
          </div>
        )}

        {!showConnectionForm && hasExtraHeaders && (
          <p style={{ margin: "var(--dt-space-2) 0 0 0", fontSize: "11px", color: "var(--dt-text-tertiary)" }}>
            Extra headers are configured. Choose “Edit connection” to update them.
          </p>
        )}
      </section>

      {isMobile ? (
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--dt-space-4)" }}>
          {toolListPanel}
          {toolDetailPanel}
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(260px, 340px) minmax(0, 1fr)",
            gap: "var(--dt-space-5)",
            alignItems: "start",
          }}
        >
          {toolListPanel}
          {toolDetailPanel}
        </div>
      )}

      {activity.length > 0 && (
        <details style={{ ...panelStyle, overflow: "hidden" }}>
          <summary
            style={{
              cursor: "pointer",
              padding: "var(--dt-space-3) var(--dt-space-4)",
              fontSize: "var(--dt-text-xs)",
              color: "var(--dt-text-secondary)",
              display: "flex",
              alignItems: "center",
              gap: "var(--dt-space-2)",
            }}
          >
            <Server size={13} /> Activity ({activity.length})
          </summary>
          <div
            className="dt-mcp-scroll"
            style={{
              maxHeight: "220px",
              overflowY: "auto",
              padding: "0 var(--dt-space-4) var(--dt-space-3)",
              display: "flex",
              flexDirection: "column",
              gap: "4px",
            }}
          >
            {activity.map((entry) => (
              <div
                key={entry.id}
                style={{
                  fontFamily: "var(--dt-font-mono)",
                  fontSize: "11px",
                  display: "flex",
                  gap: "var(--dt-space-2)",
                  color:
                    entry.level === "success"
                      ? "var(--dt-accent-success)"
                      : entry.level === "error"
                        ? "var(--dt-accent-error)"
                        : entry.level === "warn"
                          ? "var(--dt-accent-warning)"
                          : "var(--dt-text-tertiary)",
                }}
              >
                <span style={{ color: "var(--dt-text-tertiary)", flexShrink: 0 }}>{entry.time}</span>
                <span style={{ wordBreak: "break-word" }}>{entry.message}</span>
              </div>
            ))}
          </div>
        </details>
      )}

      <style>{`
        @keyframes dt-mcp-spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
        .dt-mcp-scroll { overscroll-behavior: contain; }
        .dt-mcp-root input:focus-visible,
        .dt-mcp-root textarea:focus-visible,
        .dt-mcp-root select:focus-visible,
        .dt-mcp-root button:focus-visible,
        .dt-mcp-root summary:focus-visible {
          outline: 2px solid var(--dt-accent-primary) !important;
          outline-offset: 2px;
        }
        @media (prefers-reduced-motion: reduce) {
          .dt-mcp-root [style*="animation"] { animation: none !important; }
        }
      `}</style>
    </div>
  );
}

export { McpClientTool };

registerDevTool({
  author: "System",
  categoryId: ToolCategories.NETWORK,
  description:
    "Connect to a Model Context Protocol (MCP) server with URL and auth, list its tools, fill in arguments, and send tools/call requests. Supports Streamable HTTP and legacy SSE.",
  id: "mcp-client-tool",
  name: "MCP Client",
  tool: McpClientTool,
  supportsRealtime: false,
});
