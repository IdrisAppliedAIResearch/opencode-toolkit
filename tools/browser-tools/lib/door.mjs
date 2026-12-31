// door.mjs - the only way out of the agents' browser.
//
// Playwright shows us most requests before they are sent, but not all: what a redirect leads to, what a page loads in
// advance and what its workers open never comes by there. So Chromium gets a proxy of our own, on this PC and only for
// it. It looks up every name itself, refuses this PC and the home network, and connects to exactly the address that it
// has checked, so a name that changes its address in between gains nothing.
import http from "node:http";
import net from "node:net";
import { defaultResolve, egressCheckHost } from "./policy.mjs";

const CONNECT_MS = 20_000;

/**
 * @param policy   the browser policy (`egress`)
 * @param refused  called with (host, reason) for what did not get out
 * @param network  for tests: { resolve(name), reach(address, port) -> { host, port } } in place of the real network
 * @returns { address, close() }
 */
export async function openDoor(policy, refused = () => {}, { resolve = defaultResolve, reach } = {}) {
	const open = new Set();
	/** Resolves a name once, and to what may be reached. */
	const addressesOf = async (rawHost) => {
		const host = String(rawHost).replace(/^\[|\]$/g, "").toLowerCase();
		let found = net.isIP(host) ? [host] : [];
		const verdict = await egressCheckHost(host, policy, async (name) => (found = await resolve(name)));
		if (!verdict.ok) { refused(host, verdict.reason); throw Object.assign(new Error(verdict.reason), { refused: true }); }
		if (!found.length) found = await resolve(host);
		if (!found.length) throw new Error(`no address for ${host}`);
		return found.map((address) => ({ address, family: net.isIP(address) }));
	};
	const connect = async (host, port) => {
		if (!(port > 0 && port < 65536)) throw new Error("no such port");
		const addresses = await addressesOf(host);
		return new Promise((done, failed) => {
			const socket = net.connect(reach ? reach(addresses[0].address, port) : { host, port, autoSelectFamily: true, noDelay: true, lookup: (_name, options, answer) => options.all ? answer(null, addresses) : answer(null, addresses[0].address, addresses[0].family) });
			socket.setTimeout(CONNECT_MS, () => socket.destroy(new Error("no answer")));
			socket.once("connect", () => { socket.setTimeout(0); done(socket); });
			socket.once("error", failed);
			open.add(socket); socket.once("close", () => open.delete(socket));
		});
	};

	// https and WebSockets: a tunnel.
	const server = http.createServer();
	server.on("connect", async (request, client, head) => {
		client.on("error", () => client.destroy());
		const [, host, port] = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(request.url ?? "") ?? [];
		try {
			const far = await connect(host ?? "", Number(port));
			far.on("error", () => client.destroy()); client.on("close", () => far.destroy()); far.on("close", () => client.destroy());
			client.write("HTTP/1.1 200 Connection established\r\n\r\n");
			if (head.length) far.write(head);
			far.pipe(client); client.pipe(far);
		} catch { client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); }
	});
	// Plain http. A refusal is a broken connection and not a page, so that Chromium reports it as a page that did not open.
	server.on("request", async (request, response) => {
		response.on("error", () => {}); request.on("error", () => {});
		try {
			const to = new URL(request.url ?? "");
			if (to.protocol !== "http:") throw new Error("not http");
			const socket = await connect(to.hostname, Number(to.port || 80)), headers = { ...request.headers };
			delete headers["proxy-connection"]; delete headers["proxy-authorization"];
			const far = http.request({ createConnection: () => socket, method: request.method, path: to.pathname + to.search, headers: { ...headers, host: to.host, connection: "close" }, setHost: false });
			far.on("response", (answer) => {
				answer.on("error", () => response.destroy());
				// Node refuses to pass on some of the odd answers that it has accepted itself.
				try {
					const back = { ...answer.headers };
					for (const name of ["connection", "keep-alive", "trailer", "upgrade", "proxy-authenticate"]) delete back[name];
					response.writeHead(answer.statusCode ?? 502, back);
					answer.pipe(response);
				} catch { far.destroy(); response.destroy(); }
			});
			for (const odd of ["upgrade", "information"]) far.on(odd, (_answer, theirs) => { if (odd === "upgrade") { theirs?.destroy(); response.destroy(); } });
			far.on("error", () => response.destroy()); response.on("close", () => far.destroy());
			request.pipe(far);
		} catch { response.destroy(); }
	});
	server.on("connection", (socket) => { open.add(socket); socket.once("close", () => open.delete(socket)); });
	server.on("upgrade", (_request, socket) => socket.destroy());      // WebSockets come as a tunnel
	server.on("error", () => {});
	server.on("clientError", (_error, socket) => socket.destroy());
	await new Promise((done, failed) => { server.once("error", failed); server.listen(0, "127.0.0.1", done); });
	server.unref();
	return { address: `http://127.0.0.1:${server.address().port}`, close: () => { server.close(); for (const socket of open) socket.destroy(); } };
}
