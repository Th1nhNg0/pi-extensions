import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { asRecord } from "../shared/record-guards.ts";
import type {
	ClientOptions,
	CommandIncoming,
	SetActivity,
	Transport,
	TransportOptions,
} from "@xhayper/discord-rpc";

export interface DiscordPresenceTransport {
	isConnected(): boolean;
	connect(): Promise<void>;
	setActivity(activity: SetActivity): Promise<void>;
	clearActivity(): Promise<void>;
	close(): Promise<void>;
	onDisconnected?(handler: () => void): () => void;
}

export const TRANSPORT_ENV = "PI_DISCORD_TRANSPORT";
export const NPIPERELAY_ENV = "PI_DISCORD_NPIPERELAY";

export type DiscordTransportMode = "ipc" | "wsl-relay";

/** Detect WSL without treating ordinary Linux as a Windows host. */
export function isWslEnvironment(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	kernelRelease = os.release(),
): boolean {
	if (platform !== "linux") return false;
	const release = kernelRelease.toLowerCase();
	return Boolean(
		env.WSL_INTEROP ||
			env.WSL_DISTRO_NAME ||
			release.includes("microsoft") ||
			release.includes("wsl"),
	);
}

/** Resolve the RPC transport, allowing an explicit override for unusual setups. */
export function resolveDiscordTransportMode(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	kernelRelease = os.release(),
): DiscordTransportMode {
	const configured = env[TRANSPORT_ENV]?.trim().toLowerCase();
	if (configured === "ipc") return "ipc";
	if (
		configured === "wsl" ||
		configured === "wsl-relay" ||
		configured === "relay" ||
		configured === "npiperelay"
	)
		return "wsl-relay";
	return isWslEnvironment(env, platform, kernelRelease) ? "wsl-relay" : "ipc";
}

const DISCORD_PIPE_COUNT = 10;
/**
 * Starting a Windows program from WSL can take more than a second on a cold
 * start. A pipe that does not exist fails at once, so a longer wait only
 * applies to a relay that is actually starting.
 */
const RELAY_CONNECT_TIMEOUT_MS = 3_000;
const MAX_RELAY_PAYLOAD_BYTES = 16 * 1024 * 1024;

function isReadyRpcMessage(message: unknown): boolean {
	const record = asRecord(message);
	return record?.cmd === "DISPATCH" && record.evt === "READY";
}

function isMissingExecutableError(error: unknown): boolean {
	return asRecord(error)?.code === "ENOENT";
}

/**
 * Bridges Discord's Windows named pipe into WSL through npiperelay.exe.
 *
 * WSL cannot open \\.\\pipe\\discord-ipc-* directly. npiperelay is a small
 * Windows executable that copies the pipe bytes to stdin/stdout, so this
 * transport can keep the normal Discord IPC framing and authentication.
 */
export class WslDiscordIpcTransport extends EventEmitter {
	private readonly client: TransportOptions["client"];
	private readonly relayCommand = process.env[NPIPERELAY_ENV]?.trim() || "npiperelay.exe";
	private relay: ChildProcess | undefined;
	private incomingChunks: Buffer[] = [];
	private incomingBytes = 0;
	private connected = false;
	private closing = false;
	/** Set by close(): a transport is never reused, so a late connect is dropped. */
	private abandoned = false;

	private resetIncoming(): void {
		this.incomingChunks = [];
		this.incomingBytes = 0;
	}

	private readUInt32LE(offset: number): number {
		let currentOffset = offset;
		for (let i = 0; i < this.incomingChunks.length; i++) {
			const chunk = this.incomingChunks[i];
			if (currentOffset < chunk.length) {
				if (currentOffset + 4 <= chunk.length) {
					return chunk.readUInt32LE(currentOffset);
				}
				const temp = Buffer.allocUnsafe(4);
				let bytesCopied = 0;
				let chunkIdx = i;
				let localOffset = currentOffset;
				while (bytesCopied < 4 && chunkIdx < this.incomingChunks.length) {
					const cur = this.incomingChunks[chunkIdx];
					const available = cur.length - localOffset;
					const toCopy = Math.min(4 - bytesCopied, available);
					cur.copy(temp, bytesCopied, localOffset, localOffset + toCopy);
					bytesCopied += toCopy;
					localOffset = 0;
					chunkIdx++;
				}
				return temp.readUInt32LE(0);
			}
			currentOffset -= chunk.length;
		}
		return 0;
	}

