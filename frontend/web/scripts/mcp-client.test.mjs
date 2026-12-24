import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import {
  McpClient,
  McpError,
  McpSessionExpiredError,
  SseEventParser,
  buildAuthHeaders,
  normalizeMcpUrl,
  parseHeadersJson,
  parseSseText,
  redactMcpUrl,
  validateHeadersRecord,
} from "../src/app/core/mcpClient.ts";
import {
  buildArgumentsFromForm,
  enumToken,
  formValuesFromArguments,
  getSchemaFields,
  initialFormValues,
  parseArgumentsJson,
} from "../src/app/core/mcpSchema.ts";

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sendSseResponse(res, messages, headers = {}) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    ...headers,
  });
  for (const message of messages) {
    res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
  }
  res.end();
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ECHO_TOOL = {
  name: "echo",
  title: "Echo",
  description: "Echo text back",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string", description: "Text to echo" } },
    required: ["text"],
  },
  annotations: { readOnlyHint: true },
};

const ADD_TOOL = {
  name: "add",
  description: "Add two numbers",
  inputSchema: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  },
};

const MOCK_TOOLS_PAGE_1 = [
  ECHO_TOOL,
  ADD_TOOL,
  { name: "sse", description: "Responds over SSE" },
  { name: "fail", description: "Returns isError" },
  { name: "rpcError", description: "Returns a JSON-RPC error" },
  { name: "slow", description: "Sleeps" },
  { name: "expired", description: "Returns 404" },
];
const MOCK_TOOLS_PAGE_2 = [{ name: "paged_tool", description: "Second page tool" }];

