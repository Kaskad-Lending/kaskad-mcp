import { getAddress, isError } from "ethers";
import type { Interface } from "ethers";
import { CHAIN_ID, IGRA_TIMEOUTS, RPC_URL } from "./config.js";
import type { IgraEndpoints, IgraTimeouts } from "./config.js";
import { RobinhoodReadError, revertDataOf, revertName, withDeadline } from "./robinhood-codec.js";
import { ReadOnlyJsonRpcProvider, ReadRpcMethod } from "./robinhood-config.js";

const CHAIN_ID_HEX = /^0x[0-9a-fA-F]{1,16}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const MAX_ERROR_LENGTH = 160;
// Node socket and DNS failures, which ethers passes through unwrapped.
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

// ethers' `operation` of the error for a reply body that is not JSON.
const NOT_JSON_OPERATION = "bodyJson";

/** Transport failure text of every Igra read path; the raw error stays in `cause`. */
export enum RpcFailure {
  Timeout = "RPC request timeout",
  Unreachable = "RPC unreachable",
  Failed = "RPC request failed",
  Cancelled = "RPC request cancelled",
}

/** `RpcFailure.Failed` with the HTTP status of a non-2xx reply; the response body is left out. */
export function httpStatusFailure(status: number): string {
  return `${RpcFailure.Failed}: HTTP ${status}`;
}

export interface IgraReadOptions {
  readonly endpoints?: IgraEndpoints;
  readonly timeouts?: IgraTimeouts;
}

/** Failure with a short message that carries no calldata, signature or remote text; the raw cause stays in `cause`. */
export class IgraPriceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message.slice(0, MAX_ERROR_LENGTH), options);
    this.name = "IgraPriceError";
  }
}

/** Every eth_call of one read is sent at `blockTag`. */
export interface IgraPin {
  readonly provider: ReadOnlyJsonRpcProvider;
  readonly blockTag: number;
}

/** Read-only provider locked to the configured chain id, with a timeout on every request. */
export function createIgraProvider(
  rpcUrl: string = RPC_URL,
  timeoutMs: number = IGRA_TIMEOUTS.rpcMs
): ReadOnlyJsonRpcProvider {
  return new ReadOnlyJsonRpcProvider(rpcUrl, timeoutMs, BigInt(CHAIN_ID));
}

function nodeErrorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
}

/** Short category text for any failure of an Igra read. */
export function igraErrorText(error: unknown): string {
  if (error instanceof IgraPriceError || error instanceof RobinhoodReadError) return error.message;
  const revert = revertDataOf(error);
  if (revert !== null) return `contract call reverted: ${revertName(revert)}`;
  if (isError(error, "TIMEOUT")) return RpcFailure.Timeout;
  if (isError(error, "BAD_DATA") || isError(error, "BUFFER_OVERRUN")) return "contract returned undecodable data";
  if (isError(error, "CALL_EXCEPTION")) return "contract call failed";
  if (isError(error, "NETWORK_ERROR")) return RpcFailure.Unreachable;
  if (isError(error, "SERVER_ERROR")) {
    const status = error.response?.statusCode;
    return status === undefined ? RpcFailure.Failed : httpStatusFailure(status);
  }
  if (isError(error, "UNKNOWN_ERROR")) return RpcFailure.Failed;
  if (isError(error, "UNSUPPORTED_OPERATION")) return error.operation === NOT_JSON_OPERATION ? RpcFailure.Failed : RpcFailure.Cancelled;
  const code = nodeErrorCode(error);
  if (typeof code === "string" && UNREACHABLE_CODES.has(code)) return RpcFailure.Unreachable;
  return "signed price read failed";
}

export function toIgraError(error: unknown): IgraPriceError {
  return error instanceof IgraPriceError ? error : new IgraPriceError(igraErrorText(error), { cause: error });
}

/** Rejects with a "timeout" IgraPriceError when `work` has not settled within `ms`. */
export function withIgraDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return withDeadline(work, ms, () => new IgraPriceError("signed price read timeout"));
}

function checkChainId(raw: unknown): void {
  if (typeof raw !== "string" || !CHAIN_ID_HEX.test(raw)) throw new IgraPriceError("RPC returned a malformed chain id");
  const reported = BigInt(raw);
  if (reported !== BigInt(CHAIN_ID)) {
    throw new IgraPriceError(`RPC chain id mismatch: expected ${CHAIN_ID}, received ${reported}`);
  }
}

/** One explicit eth_chainId, compared with the configured chain id. */
export async function assertIgraChain(provider: ReadOnlyJsonRpcProvider): Promise<void> {
  checkChainId(await provider.send(ReadRpcMethod.ChainId, []));
}

/** Verifies the chain id and pins the latest block; one eth_chainId and one eth_blockNumber. */
export async function pinIgraBlock(provider: ReadOnlyJsonRpcProvider): Promise<IgraPin> {
  const [rawChainId, blockTag] = await Promise.all([
    provider.send(ReadRpcMethod.ChainId, []) as Promise<unknown>,
    provider.getBlockNumber(),
  ]);
  checkChainId(rawChainId);
  return { provider, blockTag };
}

export function callAt(pin: IgraPin, to: string, data: string): Promise<string> {
  return pin.provider.call({ to, data, blockTag: pin.blockTag });
}

/** First output of view function `name` of `to`, read at the pinned block. */
export async function readAt(
  pin: IgraPin,
  to: string,
  iface: Interface,
  name: string,
  args: readonly unknown[] = []
): Promise<unknown> {
  const data = await callAt(pin, to, iface.encodeFunctionData(name, args));
  const first: unknown = iface.decodeFunctionResult(name, data)[0];
  return first;
}

export function sameAddress(value: unknown, expected: string): boolean {
  return typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
}

/** Checksummed address; null for anything but 0x + 40 hex with a valid or absent checksum. */
export function checksumAddress(value: unknown): string | null {
  if (typeof value !== "string" || !EVM_ADDRESS.test(value)) return null;
  try {
    return getAddress(value);
  } catch {
    // mixed-case input with a wrong checksum
    return null;
  }
}
