import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, Tool } from "@modelcontextprotocol/sdk/types.js";
import { getRobinhoodMarkets, getRobinhoodPosition, getRobinhoodProtocolInfo, getRobinhoodProtocolModes } from "./robinhood-read.js";
const TOOLS: Tool[] = [
  { name: "getProtocolInfo", description: "Read-only Robinhood Chain MCP metadata, verified addresses, supported assets, and limitations.", inputSchema: { type: "object", properties: {}, required: [] } },
  { name: "getMarkets", description: "Read live Robinhood Chain market rates, raw token liquidity, reserve configuration, and USD values only when the published oracle read succeeds.", inputSchema: { type: "object", properties: {}, required: [] } },
  { name: "getPosition", description: "Read raw supplied and borrowed token balances for a Robinhood Chain wallet. Health factor and USD values are withheld when oracle reads are unavailable.", inputSchema: { type: "object", properties: { address: { type: "string", description: "EVM wallet address" } }, required: ["address"] } },
  { name: "getProtocolModes", description: "Read live Robinhood reserve risk configuration: LTV, liquidation threshold, caps/modes, and borrowability.", inputSchema: { type: "object", properties: {}, required: [] } },
];
const server = new Server({ name: "kaskad-robinhood-readonly-mcp", version: "0.1.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (request) => { const args = request.params.arguments ?? {}; let result: unknown; switch (request.params.name) { case "getProtocolInfo": result = getRobinhoodProtocolInfo(); break; case "getMarkets": result = await getRobinhoodMarkets(); break; case "getPosition": result = await getRobinhoodPosition(String(args.address ?? "")); break; case "getProtocolModes": result = await getRobinhoodProtocolModes(); break; default: result = { error: "Tool is not exposed by the Robinhood read-only MCP." }; } return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] }; });
async function main() {
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