	private consumeBytes(count: number): Buffer {
		if (count <= 0) return Buffer.alloc(0);
		this.incomingBytes = Math.max(0, this.incomingBytes - count);
		if (this.incomingChunks.length === 1) {
			const single = this.incomingChunks[0];
			if (single.length === count) {
				this.incomingChunks = [];
				return single;
			}
			const result = single.subarray(0, count);
			this.incomingChunks[0] = single.subarray(count);
			return result;
		}
		const result = Buffer.allocUnsafe(count);
		let copied = 0;
		while (copied < count && this.incomingChunks.length > 0) {
			const head = this.incomingChunks[0];
			const needed = count - copied;
			if (head.length <= needed) {
				head.copy(result, copied);
				copied += head.length;
				this.incomingChunks.shift();
			} else {
				head.copy(result, copied, 0, needed);
				this.incomingChunks[0] = head.subarray(needed);
				copied += needed;
			}
		}
		return result;
	}
	constructor(options: TransportOptions) {
		super();
		this.client = options.client;
	}

	get isConnected(): boolean {
		return this.connected;
	}

	/**
	 * The bundled RPC client gates `Client.isConnected` and the transport teardown
	 * inside `Client.destroy()` on `isOpen`. Without this getter every WSL relay is
	 * reported as disconnected and its npiperelay process survives the cleanup.
	 */
	get isOpen(): boolean {
		return this.connected;
	}

	async connect(): Promise<void> {
		if (this.connected) return;

		let lastError: unknown;
		for (let pipeId = 0; pipeId < DISCORD_PIPE_COUNT; pipeId += 1) {
			if (this.abandoned) throw new Error("The Discord relay was closed while connecting");
			try {
				await this.connectPipe(pipeId);
				return;
			} catch (error) {
				lastError = error;
				if (isMissingExecutableError(error)) {
					throw new Error(
						`WSL Discord support requires npiperelay.exe. Put it on PATH or set ${NPIPERELAY_ENV} to its Windows path.`,
					);
				}
			}
		}

		const detail = lastError instanceof Error ? ` (${lastError.message})` : "";
		throw new Error(
			`Could not connect to Windows Discord through ${this.relayCommand}. Ensure Discord Desktop is running.${detail}`,
		);
	}

