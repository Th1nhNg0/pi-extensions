import assert from "node:assert/strict";
import childProcess, { type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { Transport, TransportOptions } from "@xhayper/discord-rpc";
import {
	createDiscordPresenceTransport,
	discordIpcDirectoryProblem,
	TRANSPORT_ENV,
	WslDiscordIpcTransport,
} from "../extensions/discord/transport.ts";

// Tests run from a temporary compiled tree. Resolve the actual locked RPC
// dependency from the repository rather than replacing its client with a mock.
const require = createRequire(join(process.cwd(), "package.json"));
const { Client } = require("@xhayper/discord-rpc") as typeof import("@xhayper/discord-rpc");
const CLIENT_ID = "123456789012345678";

function mockRelay(t: TestContext) {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const events = new EventEmitter();
	const kill = t.mock.fn(() => {
		queueMicrotask(() => events.emit("close", 0, null));
		return true;
	});
	const relay = Object.assign(events, {
		stdin,
		stdout,
		exitCode: null,
		kill,
	}) as unknown as ChildProcess;
	const handshakes: unknown[] = [];

	stdin.on("data", (packet: Buffer) => {
		assert.equal(packet.readUInt32LE(0), 0);
		handshakes.push(JSON.parse(packet.subarray(8).toString("utf8")));
		const payload = Buffer.from(
			JSON.stringify({
				cmd: "DISPATCH",
				evt: "READY",
				data: { user: { id: "123", username: "test", discriminator: "0", avatar: null } },
			}),
		);
		const response = Buffer.alloc(8 + payload.length);
		response.writeUInt32LE(1, 0);
		response.writeUInt32LE(payload.length, 4);
		payload.copy(response, 8);
		queueMicrotask(() => stdout.write(response));
	});

	const spawn = t.mock.method(childProcess, "spawn", () => {
		queueMicrotask(() => relay.emit("spawn"));
		return relay;
	});
	// The transport imports spawn as an ESM named export.
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});

	return { relay, kill, spawn, handshakes };
}

function createClient() {
	const client = new Client({
		clientId: CLIENT_ID,
		transport: {
			type: WslDiscordIpcTransport as unknown as new (options: TransportOptions) => Transport,
		},
	});
	const transport = client.transport as unknown as WslDiscordIpcTransport;
	return { client, transport };
}

test("WSL relay satisfies the real RPC client's connection and teardown contract", async (t) => {
	const { kill, spawn, handshakes } = mockRelay(t);
	const { client, transport } = createClient();
	t.after(() => client.destroy());

	assert.equal(transport.isOpen, false);
	assert.equal(client.isConnected, false);
	await client.connect();

	assert.deepEqual(handshakes, [{ v: 1, client_id: CLIENT_ID }]);
	assert.equal(spawn.mock.callCount(), 1);
	assert.deepEqual(spawn.mock.calls[0].arguments[1], ["-ep", "//./pipe/discord-ipc-0"]);
	assert.equal(transport.isConnected, true);
	assert.equal(transport.isOpen, true);
	assert.equal(client.isConnected, true);
	assert.ok(client.user);

	await client.destroy();
	assert.equal(kill.mock.callCount(), 1, "RPC destroy must terminate the relay process");
	assert.equal(transport.isOpen, false);
	assert.equal(transport.isConnected, false);
	assert.equal(client.isConnected, false);
	await client.destroy();
	assert.equal(kill.mock.callCount(), 1, "repeated teardown must be harmless");
});

test("WSL relay clears the real RPC client's connection state when Discord exits", async (t) => {
	const { relay } = mockRelay(t);
	const { client, transport } = createClient();
	t.after(() => client.destroy());
	let disconnected = false;
	client.on("disconnected", () => {
		disconnected = true;
	});

	await client.connect();
	assert.equal(client.isConnected, true);
	relay.emit("close", 0, null);

	assert.equal(disconnected, true);
	assert.equal(transport.isOpen, false);
	assert.equal(transport.isConnected, false);
	assert.equal(client.isConnected, false);
});

test("WSL relay survives a write to a relay that has just exited", async (t) => {
	const { relay, kill } = mockRelay(t);
	const { client } = createClient();
	t.after(() => client.destroy());
	await client.connect();
	// Without a listener this error event would throw and end Pi.
	relay.stdin?.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
	assert.equal(kill.mock.callCount(), 1);
});

