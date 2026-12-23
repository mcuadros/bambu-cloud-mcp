#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, type IncomingMessage } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { FleetManager } from "./fleet-manager.js";
import { awaitStartup, waitForStartupBeforeTools } from "./startup.js";
import { ConfigReadError, loadConfig } from "./config.js";
import { registerManagementTools } from "./tools/management.js";
import { registerStatusTools } from "./tools/status.js";
import { registerPrintControlTools } from "./tools/print-control.js";
import { registerHardwareTools } from "./tools/hardware.js";
import { registerFileTools } from "./tools/files.js";
import { registerCameraTools } from "./tools/camera.js";
import { registerAmsTools } from "./tools/ams.js";
import { registerGcodeTools } from "./tools/gcode.js";
import { newCloudState, registerCloudTools } from "./tools/cloud.js";
import { registerPrintablesTools } from "./tools/printables.js";
import { connectProblem, validPrinters } from "./printer-entry.js";

const fleet = new FleetManager();

// Startup connections run in the background (main() only waits 8 s). A printer reached through
// Bambu Cloud can take 20-50 s on a cold agent, so a tool call that arrives before any printer is
// connected waits for startup (up to 60 s) instead of failing with "No printers connected".
let startup: Promise<void> | null = null;
const cloudState = newCloudState();

// One server per stdio session, or per HTTP request. Printers and tool state are shared by all of them.
function buildServer(): McpServer {
  const server = new McpServer({
    name: "bambu-cloud-mcp",
    version: "1.0.0",
  });
  waitForStartupBeforeTools(server, awaitStartup(() => fleet.getAllPrinters().length, () => startup));
  registerManagementTools(server, fleet);
  registerStatusTools(server, fleet);
  registerPrintControlTools(server, fleet);
  registerHardwareTools(server, fleet);
  registerFileTools(server, fleet);
  registerCameraTools(server, fleet);
  registerAmsTools(server, fleet);
  registerGcodeTools(server, fleet);
  registerCloudTools(server, fleet, undefined, undefined, undefined, undefined, undefined, cloudState);
  registerPrintablesTools(server);
  return server;
}

// Connect to all configured printers on startup
async function connectConfiguredPrinters(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    if (!(err instanceof ConfigReadError)) throw err;
    console.error(`printers.json could not be read: ${err.message}; starting with no printers. Fix or move the file.`);
    return;
  }
  if (config.printers.length === 0) {
    console.error(
      "No printers configured. Use the add_printer tool to add one.",
    );
    return;
  }

  console.error(`Found ${config.printers.length} configured printer(s).`);

  const results = await Promise.allSettled(
    validPrinters(config.printers).map(async (printer) => {
      try {
        const refused = await connectProblem(printer.host);
        if (refused) throw new Error(refused);
        const via = await fleet.connectPrinter(printer);
        console.error(via === "lan"
          ? `Connected to ${printer.name} (${printer.id}).`
          : `${printer.name} (${printer.id}) is not reachable on the LAN; using Bambu Cloud through the agent (reconnect_printer when back on the LAN).`);
      } catch (err: any) {
        console.error(
          `Failed to connect to ${printer.name} (${printer.id}): ${err.message}`,
        );
      }
    }),
  );

  const connected = results.filter((r) => r.status === "fulfilled").length;
  console.error(
    `${connected}/${config.printers.length} printer(s) connected.`,
  );
}

async function main(): Promise<void> {
  // Give configured printers a few seconds to connect before serving, so the first tool call
  // doesn't fail with "No printers connected"; slow or offline printers keep connecting afterwards.
  const connecting = connectConfiguredPrinters().catch((err) => {
    console.error("Printer connection error:", err.message);
  });
  startup = connecting.finally(() => { startup = null; });
  await Promise.race([connecting, new Promise((r) => setTimeout(r, 8000))]);

  if (process.env.MCP_TRANSPORT === "http") {
    serveHttp();
    return;
  }
  const transport = new StdioServerTransport();
  await buildServer().connect(transport);
  console.error("Bambu Cloud MCP server running on stdio.");
}

// Streamable HTTP, stateless: every POST gets a fresh server. Every request must carry
// "Authorization: Bearer $MCP_AUTH_TOKEN"; the server refuses to start without a token.
// Replace a request's Accept header in both of Node's views of it: the SDK's request adapter reads either.
function setAccept(req: IncomingMessage, value: string): void {
  req.headers.accept = value;
  const raw: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() !== "accept") raw.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
  }
  raw.push("Accept", value);
  req.rawHeaders.splice(0, req.rawHeaders.length, ...raw);
}

function serveHttp(): void {
  const token = process.env.MCP_AUTH_TOKEN || "";
  if (token.length < 32) {
    console.error("MCP_TRANSPORT=http needs MCP_AUTH_TOKEN (at least 32 characters).");
    process.exit(1);
  }
  const want = createHash("sha256").update(`Bearer ${token}`).digest();
  const host = process.env.MCP_HTTP_HOST || "127.0.0.1";
  const port = Number(process.env.MCP_HTTP_PORT || 8787);
  const mcpPath = process.env.MCP_HTTP_PATH || "/mcp";

  createServer(async (req, res) => {
    const started = Date.now();
    const accept = String(req.headers.accept ?? "");
    res.on("finish", () => {
      const agent = String(req.headers["user-agent"] ?? "-").slice(0, 80);
      console.error(`http ${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms accept=${JSON.stringify(accept)} agent=${JSON.stringify(agent)}`);
    });
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== mcpPath) {
      res.writeHead(404).end();
      return;
    }
    const got = createHash("sha256").update(String(req.headers.authorization ?? "")).digest();
    if (!timingSafeEqual(got, want)) {
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    // Some clients (Composio among them) accept only JSON, or send no Accept at all, and the SDK refuses
    // them with 406. Answer those with a plain JSON response instead of an event stream.
    const sse = accept.includes("text/event-stream");
    if (!sse || !accept.includes("application/json")) setAccept(req, "application/json, text/event-stream");
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: !sse });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err: any) {
      console.error("HTTP request failed:", err?.message ?? err);
      if (!res.headersSent) res.writeHead(500).end();
    }
  }).listen(port, host, () => {
    console.error(`Bambu Cloud MCP server running on http://${host}:${port}${mcpPath}.`);
  });
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