	private connectPipe(pipeId: number): Promise<void> {
		return new Promise((resolve, reject) => {
			const pipePath = `//./pipe/discord-ipc-${pipeId}`;
			const relay = spawn(this.relayCommand, ["-ep", pipePath], {
				stdio: ["pipe", "pipe", "ignore"],
				windowsHide: true,
			});
			this.relay = relay;

			let settled = false;
			let ready = false;
			let timer: ReturnType<typeof setTimeout> | undefined;

			const clearAttempt = (): void => {
				if (timer) clearTimeout(timer);
				timer = undefined;
				this.removeListener("message", onMessage);
			};

			const fail = (error: unknown): void => {
				if (settled) return;
				settled = true;
				clearAttempt();
				relay.stdout?.removeListener("data", onData);
				relay.removeListener("spawn", onSpawn);
				relay.removeListener("error", onError);
				relay.removeListener("close", onClose);
				relay.on("error", () => {});
				if (this.relay === relay) {
					this.relay = undefined;
					this.connected = false;
					this.resetIncoming();
				}
				relay.kill();
				reject(error instanceof Error ? error : new Error(String(error)));
			};

			const succeed = (): void => {
				if (settled) return;
				// The client gave up (timeout or shutdown) while this pipe was
				// starting: do not leave an orphan npiperelay.exe running.
				if (this.abandoned) {
					fail(new Error("The Discord relay was closed while connecting"));
					return;
				}
				settled = true;
				ready = true;
				this.connected = true;
				clearAttempt();
				resolve();
			};

			const onMessage = (message: unknown): void => {
				if (isReadyRpcMessage(message)) succeed();
			};

			const onData = (chunk: Buffer | string): void => {
				this.handleIncomingData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			};

			const onSpawn = (): void => {
				this.emit("open");
				try {
					this.writePacket({ v: 1, client_id: this.client.clientId }, 0);
				} catch (error) {
					fail(error);
				}
			};

			const onError = (error: Error): void => {
				if (!settled) fail(error);
			};

			// Writing to a relay that has just exited raises EPIPE on stdin. An
			// unhandled stream error would crash Pi, so end the relay instead; its
			// close event then reports the disconnect.
			const onStreamError = (error: Error): void => {
				if (!settled) {
					fail(error);
					return;
				}
				relay.kill();
			};

			const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
				if (!ready) {
					fail(
						new Error(
							`npiperelay exited before Discord IPC became ready (code ${code ?? "none"}, signal ${signal ?? "none"})`,
						),
					);
					return;
				}
				if (this.relay === relay) {
					this.relay = undefined;
					this.connected = false;
					this.resetIncoming();
				}
				if (!this.closing) this.emit("close", "Windows Discord IPC closed");
			};

			this.on("message", onMessage);
			relay.stdin?.on("error", onStreamError);
			relay.stdout?.on("error", onStreamError);
			relay.stdout?.on("data", onData);
			relay.once("spawn", onSpawn);
			relay.once("error", onError);
			relay.once("close", onClose);
			timer = setTimeout(() => {
				fail(`Timed out connecting to Discord IPC pipe ${pipeId}`);
			}, RELAY_CONNECT_TIMEOUT_MS);
		});
	}

	private handleIncomingData(chunk: Buffer): void {
		if (chunk.length === 0) return;
		this.incomingChunks.push(chunk);
		this.incomingBytes += chunk.length;

		while (this.incomingBytes >= 8) {
			const opcode = this.readUInt32LE(0);
			const payloadLength = this.readUInt32LE(4);
			if (payloadLength > MAX_RELAY_PAYLOAD_BYTES) {
				this.relay?.kill();
				this.resetIncoming();
				return;
			}
			if (this.incomingBytes < payloadLength + 8) return;

			// Consume the 8-byte header and extract the payload
			this.consumeBytes(8);
			const payloadBuf = this.consumeBytes(payloadLength);
			const payload = payloadBuf.toString("utf8");

			let message: unknown;
			try {
				message = JSON.parse(payload);
			} catch {
				this.relay?.kill();
				this.resetIncoming();
				return;
			}

			switch (opcode) {
				case 1:
					this.emit("message", message as CommandIncoming);
					break;
				case 2: {
					let reason: string | { code: number; message: string } | undefined;
					if (typeof message === "string") {
						reason = message;
					} else {
						const record = asRecord(message);
						if (typeof record?.code === "number" && typeof record.message === "string")
							reason = { code: record.code, message: record.message };
					}
					this.emit("close", reason);
					break;
				}
				case 3:
					this.writePacket(message, 4);
					break;
				default:
					break;
			}
		}
	}

	private writePacket(message: unknown, opcode: number): void {
		const stdin = this.relay?.stdin;
		if (!stdin || stdin.destroyed) throw new Error("The npiperelay stdin stream is unavailable");
		const payload = Buffer.from(JSON.stringify(message) ?? "");
		const packet = Buffer.alloc(8);
		packet.writeUInt32LE(opcode, 0);
		packet.writeUInt32LE(payload.length, 4);
		stdin.write(Buffer.concat([packet, payload]));
	}

	send(message?: unknown): void {
		try {
			this.writePacket(message, 1);
		} catch (error) {
			this.emit("close", error instanceof Error ? error.message : String(error));
		}
	}

	async close(): Promise<void> {
		this.abandoned = true;
		const relay = this.relay;
		this.relay = undefined;
		this.connected = false;
		this.resetIncoming();
		if (!relay) return;

		this.closing = true;
		await new Promise<void>((resolve) => {
			let finished = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (): void => {
				if (finished) return;
				finished = true;
				if (timer) clearTimeout(timer);
				this.closing = false;
				this.emit("close", "Closed by client");
				resolve();
			};
			relay.once("close", finish);
			relay.once("error", finish);
			if (relay.exitCode !== null) {
				finish();
				return;
			}
			relay.kill();
			timer = setTimeout(() => {
				relay.kill("SIGKILL");
				finish();
			}, 1_000);
			timer.unref?.();
		});
	}
}

/**
 * The directory the RPC library resolves its Unix socket paths in. It calls
 * `fs.realpathSync` on it inside an async callback, so a missing directory
 * (for example a stale XDG_RUNTIME_DIR in tmux after an SSH logout) becomes an
 * unhandled rejection that would end Pi. Check it before connecting.
 */