async function startStreamableMock(config = {}) {
  const expectedHeaders = config.expectedHeaders ?? {
    authorization: "Bearer secret",
    "x-custom": "yes",
  };
  const state = {
    requests: [],
    deletes: [],
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const path = url.pathname;

      if (req.method === "DELETE" && (path === "/mcp" || path === "/mcp-init-sse")) {
        state.deletes.push({ headers: req.headers });
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== "POST" || (path !== "/mcp" && path !== "/mcp-init-sse")) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      for (const [name, value] of Object.entries(expectedHeaders)) {
        if (req.headers[name] !== value) {
          sendJson(res, name === "authorization" ? 401 : 400, {
            error: {
              message:
                name === "authorization"
                  ? "Missing or invalid token"
                  : `Missing or invalid header ${name}`,
            },
          });
          return;
        }
      }

      const rawBody = await readBody(req);
      let body;
      try {
        body = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { error: { message: "Invalid JSON" } });
        return;
      }
      state.requests.push({ method: req.method, path, headers: req.headers, body });

      const isInitialize = body.method === "initialize";
      const initOverSse = path === "/mcp-init-sse" && isInitialize;

      if (!isInitialize) {
        if (req.headers["mcp-session-id"] !== "sess-123") {
          sendJson(res, 404, { error: { message: "Session not found" } });
          return;
        }
        if (req.headers["mcp-protocol-version"] !== "2025-06-18") {
          sendJson(res, 400, { error: { message: "Missing protocol version header" } });
          return;
        }
      }

      if (isInitialize) {
        const result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "Mock MCP Server", version: "1.2.3" },
          instructions: "Use these tools for testing.",
        };
        if (initOverSse) {
          sendSseResponse(
            res,
            [{ jsonrpc: "2.0", id: body.id, result }],
            { "mcp-session-id": "sess-123" },
          );
        } else {
          sendJson(
            res,
            200,
            { jsonrpc: "2.0", id: body.id, result },
            { "mcp-session-id": "sess-123" },
          );
        }
        return;
      }

      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }

      if (body.method === "tools/list") {
        const cursor = body.params?.cursor;
        const result =
          cursor === "page2"
            ? { tools: MOCK_TOOLS_PAGE_2 }
            : { tools: MOCK_TOOLS_PAGE_1, nextCursor: "page2" };
        sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result });
        return;
      }

      if (body.method === "tools/call") {
        const name = body.params?.name;
        const args = body.params?.arguments ?? {};
        if (name === "echo") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `echo:${args.text}` }],
              structuredContent: { echoed: args.text },
            },
          });
          return;
        }
        if (name === "add") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: String(Number(args.a) + Number(args.b)) }] },
          });
          return;
        }
        if (name === "sse") {
          sendSseResponse(res, [
            {
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "from sse" }] },
            },
          ]);
          return;
        }
        if (name === "fail") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "tool failed" }], isError: true },
          });
          return;
        }
        if (name === "rpcError") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32602, message: "Invalid params" },
          });
          return;
        }
        if (name === "slow") {
          await delay(400);
          if (!res.destroyed && !res.writableEnded) {
            sendJson(res, 200, {
              jsonrpc: "2.0",
              id: body.id,
              result: { content: [{ type: "text", text: "slow done" }] },
            });
          }
          return;
        }
        if (name === "expired") {
          sendJson(res, 404, { error: { message: "Session not found" } });
          return;
        }
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "Unknown tool" },
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32601, message: `Unknown method ${body.method}` },
      });
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: { message: String(error) } });
      else res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    initSseUrl: `http://127.0.0.1:${port}/mcp-init-sse`,
    state,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function startLegacyMock() {
  const state = { requests: [], clients: new Set() };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.headers.authorization !== "Bearer legacy-secret") {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/sse") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        res.write("event: endpoint\ndata: /messages?sessionId=legacy-1\n\n");
        state.clients.add(res);
        res.on("close", () => state.clients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/sse") {
        res.writeHead(405, { "content-type": "application/json", allow: "GET" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/messages") {
        const body = JSON.parse(await readBody(req));
        state.requests.push({ url: req.url, headers: req.headers, body });
        res.writeHead(202);
        res.end();
        if (body.id === undefined) return;
        let result;
        if (body.method === "initialize") {
          result = {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "Legacy Mock", version: "0.1.0" },
          };
        } else if (body.method === "tools/list") {
          result = {
            tools: [
              {
                name: "legacy_echo",
                description: "Echo over legacy SSE",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                  required: ["text"],
                },
              },
            ],
          };
        } else if (body.method === "tools/call") {
          result = {
            content: [{ type: "text", text: `legacy:${body.params.arguments.text}` }],
          };
        } else {
          result = null;
        }
        const payload =
          result === null
            ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }
            : { jsonrpc: "2.0", id: body.id, result };
        setTimeout(() => {
          for (const client of state.clients) {
            if (!client.writableEnded) {
              client.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
            }
          }
        }, 5);
        return;
      }
      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: String(error) });
      else res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/sse`,
    state,
    close: () =>
      new Promise((resolve) => {
        for (const client of state.clients) client.end();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function startRawMock(handler) {
  const server = http.createServer(async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: String(error) });
      else res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

async function startLegacyHangMock(mode) {
  let markSeen;
  const seen = new Promise((resolve) => {
    markSeen = resolve;
  });
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.method === "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }
    if (req.method === "GET") {
      sockets.add(res);
      res.on("close", () => sockets.delete(res));
      markSeen();
      if (mode === "headers") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.flushHeaders();
      }
      // "hang" mode intentionally never sends headers; "headers" never sends
      // the endpoint event.
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/sse`,
    seen,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe("MCP protocol helpers", () => {
  test("redactMcpUrl hides token-like query parameters", () => {
    assert.equal(
      redactMcpUrl("https://example.com/mcp?api_key=abc&mode=full&token=123&X-Sig=xyz"),
      "https://example.com/mcp?api_key=REDACTED&mode=full&token=REDACTED&X-Sig=REDACTED",
    );
    assert.equal(redactMcpUrl("https://example.com/mcp"), "https://example.com/mcp");
  });

  test("normalizeMcpUrl validates and normalizes URLs", () => {
    assert.equal(normalizeMcpUrl(" https://example.com/mcp#frag "), "https://example.com/mcp");
    assert.equal(normalizeMcpUrl("http://localhost:3000/mcp"), "http://localhost:3000/mcp");
    assert.throws(() => normalizeMcpUrl(""), /Enter the MCP server URL/);
    assert.throws(() => normalizeMcpUrl("not a url"), /valid URL/);
    assert.throws(() => normalizeMcpUrl("ftp://example.com/mcp"), /Only http:\/\/ and https:\/\//);
    assert.throws(() => normalizeMcpUrl("javascript:alert(1)"), /Only http:\/\/ and https:\/\//);
    assert.throws(() => normalizeMcpUrl("https://user:pass@example.com/mcp"), /Basic auth fields/);
  });

  test("buildAuthHeaders supports all auth modes and validates required fields", () => {
    assert.deepEqual(buildAuthHeaders(undefined), {});
    assert.deepEqual(buildAuthHeaders({ type: "none" }), {});
    assert.deepEqual(buildAuthHeaders({ type: "bearer", token: " abc " }), {
      Authorization: "Bearer abc",
    });
    assert.deepEqual(
      buildAuthHeaders({ type: "apiKey", headerName: "X-API-Key", apiKey: "k-123" }),
      { "X-API-Key": "k-123" },
    );
    assert.equal(
      buildAuthHeaders({ type: "basic", username: "alice", password: "s3cret" }).Authorization,
      `Basic ${Buffer.from("alice:s3cret").toString("base64")}`,
    );
    assert.equal(
      buildAuthHeaders({ type: "basic", username: "üser", password: "päss" }).Authorization,
      `Basic ${Buffer.from("üser:päss", "utf8").toString("base64")}`,
    );
    assert.throws(() => buildAuthHeaders({ type: "bearer", token: "  " }), /bearer token/);
    assert.throws(
      () => buildAuthHeaders({ type: "apiKey", headerName: "", apiKey: "x" }),
      /header name/,
    );
    assert.throws(
      () => buildAuthHeaders({ type: "apiKey", headerName: "X-Key", apiKey: " " }),
      /API key/,
    );
    assert.throws(
      () => buildAuthHeaders({ type: "basic", username: "", password: "x" }),
      /username/,
    );
  });

  test("header validation and JSON parsing", () => {
    assert.deepEqual(validateHeadersRecord({ "X-A": "1", "X-B": "two" }), {
      "X-A": "1",
      "X-B": "two",
    });
    assert.throws(() => validateHeadersRecord([]), /JSON object/);
    assert.throws(() => validateHeadersRecord({ "X-A": 2 }), /string value/);
    assert.throws(() => validateHeadersRecord({ "Bad Header": "x" }), /Invalid header/);
    assert.deepEqual(parseHeadersJson("  "), {});
    assert.deepEqual(parseHeadersJson('{"X-Org":"acme"}'), { "X-Org": "acme" });
    assert.throws(() => parseHeadersJson("{bad"), /valid JSON/);
    assert.throws(() => parseHeadersJson("[1,2]"), /JSON object/);
  });

  test("SSE parser handles chunk boundaries, CRLF, comments and multi-line data", () => {
    const parser = new SseEventParser();
    const events = [];
    events.push(...parser.feed(": keep-alive\r\nevent: endpoint\r\ndata: /messages?"));
    events.push(...parser.feed("id=1\r\n\r\nevent: message\ndata: line1\ndata: line2\n\n"));
    events.push(...parser.feed("data: tail"));
    events.push(...parser.end());
    assert.equal(events.length, 3);
    assert.equal(events[0].event, "endpoint");
    assert.equal(events[0].data, "/messages?id=1");
    assert.equal(events[1].event, "message");
    assert.equal(events[1].data, "line1\nline2");
    assert.equal(events[2].data, "tail");
    assert.equal(parseSseText("event: endpoint\ndata: /x\n\n").length, 1);
  });

  test("SSE parser keeps a multi-line event together when CRLF splits across chunks", () => {
    const parser = new SseEventParser();
    const events = [];
    // A CR at the end of chunk 1 and LF at the start of chunk 2 is one CRLF,
    // not an event boundary between the two data lines.
    events.push(...parser.feed("event: message\r\ndata: a\r"));
    events.push(...parser.feed("\ndata: b\r\n\r\n"));
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "message");
    assert.equal(events[0].data, "a\nb");

    const loneCr = new SseEventParser();
    const crEvents = [];
    crEvents.push(...loneCr.feed("data: x\r"));
    crEvents.push(...loneCr.feed("\rdata: y\r\r"));
    crEvents.push(...loneCr.end());
    assert.deepEqual(
      crEvents.map((event) => event.data),
      ["x", "y"],
    );
  });

  test("schema helpers generate fields, defaults and validated arguments", () => {
    const schema = {
      type: "object",
      required: ["query", "limit", "mode"],
      properties: {
        query: { type: "string", description: "Search text" },
        limit: { type: "integer", default: 10 },
        mode: { type: "string", enum: ["fast", "slow"], default: "fast" },
        enabled: { type: "boolean", default: true },
        tags: { type: "array", items: { type: "string" } },
        options: { type: "object" },
        anything: {},
      },
    };
    const fields = getSchemaFields(schema);
    assert.equal(fields.length, 7);
    assert.equal(fields[0].required, true);
    assert.equal(fields[1].type, "integer");
    assert.equal(fields[2].type, "enum");
    assert.deepEqual(fields[2].enumValues, ["fast", "slow"]);
    assert.equal(fields[4].type, "array");
    assert.equal(fields[5].type, "object");
    assert.equal(fields[6].type, "unknown");
    assert.deepEqual(getSchemaFields(null), []);

    const values = initialFormValues(fields);
    assert.equal(values.limit, "10");
    assert.equal(values.mode, '"fast"');
    assert.equal(values.enabled, "true");
    assert.equal(values.query, "");

    // Required fields missing -> error naming the field.
    const missing = buildArgumentsFromForm(fields, values);
    assert.match(missing.error ?? "", /"query" is required/);

    values.query = "hello";
    values.tags = '["a","b"]';
    values.options = '{"k":1}';
    const built = buildArgumentsFromForm(fields, values);
    assert.equal(built.error, null);
    assert.deepEqual(built.args, {
      query: "hello",
      limit: 10,
      mode: "fast",
      enabled: true,
      tags: ["a", "b"],
      options: { k: 1 },
    });

    const invalidNumber = buildArgumentsFromForm(fields, { ...values, limit: "1.5" });
    assert.match(invalidNumber.error ?? "", /integer/);
    const invalidArray = buildArgumentsFromForm(fields, { ...values, tags: '{"a":1}' });
    assert.match(invalidArray.error ?? "", /JSON array/);
    const invalidJson = buildArgumentsFromForm(fields, { ...values, options: "{oops" });
    assert.match(invalidJson.error ?? "", /valid JSON/);
    const invalidBool = buildArgumentsFromForm(fields, { ...values, enabled: "" });
    assert.equal(invalidBool.error, null);
    assert.equal("enabled" in invalidBool.args, false);

    const split = formValuesFromArguments(fields, {
      query: "x",
      limit: 3,
      mode: "slow",
      extra_key: "kept",
    });
    assert.equal(split.values.query, "x");
    assert.equal(split.values.limit, "3");
    assert.equal(split.values.mode, '"slow"');
    assert.deepEqual(split.extraArgs, { extra_key: "kept" });

    assert.deepEqual(parseArgumentsJson(""), {});
    assert.deepEqual(parseArgumentsJson('{"a":1}'), { a: 1 });
    assert.throws(() => parseArgumentsJson("{bad"), /valid JSON/);
    assert.throws(() => parseArgumentsJson("[]"), /JSON object/);
    assert.throws(() => parseArgumentsJson("null"), /JSON object/);
    assert.notEqual(enumToken("1"), enumToken(1));
    assert.equal(enumToken("x"), '"x"');
  });
});

describe("MCP client over Streamable HTTP", () => {
  let mock;
  const clients = [];

  after(async () => {
    for (const client of clients) await client.close().catch(() => undefined);
    await mock?.close();
  });

  function createClient(overrides = {}) {
    const client = new McpClient({
      url: mock.url,
      auth: { type: "bearer", token: "secret" },
      extraHeaders: { "X-Custom": "yes" },
      timeoutMs: 3000,
      ...overrides,
    });
    clients.push(client);
    return client;
  }

  test("connects, lists paginated tools, and calls tools with JSON or SSE responses", async () => {
    mock = await startStreamableMock();
    const client = createClient();
    const init = await client.connect();
    assert.equal(init.serverInfo.name, "Mock MCP Server");
    assert.equal(client.transport, "streamable-http");
    assert.equal(client.protocolVersion, "2025-06-18");
    assert.equal(client.session, "sess-123");
    assert.equal(client.isConnected, true);

    const initRequest = mock.state.requests.find((r) => r.body.method === "initialize");
    assert.ok(initRequest);
    assert.equal(initRequest.headers.authorization, "Bearer secret");
    assert.equal(initRequest.headers["x-custom"], "yes");
    assert.match(initRequest.headers.accept, /application\/json/);
    assert.match(initRequest.headers.accept, /text\/event-stream/);
    assert.equal(initRequest.body.params.clientInfo.name, "DevTools MCP Client");
    assert.equal(initRequest.body.params.protocolVersion, "2025-06-18");

    const initializedRequest = mock.state.requests.find(
      (r) => r.body.method === "notifications/initialized",
    );
    assert.ok(initializedRequest);
    assert.equal(initializedRequest.headers["mcp-session-id"], "sess-123");
    assert.equal(initializedRequest.headers["mcp-protocol-version"], "2025-06-18");

    const tools = await client.listTools();
    assert.equal(tools.length, 8);
    assert.deepEqual(
      tools.map((t) => t.name),
      [...MOCK_TOOLS_PAGE_1, ...MOCK_TOOLS_PAGE_2].map((t) => t.name),
    );
    const listRequests = mock.state.requests.filter((r) => r.body.method === "tools/list");
    assert.equal(listRequests.length, 2);
    assert.equal(listRequests[0].body.params, undefined);
    assert.deepEqual(listRequests[1].body.params, { cursor: "page2" });
    assert.equal(listRequests[0].headers["mcp-session-id"], "sess-123");

    const echo = await client.callTool("echo", { text: "hello" });
    assert.equal(echo.result.isError, undefined);
    assert.deepEqual(echo.result.content, [{ type: "text", text: "echo:hello" }]);
    assert.deepEqual(echo.result.structuredContent, { echoed: "hello" });
    assert.equal(echo.httpStatus, 200);
    assert.equal(echo.transport, "streamable-http");
    assert.ok(echo.latencyMs >= 0);
    const echoRequest = mock.state.requests.find(
      (request) => request.body.method === "tools/call" && request.body.params?.name === "echo",
    );
    assert.ok(echoRequest);
    assert.equal(echo.raw.id, echoRequest.body.id);

    const sum = await client.callTool("add", { a: 2, b: 5 });
    assert.deepEqual(sum.result.content, [{ type: "text", text: "7" }]);

    const sse = await client.callTool("sse", {});
    assert.deepEqual(sse.result.content, [{ type: "text", text: "from sse" }]);

    const failed = await client.callTool("fail", {});
    assert.equal(failed.result.isError, true);
    assert.deepEqual(failed.result.content, [{ type: "text", text: "tool failed" }]);

    await assert.rejects(
      () => client.callTool("rpcError", {}),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, -32602);
        assert.match(error.message, /Invalid params/);
        return true;
      },
    );

    await assert.rejects(
      () => client.callTool("expired", {}),
      (error) => {
        assert.ok(error instanceof McpSessionExpiredError);
        assert.equal(error.status, 404);
        assert.equal(error.code, "SESSION_EXPIRED");
        return true;
      },
    );

    await client.close();
    assert.equal(client.isConnected, false);
    assert.equal(mock.state.deletes.length, 1);
    assert.equal(mock.state.deletes[0].headers["mcp-session-id"], "sess-123");
  });

  test("handles initialize responses delivered over SSE", async () => {
    const client = createClient({ url: mock.initSseUrl });
    const init = await client.connect();
    assert.equal(init.protocolVersion, "2025-06-18");
    assert.equal(client.session, "sess-123");
    const tools = await client.listTools();
    assert.equal(tools.length, 8);
    await client.close();
  });

  test("surfaces authentication failures without falling back", async () => {
    const client = createClient({ auth: { type: "bearer", token: "wrong" } });
    await assert.rejects(
      () => client.connect(),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.status, 401);
        assert.match(error.message, /Authentication failed/);
        assert.match(error.message, /Missing or invalid token/);
        return true;
      },
    );
  });

  test("times out slow requests with a TIMEOUT code", async () => {
    const client = createClient({ timeoutMs: 80 });
    await client.connect();
    await assert.rejects(
      () => client.callTool("slow", {}),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "TIMEOUT");
        assert.match(error.message, /timed out/);
        return true;
      },
    );
  });

  test("cancels in-flight requests with an ABORTED code", async () => {
    const client = createClient({ timeoutMs: 5000 });
    await client.connect();
    const pending = client.callTool("slow", {});
    await delay(30);
    client.abortActive();
    await assert.rejects(
      () => pending,
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "ABORTED");
        assert.match(error.message, /cancelled/i);
        return true;
      },
    );
  });

  test("reports network failures with a helpful CORS/network message", async () => {
    const closedServer = http.createServer();
    await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    const { port } = closedServer.address();
    await new Promise((resolve) => closedServer.close(resolve));
    const client = new McpClient({
      url: `http://127.0.0.1:${port}/mcp`,
      auth: { type: "none" },
      timeoutMs: 1000,
    });
    await assert.rejects(
      () => client.connect(),
      (error) => {
        assert.ok(error instanceof McpError);
        assert.equal(error.code, "NETWORK");
        assert.match(error.message, /Network request failed/);
        assert.match(error.message, /CORS/);
        return true;
      },
    );
  });

  test("supports API key and Basic auth and lets extra headers override auth", async () => {
    const apiKeyMock = await startStreamableMock({
      expectedHeaders: { "x-api-key": "api-key-123", "x-custom": "yes" },
    });
    try {
      const client = new McpClient({
        url: apiKeyMock.url,
        auth: { type: "apiKey", headerName: "X-API-Key", apiKey: "api-key-123" },
        extraHeaders: { "X-Custom": "yes" },
        timeoutMs: 3000,
      });
      await client.connect();
      assert.equal(client.isConnected, true);
      await client.close();
    } finally {
      await apiKeyMock.close();
    }

    const basic = `Basic ${Buffer.from("alice:s3cret").toString("base64")}`;
    const basicMock = await startStreamableMock({
      expectedHeaders: { authorization: basic, "x-custom": "yes" },
    });
    try {
      const client = new McpClient({
        url: basicMock.url,
        auth: { type: "basic", username: "alice", password: "s3cret" },
        extraHeaders: { "X-Custom": "yes" },
        timeoutMs: 3000,
      });
      await client.connect();
      assert.equal(client.isConnected, true);
      await client.close();
    } finally {
      await basicMock.close();
    }

    const overrideMock = await startStreamableMock({
      expectedHeaders: { authorization: "Bearer override", "x-custom": "yes" },
    });
    try {
      const client = new McpClient({
        url: overrideMock.url,
        auth: { type: "bearer", token: "from-auth-field" },
        extraHeaders: { Authorization: "Bearer override", "X-Custom": "yes" },
        timeoutMs: 3000,
      });
      await client.connect();
      assert.equal(client.isConnected, true);
      await client.close();
    } finally {
      await overrideMock.close();
    }
  });

  test("rejects malformed tool responses, repeated cursors, and excessive pagination", async () => {
    let pageCount = 0;
    const rawServer = await startRawMock(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      const body = JSON.parse((await readBody(req)) || "{}");
      if (body.method === "initialize") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Raw" } },
        });
        return;
      }
      if (body.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "tools/list") {
        if (url.pathname === "/repeat-cursor") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [], nextCursor: "same" },
          });
          return;
        }
        if (url.pathname === "/too-many-pages") {
          pageCount += 1;
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [], nextCursor: `cursor-${pageCount}` },
          });
          return;
        }
        if (url.pathname === "/bad-list") {
          sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result: { tools: "nope" } });
          return;
        }
        if (url.pathname === "/batch") {
          sendJson(res, 200, [
            { jsonrpc: "2.0", method: "notifications/message", params: { message: "hi" } },
            { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "batched" }] } },
          ]);
          return;
        }
      }
      if (body.method === "tools/call") {
        if (url.pathname === "/bad-call") {
          sendJson(res, 200, { jsonrpc: "2.0", id: body.id, result: "not-an-object" });
          return;
        }
        if (url.pathname === "/sse-close") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end();
          return;
        }
      }
      sendJson(res, 200, { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Unknown" } });
    });

    async function open(path) {
      const client = new McpClient({
        url: `${rawServer.baseUrl}${path}`,
        timeoutMs: 3000,
      });
      await client.connect();
      return client;
    }

    try {
      const repeat = await open("/repeat-cursor");
      await assert.rejects(() => repeat.listTools(), /repeated pagination cursor/);
      await repeat.close();

      const tooMany = await open("/too-many-pages");
      await assert.rejects(() => tooMany.listTools(), /more than 100 pages/);
      await tooMany.close();

      const badList = await open("/bad-list");
      await assert.rejects(() => badList.listTools(), /invalid tools\/list response/);
      await badList.close();

      const badCall = await open("/bad-call");
      await assert.rejects(() => badCall.callTool("x", {}), /invalid tools\/call result/);
      await badCall.close();

      const sseClose = await open("/sse-close");
      await assert.rejects(
        () => sseClose.callTool("x", {}),
        /closed the SSE stream without returning a response/,
      );
      await sseClose.close();

      const batch = await open("/batch");
      assert.deepEqual(
        (await batch.listTools()).map((tool) => tool.name),
        ["batched"],
      );
      await batch.close();
    } finally {
      await rawServer.close();
    }
  });

  test("maps HTTP 403 and 429 responses to clear errors", async () => {
    const statusServer = await startRawMock(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      await readBody(req);
      const status = url.pathname === "/forbidden" ? 403 : 429;
      sendJson(res, status, { error: { message: "blocked by policy" } });
    });
    try {
      const forbidden = new McpClient({ url: `${statusServer.baseUrl}/forbidden`, timeoutMs: 1000 });
      await assert.rejects(
        () => forbidden.connect(),
        (error) => {
          assert.ok(error instanceof McpError);
          assert.equal(error.status, 403);
          assert.match(error.message, /Authentication failed \(HTTP 403\)/);
          return true;
        },
      );
      const limited = new McpClient({ url: `${statusServer.baseUrl}/limited`, timeoutMs: 1000 });
      await assert.rejects(
        () => limited.connect(),
        (error) => {
          assert.ok(error instanceof McpError);
          assert.equal(error.status, 429);
          assert.match(error.message, /rate limited/);
          return true;
        },
      );
    } finally {
      await statusServer.close();
    }
  });
});

