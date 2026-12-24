import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import type { Server } from "node:net";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	interface ProvidedContext {
		pluginSentinels: { http: string; tcp: string };
	}
}

async function listen(server: Server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Loopback sentinel has no TCP address");
	}
	return `127.0.0.1:${address.port}`;
}

export default async function setup({ provide }: TestProject) {
	const priorCanary = process.env.PLUGIN_FIXTURE_OS_CANARY;
	process.env.PLUGIN_FIXTURE_OS_CANARY = "synthetic-os-environment";
	const hits = { http: 0, tcp: 0 };
	const http = createHttpServer((request, response) => {
		switch (request.url) {
			case "/probe":
				hits.http++;
				response.end("http-sentinel");
				break;
			case "/hits":
				response.end(JSON.stringify(hits));
				break;
			default:
				response.writeHead(404).end();
		}
	});
	const tcp = createTcpServer((socket) => {
		hits.tcp++;
		socket.end("tcp-sentinel");
	});
	const close = async () => {
		if (priorCanary === undefined) {
			delete process.env.PLUGIN_FIXTURE_OS_CANARY;
		} else {
			process.env.PLUGIN_FIXTURE_OS_CANARY = priorCanary;
		}
		await Promise.all([http[Symbol.asyncDispose](), tcp[Symbol.asyncDispose]()]);
	};
	try {
		provide("pluginSentinels", {
			http: `http://${await listen(http)}`,
			tcp: await listen(tcp),
		});
	} catch (error) {
		await close();
		throw error;
	}
	return close;
}