export function discordIpcDirectoryProblem(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (platform === "win32") return undefined;
	const dir = env.XDG_RUNTIME_DIR ?? env.TMPDIR ?? env.TMP ?? env.TEMP ?? `${path.sep}tmp`;
	try {
		fs.realpathSync(dir);
		return undefined;
	} catch (error) {
		const code = asRecord(error)?.code;
		return `Discord IPC directory "${dir}" is unavailable${typeof code === "string" ? ` (${code})` : ""}; check XDG_RUNTIME_DIR / TMPDIR.`;
	}
}

/** The parts of the library's Unix/Windows socket transport this module repairs. */
interface LibraryIpcTransport {
	socket?: {
		destroy(): void;
		once(event: string, listener: () => void): unknown;
		on(event: string, listener: (...args: unknown[]) => void): unknown;
	};
	heartbeatTimer?: ReturnType<typeof setInterval>;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	isConnected?: boolean;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	emit(event: string, ...args: unknown[]): boolean;
	close?(): Promise<void>;
}

/** Stop the library's ping interval and stale timer and drop its socket. */
function releaseIpcTransport(transport: LibraryIpcTransport): void {
	if (transport.heartbeatTimer) clearInterval(transport.heartbeatTimer);
	if (transport.timeoutTimer) clearTimeout(transport.timeoutTimer);
	transport.heartbeatTimer = undefined;
	transport.timeoutTimer = undefined;
	transport.isConnected = false;
	const socket = transport.socket;
	transport.socket = undefined;
	socket?.destroy();
}

/**
 * Work around two gaps in the RPC library's socket transport:
 * - When Discord quits, the socket closes first and the library's own close
 *   returns early, so the client never reports a disconnect and its ping
 *   interval keeps running. Release the transport and report the close.
 * - The socket has no error listener once connected; an ECONNRESET would be
 *   an unhandled error event. The close that follows is handled above.
 * A socket that opens after the client gave up is released at once.
 */
function repairIpcTransport(transport: LibraryIpcTransport, isAbandoned: () => boolean): void {
	transport.on("open", () => {
		const socket = transport.socket;
		if (!socket) return;
		socket.on("error", () => undefined);
		socket.once("close", () => {
			// A close the library started itself has already cleared its timers.
			if (!transport.heartbeatTimer && !transport.timeoutTimer) return;
			releaseIpcTransport(transport);
			transport.emit("close", "Closed by Discord");
		});
		if (isAbandoned()) {
			// The library starts its timers right after "open"; release after them.
			setImmediate(() => releaseIpcTransport(transport));
		}
	});
}

export async function createDiscordPresenceTransport(
	clientId: string,
): Promise<DiscordPresenceTransport> {
	const transportMode = resolveDiscordTransportMode();
	if (transportMode === "ipc") {
		const problem = discordIpcDirectoryProblem();
		if (problem) throw new Error(problem);
	}
	// Lazy-load the Discord RPC stack only when a transport is actually needed
	// (session_start on the elected publisher). A static import would make Pi
	// pay the module cost on every startup, even when presence is disabled.
	const { Client } = await import("@xhayper/discord-rpc");
	const clientOptions: ClientOptions =
		transportMode === "wsl-relay"
			? {
					clientId,
					transport: {
						type: WslDiscordIpcTransport as unknown as new (options: TransportOptions) => Transport,
					},
				}
			: { clientId };
	const client = new Client(clientOptions);
	const libraryTransport = client.transport as unknown as LibraryIpcTransport;
	const disconnectHandlers = new Set<() => void>();
	let closed = false;
	if (transportMode === "ipc") repairIpcTransport(libraryTransport, () => closed);

	client.on("disconnected", () => {
		for (const handler of disconnectHandlers) handler();
	});

	return {
		isConnected: () => Boolean(client.isConnected && client.user),
		connect: () => client.connect(),
		setActivity: async (activity) => {
			if (!client.user) throw new Error("Discord RPC user is not ready");
			await client.user.setActivity(activity);
		},
		clearActivity: async () => {
			if (client.user) await client.user.clearActivity();
		},
		close: async () => {
			closed = true;
			await client.destroy();
			// destroy() skips the transport while it is still connecting; end a
			// pending relay or socket so nothing outlives this client.
			if (transportMode === "ipc") releaseIpcTransport(libraryTransport);
			else await libraryTransport.close?.();
		},
		onDisconnected: (handler) => {
			disconnectHandlers.add(handler);
			return () => disconnectHandlers.delete(handler);
		},
	};
}