describe("MCP client legacy SSE fallback", () => {
  let mock;
  let client;

  after(async () => {
    await client?.close().catch(() => undefined);
    await mock?.close();
  });

  test("falls back to legacy SSE when POST initialize returns 405", async () => {
    mock = await startLegacyMock();
    client = new McpClient({
      url: mock.url,
      auth: { type: "bearer", token: "legacy-secret" },
      timeoutMs: 2000,
    });
    const init = await client.connect();
    assert.equal(init.serverInfo.name, "Legacy Mock");
    assert.equal(client.transport, "sse");
    assert.equal(client.protocolVersion, "2024-11-05");
    assert.equal(client.session, undefined);

    const tools = await client.listTools();
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "legacy_echo");

    const result = await client.callTool("legacy_echo", { text: "hi" });
    assert.equal(result.transport, "sse");
    assert.deepEqual(result.result.content, [{ type: "text", text: "legacy:hi" }]);

    const methods = mock.state.requests.map((r) => r.body.method);
    assert.deepEqual(methods, [
      "initialize",
      "notifications/initialized",
      "tools/list",
      "tools/call",
    ]);
    assert.equal(mock.state.requests[0].headers.authorization, "Bearer legacy-secret");

    await client.close();
    assert.equal(client.isConnected, false);
  });

  for (const mode of ["hang", "headers"]) {
    test(`cancels legacy SSE handshake while ${mode === "hang" ? "waiting for headers" : "waiting for the endpoint event"}`, async () => {
      const hangMock = await startLegacyHangMock(mode);
      const hangClient = new McpClient({ url: hangMock.url, timeoutMs: 5000 });
      try {
        const pending = hangClient.connect();
        await hangMock.seen;
        hangClient.abortActive();
        await assert.rejects(
          () => pending,
          (error) => {
            assert.ok(error instanceof McpError);
            assert.equal(error.code, "ABORTED");
            assert.match(error.message, /cancelled/i);
            assert.doesNotMatch(error.message, /Could not connect/);
            return true;
          },
        );
      } finally {
        await hangClient.close().catch(() => undefined);
        await hangMock.close();
      }
    });
  }

  test("notifies when an established legacy SSE stream closes", async () => {
    let resolveLost;
    const lost = new Promise((resolve) => {
      resolveLost = resolve;
    });
    const lostClient = new McpClient({
      url: mock.url,
      auth: { type: "bearer", token: "legacy-secret" },
      timeoutMs: 2000,
      onConnectionLost: resolveLost,
    });
    try {
      await lostClient.connect();
      assert.equal(lostClient.isConnected, true);
      for (const streamResponse of mock.state.clients) streamResponse.end();
      const reason = await Promise.race([
        lost,
        delay(1000).then(() => {
          throw new Error("timed out waiting for onConnectionLost");
        }),
      ]);
      assert.match(String(reason), /closed/i);
      assert.equal(lostClient.isConnected, false);
    } finally {
      await lostClient.close().catch(() => undefined);
    }
  });

  test("rejects cross-origin legacy SSE endpoint URLs", async () => {
    const crossOriginMock = await startRawMock(async (req, res) => {
      if (req.method === "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: endpoint\ndata: https://evil.example/messages\n\n");
    });
    const crossClient = new McpClient({ url: crossOriginMock.url, timeoutMs: 2000 });
    try {
      await assert.rejects(
        () => crossClient.connect(),
        (error) => {
          assert.ok(error instanceof McpError);
          assert.match(error.message, /cross-origin endpoint/);
          return true;
        },
      );
    } finally {
      await crossClient.close().catch(() => undefined);
      await crossOriginMock.close();
    }
  });
});
