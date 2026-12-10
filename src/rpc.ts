import { readError } from "./read-state.js";
import { AbiCoder, Interface, InterfaceAbi } from "ethers";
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

/** Error for a JSON-RPC error reply; a revert reads "contract call reverted: <error name or selector>". */
function rpcError(reply: { message: string; data?: string; code?: number }): Error & { data?: string; code?: number } {
  const revert = revertDataOf({ info: { error: reply } });
  const message = revert === null ? `RPC error: ${reply.message}` : `contract call reverted: ${revertName(revert)}`;
  return Object.assign(new Error(message), { data: reply.data, code: reply.code });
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
