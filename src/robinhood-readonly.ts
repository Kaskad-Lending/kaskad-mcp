import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { RobinhoodErrorCode, RobinhoodReadError } from "./robinhood-codec.js";
import { RobinhoodTool } from "./robinhood-config.js";
import { createRobinhoodReader, toReadError } from "./robinhood-read.js";
import type { RobinhoodReader } from "./robinhood-read.js";

type ToolArguments = Record<string, unknown>;
type ToolHandler = (reader: RobinhoodReader, args: ToolArguments) => unknown;

const SERVER_INFO = { name: "kaskad-robinhood-readonly-mcp", version: "0.1.0" };
const TOOL_NAMES = Object.values(RobinhoodTool);

const TOOL_DEFINITIONS: Record<RobinhoodTool, Omit<Tool, "name">> = {
  [RobinhoodTool.GetProtocolInfo]: {
    description:
      "Static metadata of the read-only Kaskad MCP for Robinhood Chain: network, contract addresses, tool list and limitations.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  [RobinhoodTool.GetMarkets]: {
    description:
      "Every Kaskad reserve on Robinhood Chain at one block: supply/borrow APR and APY, totals, available liquidity, utilization, caps and risk parameters. USD fields are null for a reserve whose price the on-chain oracle does not accept.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
  [RobinhoodTool.GetPosition]: {
    description:
      "Supplied and borrowed balances of a wallet on Kaskad (Robinhood Chain) at one block, with account health as the pool computes it. accountRisk is null, with a reason, when the pool cannot value the account.",
    inputSchema: {
      type: "object",
      properties: { address: { type: "string", description: "EVM wallet address (0x + 40 hex characters)" } },
      required: ["address"],
    },
  },
  [RobinhoodTool.GetProtocolModes]: {
    description:
      "Risk configuration of every Kaskad reserve on Robinhood Chain: LTV, liquidation threshold and bonus, reserve factor, supply/borrow caps, isolation and siloed flags, borrowability, and the price-oracle sentinel state.",
    inputSchema: { type: "object", properties: {}, required: [] },
  },
};

const TOOLS: Tool[] = TOOL_NAMES.map((name) => ({ name, ...TOOL_DEFINITIONS[name] }));

function requireAddress(args: ToolArguments): string {
  if (typeof args.address !== "string") {
    throw new RobinhoodReadError(RobinhoodErrorCode.InvalidAddress, "Missing required parameter: address");
  }
  return args.address;
}

const HANDLERS: Record<RobinhoodTool, ToolHandler> = {
  [RobinhoodTool.GetProtocolInfo]: (reader) => reader.getProtocolInfo(),
  [RobinhoodTool.GetMarkets]: (reader) => reader.getMarkets(),
  [RobinhoodTool.GetPosition]: (reader, args) => reader.getPosition(requireAddress(args)),
  [RobinhoodTool.GetProtocolModes]: (reader) => reader.getProtocolModes(),
};

async function callTool(reader: RobinhoodReader, name: string, args: ToolArguments): Promise<CallToolResult> {
  try {
    const tool = TOOL_NAMES.find((candidate) => candidate === name);
    if (tool === undefined) {
      throw new RobinhoodReadError(RobinhoodErrorCode.UnknownTool, `Unknown tool: ${name}`);
    }
    const result = await HANDLERS[tool](reader, args);
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (error) {
    const failure = toReadError(error);
    // The raw cause may quote a remote endpoint, so it goes to stderr only.
    if (failure.cause !== undefined) console.error(`[robinhood-readonly] ${failure.code}:`, failure.cause);
    return {
      content: [{ type: "text", text: JSON.stringify({ error: failure.message, code: failure.code }) }],
      isError: true,
    };
  }
}

/** MCP server exposing only the read tools of `reader`. */
export function createRobinhoodServer(reader: RobinhoodReader = createRobinhoodReader()): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(reader, request.params.name, request.params.arguments ?? {})
  );
  return server;
}

async function main(): Promise<void> {
  await createRobinhoodServer().connect(new StdioServerTransport());
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