test("WSL relay closed while connecting leaves no relay running", async (t) => {
	const { kill } = mockRelay(t);
	const { client, transport } = createClient();
	t.after(() => client.destroy());
	const connecting = client.connect().then(
		() => "connected",
		() => "failed",
	);
	await transport.close();
	assert.equal(await connecting, "failed");
	assert.ok(kill.mock.callCount() >= 1);
	assert.equal(transport.isConnected, false);
});

test("a missing IPC directory is reported instead of crashing Pi", async (t) => {
	assert.match(
		discordIpcDirectoryProblem({ XDG_RUNTIME_DIR: "/nonexistent-pi-discord-dir" }, "linux") ?? "",
		/nonexistent-pi-discord-dir/,
	);
	assert.equal(discordIpcDirectoryProblem({ XDG_RUNTIME_DIR: os.tmpdir() }, "linux"), undefined);
	assert.equal(discordIpcDirectoryProblem({ XDG_RUNTIME_DIR: "/nonexistent" }, "win32"), undefined);
	if (process.platform === "win32") return;

	const saved = { xdg: process.env.XDG_RUNTIME_DIR, mode: process.env[TRANSPORT_ENV] };
	t.after(() => {
		if (saved.xdg === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = saved.xdg;
		if (saved.mode === undefined) delete process.env[TRANSPORT_ENV];
		else process.env[TRANSPORT_ENV] = saved.mode;
	});
	process.env.XDG_RUNTIME_DIR = "/nonexistent-pi-discord-dir";
	process.env[TRANSPORT_ENV] = "ipc";
	await assert.rejects(createDiscordPresenceTransport(CLIENT_ID), /IPC directory/);
});

function frame(opcode: number, message: unknown): Buffer {
	const payload = Buffer.from(JSON.stringify(message));
	const header = Buffer.alloc(8);
	header.writeUInt32LE(opcode, 0);
	header.writeUInt32LE(payload.length, 4);
	return Buffer.concat([header, payload]);
}

test("IPC transport reports Discord quitting", {
	skip: process.platform === "win32",
}, async (t) => {
	const dir = await mkdtemp(join(os.tmpdir(), "pi-dipc-"));
	const sockets: net.Socket[] = [];
	const server = net.createServer((socket) => {
		sockets.push(socket);
		socket.once("data", () => {
			socket.write(
				frame(1, {
					cmd: "DISPATCH",
					evt: "READY",
					data: { user: { id: "1", username: "u", discriminator: "0", avatar: null } },
				}),
			);
		});
	});
	await new Promise<void>((resolve) => server.listen(join(dir, "discord-ipc-0"), resolve));
	const saved = { xdg: process.env.XDG_RUNTIME_DIR, mode: process.env[TRANSPORT_ENV] };
	process.env.XDG_RUNTIME_DIR = dir;
	process.env[TRANSPORT_ENV] = "ipc";
	t.after(async () => {
		if (saved.xdg === undefined) delete process.env.XDG_RUNTIME_DIR;
		else process.env.XDG_RUNTIME_DIR = saved.xdg;
		if (saved.mode === undefined) delete process.env[TRANSPORT_ENV];
		else process.env[TRANSPORT_ENV] = saved.mode;
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(dir, { recursive: true, force: true });
	});

	// The compiled test tree has no node_modules of its own; let the
	// transport's lazy import find the locked RPC package.
	const compiledModules = fileURLToPath(new URL("../node_modules/@xhayper", import.meta.url));
	if (!existsSync(compiledModules)) {
		await mkdir(dirname(compiledModules), { recursive: true });
		await symlink(join(process.cwd(), "node_modules", "@xhayper"), compiledModules, "dir");
	}

	const transport = await createDiscordPresenceTransport(CLIENT_ID);
	let disconnects = 0;
	transport.onDisconnected?.(() => {
		disconnects += 1;
	});
	await transport.connect();
	assert.equal(transport.isConnected(), true);

	// Discord quits: the socket closes from its side.
	for (const socket of sockets) socket.destroy();
	for (let i = 0; i < 100 && disconnects === 0; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	assert.equal(disconnects, 1);
	assert.equal(transport.isConnected(), false);
	await transport.close();
});
