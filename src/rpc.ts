import { readError } from "./read-state.js";
import { AbiCoder, ErrorDescription, Interface, InterfaceAbi } from "ethers";
import { IGRA_TIMEOUTS } from "./config.js";
import { RPC_URL } from "./contracts.js";
import { RpcFailure, httpStatusFailure } from "./igra-provider.js";
import { revertDataOf, revertName } from "./robinhood-codec.js";

let _reqId = 1;

/** Raw JSON-RPC call; a transport failure reads as its `RpcFailure` text, a non-2xx reply as `httpStatusFailure`. */
export async function rpcCall(method: string, params: unknown[]): Promise<unknown> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: _reqId++,
    method,
    params,
  });

  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(IGRA_TIMEOUTS.rpcMs),
  }).catch((error: unknown) => { throw transportError(error); });

  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(httpStatusFailure(res.status));
  }

  const json = (await res.json().catch((error: unknown) => { throw transportError(error); })) as {
    result?: unknown; error?: { message: string; data?: string; code?: number };
  };
  if (json.error) throw rpcError(json.error);
  return json.result;
}

/** A timeout, a body that is not JSON, or otherwise an unreachable endpoint; the raw error stays in `cause`. */
function transportError(error: unknown): Error {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return new Error(RpcFailure.Timeout, { cause: error });
  if (name === "SyntaxError") return new Error(RpcFailure.Failed, { cause: error });
  return new Error(RpcFailure.Unreachable, { cause: error });
}

/** Error for a JSON-RPC error reply; a revert reads "contract call reverted: <reason>" as `revertReason` words it. */
function rpcError(reply: { message: string; data?: string; code?: number }): Error & { data?: string; code?: number } {
  const revert = revertDataOf({ info: { error: reply } });
  const message = revert === null ? `RPC error: ${reply.message}` : `contract call reverted: ${revertReason(revert, reply.message)}`;
  return Object.assign(new Error(message), { data: reply.data, code: reply.code });
}

const BUILTIN_ERRORS = new Interface(["error Error(string)", "error Panic(uint256)"]);
const SELECTOR_LENGTH = 10; // "0x" and 4 bytes
const BARE_REVERT = "execution reverted";

/**
 * `Error("<string>")`, `Panic(0x<code>)`, a known error's name or `custom error 0x<selector>`; without a selector,
 * the node's message unless it is the bare "execution reverted", else "revert without data".
 */
function revertReason(data: string, nodeMessage: unknown): string {
  if (data.length < SELECTOR_LENGTH) {
    const message = typeof nodeMessage === "string" ? nodeMessage.trim() : "";
    return message === "" || message.toLowerCase() === BARE_REVERT ? revertName(data) : message;
  }
  return builtinRevert(data) ?? revertName(data);
}

/** The argument of an `Error(string)` or `Panic(uint256)` revert; null for other or undecodable data. */
function builtinRevert(data: string): string | null {
  let parsed: ErrorDescription | null;
  try {
    parsed = BUILTIN_ERRORS.parseError(data);
  } catch {
    return null; // undecodable arguments read as the selector
  }
  if (parsed?.name === "Error") return `Error(${JSON.stringify(String(parsed.args[0]))})`;
  if (parsed?.name === "Panic") return `Panic(0x${BigInt(parsed.args[0]).toString(16).padStart(2, "0")})`;
  return null;
}

/** eth_blockNumber → number */
export async function getBlockNumber(): Promise<number> {
  const hex = (await rpcCall("eth_blockNumber", [])) as string;
  return parseInt(hex, 16);
}

/** eth_call helper — returns raw hex result */
export async function ethCall(to: string, data: string): Promise<string> {
  return (await rpcCall("eth_call", [{ to, data }, "latest"])) as string;
}

/** Pad an address to 32-byte ABI word */
export function padAddress(addr: string): string {
  return "000000000000000000000000" + addr.replace(/^0x/, "").toLowerCase();
}

// Shared AbiCoder instance
const coder = AbiCoder.defaultAbiCoder();

/** Decode a single return value */
export function decode(types: string[], data: string): unknown[] {
  return coder.decode(types, data) as unknown[];
}

/** Call a view function using ethers Interface */
export async function callFunction(
  abi: InterfaceAbi,
  address: string,
  funcName: string,
  args: unknown[] = []
): Promise<unknown[]> {
  const iface = new Interface(abi);
  const encoded = iface.encodeFunctionData(funcName, args);
  const result = await ethCall(address, encoded);
  return iface.decodeFunctionResult(funcName, result) as unknown[];
}

export interface CallFailure { error: string; detail: string; data?: string; rpc: string }

/** Preserve read failures without misdiagnosing contract reverts as RPC outages. */
export async function safeCall<T>(fn: () => Promise<T>): Promise<T | CallFailure> {
  try {
    return await fn();
  } catch (err) {
    const { reason, data } = readError(err);
    return { error: "On-chain read failed", detail: reason, ...(data ? { data } : {}), rpc: RPC_URL };
  }
}
