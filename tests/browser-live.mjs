// The shared browser: what people and agent do in one page at the same time. A real Chromium, small pages of its own.
//   node --test tests/browser-live.mjs
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../tools/browser-tools/lib/engine.mjs";
import { addressOf, wordsOf } from "../tools/browser-tools/lib/live.mjs";

const PAGES = {
	"/": `<title>Start</title><button id=yes onclick="document.title='Clicked'" style="position:absolute;left:40px;top:60px;width:120px;height:40px">Accept all</button><a href="/next" style="position:absolute;left:40px;top:160px">Next page</a><div style="height:4000px"></div>`,
	"/next": `<title>Next</title><p>Second page</p>`,
	"/form": `<title>Form</title><style>input,select,textarea{position:absolute;left:20px;width:200px;height:30px}</style><form onsubmit="event.preventDefault();document.title='Sent '+u.value.length+'/'+p.value.length">
		<label for=u style="position:absolute;left:20px;top:0">Email</label><input id=u name=user type=email style="top:20px" autocomplete=username><input id=p type=password aria-label=Password style="top:70px"><button type=button id=show style="position:absolute;left:240px;top:70px;height:30px" onclick="p.type='text'">Show</button>
		<select id=s aria-label=Country style="top:120px"><option>Norway<option selected>Peru<optgroup label=Asia><option>Japan</optgroup></select><input id=d type=date aria-label=Day style="top:170px" min=2026-01-01><input id=f type=file aria-label=Photo style="top:220px"><textarea id=t aria-label=Notes style="top:270px"></textarea><button style="position:absolute;left:20px;top:320px;height:30px">Send</button></form>
		<input id=covered style="top:400px"><div style="position:absolute;left:0;top:380px;width:300px;height:80px;background:#fff"></div><div id=host></div><iframe src="/inner" style="position:absolute;left:300px;top:200px;width:300px;height:200px;border:0"></iframe>
		<script>host.attachShadow({mode:'open'}).innerHTML='<input type=search style="position:absolute;left:20px;top:480px;width:200px;height:30px">'</script>`,
	"/inner": `<input id=i type=tel style="position:absolute;left:10px;top:20px;width:150px;height:30px"><script>i.oninput=()=>document.title=i.value</script>`,
	"/ask": `<title>Ask</title><button id=b onclick="document.title=confirm('Really delete?')?'Yes':'No'" style="position:absolute;left:20px;top:20px;width:100px;height:40px">Delete</button>`,
	"/pop": `<title>Opener</title><button onclick="window.open('/next')" style="position:absolute;left:20px;top:20px;width:100px;height:40px">Open</button><a id=out target=_blank style="position:absolute;left:20px;top:100px">Closed site</a><script>out.href='http://127.0.0.2:'+location.port+'/next'</script>`,
	"/spin": `<title>Spin</title><style>@keyframes r{to{transform:rotate(1turn)}}div{width:200px;height:200px;background:conic-gradient(red,blue);animation:r 1s linear infinite}</style><div></div>`,
	"/no": `<title>Access Denied</title><p>You do not have permission</p><a href="/next" style="position:absolute;left:40px;top:160px">Next page</a>`,
	"/cookie": `<title>Cookie</title><script>document.title=document.cookie||'none';document.cookie='signed=in'</script>`,
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const until = async (check, what, ms = 6000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) { const value = await check(); if (value) return value; } assert.fail(`did not happen: ${what}`); };
let server, base, dir, engine, count = 0;

before(async () => {
	server = http.createServer((q, r) => { const page = PAGES[new URL(q.url, "http://x").pathname]; r.writeHead(q.url.startsWith("/no") ? 403 : page ? 200 : 404, { "content-type": "text/html" }); r.end(page ? "<!doctype html>" + page : ""); }).listen(0);
	await new Promise((done) => server.once("listening", done)); base = `http://127.0.0.1:${server.address().port}`;
	dir = mkdtempSync(join(tmpdir(), "live-test-"));
	writeFileSync(join(dir, "policy.json"), JSON.stringify({ version: "test", rollout: { mode: "enforce" }, egress: { blockPrivateRanges: false }, domains: { interactive: { mode: "allow", deny: ["127.0.0.2"] } }, actions: { stateChanging: "consent" }, rateLimits: { navigationsPerMinute: 500, toolCallsPerMinute: 500, circuitBreakerDenials: 50 }, audit: { journalDir: dir, chainFile: "chain.jsonl", shotsDir: join(dir, "shots") } }));
	engine = await createEngine({ policyPath: join(dir, "policy.json"), people: true, search: async ({ query }) => ({ status: "ok", results: [{ title: "Next <b>& more</b>", url: base + "/next", text: "# About **it**" }, { title: "bad", url: "javascript:alert(1)" }, { title: query, url: "https://a.example/" }] }) });
});
after(async () => { await engine.close(); server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); });

/** A conversation with one person looking at it, and what they see. */
async function scene(path, { width = 390, height = 700, scale = 2, touch = true, look = true, still = true } = {}) {
	const id = "s" + ++count, sess = engine.getSession(id), live = engine.live(id), got = [], pictures = [];
	const view = { auto: true, send: (message) => got.push(message), picture: (head, jpeg) => { pictures.push({ head, jpeg, at: Date.now() }); if (view.auto) setImmediate(() => live.receive(view, { type: "shown", sequence: head.sequence })); } };
	const leave = live.attach(view), say = (message) => live.receive(view, message), last = (type) => got.filter((one) => one.type === type).at(-1);
	if (look) say({ type: "view", width, height, scale, touch, visible: true });
	const opened = path ? await engine.navigate(sess, { url: base + path }) : null;
	const s = { id, sess, live, got, pictures, view, leave, say, last, opened, state: () => last("state")?.state, page: () => sess.page, title: () => sess.page.title(), snapshot: () => engine.snapshot(sess) };
	if (path && look) { await until(() => pictures.some((one) => one.head.sharp || !still), "a sharp picture"); await until(() => s.state()?.phase === "open", "the state"); }
	return s;
}
const sizeOf = (jpeg) => { for (let i = 2; i < jpeg.length;) { if (jpeg[i] !== 0xff) { i++; continue; } if (jpeg[i + 1] >= 0xc0 && jpeg[i + 1] <= 0xc3) return [jpeg.readUInt16BE(i + 7), jpeg.readUInt16BE(i + 5)]; i += 2 + jpeg.readUInt16BE(i + 2); } };
const refOf = (result, name) => result.snapshot.match(new RegExp(`\\[(@e\\d+)\\][^\\n]*"${name}"`))?.[1];

test("what is written into the address line", () => {
	assert.equal(addressOf("example.com"), "https://example.com"); assert.equal(addressOf(" http://a.b/c "), "http://a.b/c"); assert.equal(addressOf("example.com:8443/x"), "https://example.com:8443/x");
	assert.equal(wordsOf(addressOf("weather in Lima?")), "weather in Lima?"); assert.equal(wordsOf(addressOf("rust")), "rust"); assert.equal(wordsOf("https://example.com/?q=x"), null);
	for (const no of ["javascript:alert(1)", "file:///c:/x", "data:text/html,x", "", "   "]) assert.equal(addressOf(no), null, no);
});

test("a sharp picture in the size of the phone, and none while nothing happens", async () => {
	const s = await scene("/"); const sharp = s.pictures.find((one) => one.head.sharp);
	assert.deepEqual(sizeOf(sharp.jpeg), [780, 1400]); assert.equal(await s.page().evaluate(() => innerWidth), 390); assert.equal(s.state().tabs[0].title, "Start");
	await sleep(700); const before = s.pictures.length; await sleep(1200); assert.ok(s.pictures.length - before <= 1, `${s.pictures.length - before} pictures of a page that stands still`); s.leave();
});

test("the next picture comes only when the last one is on the screen, and then the newest", async () => {
	const s = await scene("/spin", { still: false }); s.view.auto = false; await sleep(300); const now = s.pictures.length; await sleep(600); assert.equal(s.pictures.length, now, "nothing without `shown`");
	const latest = s.live.sequence; s.say({ type: "shown", sequence: s.view.seen }); await until(() => s.pictures.length > now, "the next one"); assert.ok(s.pictures.at(-1).head.sequence >= latest, "the newest");
	s.view.auto = true; s.say({ type: "shown", sequence: s.view.seen }); const from = s.pictures.length; await sleep(1000); const rate = s.pictures.length - from; assert.ok(rate >= 6 && rate <= 22, `${rate} pictures a second`); s.leave();
});

test("a person taps, and the agent hears about it with its next look", async () => {
	const s = await scene("/"); s.say({ type: "tap", x: 100, y: 80, count: 1 }); await until(async () => await s.title() === "Clicked", "the click");
	const look = await s.snapshot(); assert.match(look.person, /clicked “Accept all”/); assert.equal((await s.snapshot()).person, undefined, "told once");
	s.say({ type: "tap", x: 60, y: 300, count: 1 }); await until(() => s.last("cursor")?.cursor === "auto", "the cursor where nothing is");
	s.say({ type: "scroll", x: 200, y: 300, dx: 0, dy: 500 }); await until(() => s.page().evaluate(() => scrollY > 300), "the scrolling"); s.leave();
});

test("typing reaches the page; what is secret never reaches the agent or the journal", async () => {
	const s = await scene("/form"); s.say({ type: "tap", x: 100, y: 35, count: 1 }); s.say({ type: "text", text: "a@b.example" }); s.say({ type: "key", action: "down", key: "Tab", code: "Tab", modifiers: 0, repeat: false }); s.say({ type: "key", action: "up", key: "Tab", code: "Tab", modifiers: 0, repeat: false });
	s.say({ type: "text", text: "Secr3t-héllo" }); await until(() => s.page().evaluate(() => p.value === "Secr3t-héllo" && u.value === "a@b.example"), "both fields");
	s.say({ type: "tap", x: 260, y: 85, count: 1 }); await until(() => s.page().evaluate(() => p.type === "text"), "shown in clear text");
	const look = await s.snapshot(), all = JSON.stringify(look); assert.ok(!all.includes("Secr3t"), "not in the snapshot, although the page shows it"); assert.match(look.person, /typed into “Email”/); assert.match(look.person, /typed something secret/);
	assert.ok(!readdirSync(dir).filter((f) => f.endsWith(".jsonl")).some((f) => /Secr3t|a@b\.example/.test(readFileSync(join(dir, f), "utf8"))), "not in the journal");
	s.say({ type: "copy" }); await until(() => s.last("copied"), "an answer to copy"); assert.ok(!s.last("copied").text.includes("Secr3t"));
	s.say({ type: "tap", x: 100, y: 85, count: 1 }); s.say({ type: "key", action: "down", key: "a", code: "KeyA", modifiers: 2, repeat: false }); s.say({ type: "key", action: "down", key: "Backspace", code: "Backspace", modifiers: 0, repeat: false }); await until(() => s.page().evaluate(() => p.value === ""), "select all and delete"); s.leave();
});

test("a phone knows beforehand where its keyboard is needed: also in frames and components, not where something lies on top", async () => {
	const s = await scene("/form", { width: 700 }); const { fields } = await until(() => s.last("fields")?.fields.length > 6 && s.last("fields"), "the fields"), at = (kind) => fields.filter((one) => one.kind === kind);
	assert.deepEqual(at("password").map(({ x, y, width, height }) => [x, y, width, height]), [[20, 70, 200, 30]].map((r) => r.map((v, i) => i > 1 ? at("password")[0][i === 2 ? "width" : "height"] : v))); assert.equal(at("email").length, 2, "the field and its label"); assert.equal(at("select").length, 1); assert.equal(at("date").length, 1); assert.equal(at("file").length, 1); assert.equal(at("multiline").length, 1);
	assert.deepEqual([at("tel")[0]?.x, at("tel")[0]?.y], [310, 220], "inside the frame"); assert.equal(at("search").length, 1, "inside the component"); assert.equal(at("text").length, 0, "the covered one");
	s.say({ type: "tap", x: 350, y: 235, count: 1 }); s.say({ type: "text", text: "555" }); await until(() => s.page().frames()[1].evaluate(() => i.value === "555"), "typing into the frame"); s.leave();
});

test("lists, dates and files come to the person's own device", async () => {
	const s = await scene("/form"); s.say({ type: "tap", x: 100, y: 135, count: 1 }); const list = await until(() => s.last("ask"), "the list"); assert.equal(list.kind, "select"); assert.deepEqual(list.options.map((o) => [o.label, o.selected, o.group]), [["Norway", false, undefined], ["Peru", true, undefined], ["Japan", false, "Asia"]]);
	s.say({ type: "answer", id: list.id, accept: true, values: ["2"] }); await until(() => s.page().evaluate(() => document.querySelector("#s").value === "Japan"), "the choice"); assert.ok(s.got.some((one) => one.type === "closed" && one.id === list.id));
	s.say({ type: "tap", x: 100, y: 185, count: 1 }); const day = await until(() => s.last("ask")?.kind === "value" && s.last("ask"), "the date"); assert.equal(day.min, "2026-01-01"); s.say({ type: "answer", id: day.id, accept: true, values: ["2026-12-31"] }); await until(() => s.page().evaluate(() => document.querySelector("#d").value === "2026-12-31"), "the day");
	s.say({ type: "tap", x: 60, y: 235, count: 1 }); const file = await until(() => s.last("ask")?.kind === "file" && s.last("ask"), "the file"); s.live.file({ id: file.id, name: "../a:b.txt", mime: "text/plain", last: true }, Buffer.from("hello")); assert.equal(await until(() => s.page().evaluate(() => document.querySelector("#f").files[0]?.name), "the upload"), ".._a_b.txt");
	assert.match((await s.snapshot()).person, /chose “Japan”/); s.leave();
});

test("the page's own questions: a person answers, and without anybody the answer is no", async () => {
	const s = await scene("/ask"); s.say({ type: "tap", x: 60, y: 40, count: 1 }); const ask = await until(() => s.last("ask"), "the question"); assert.deepEqual([ask.kind, ask.message], ["confirm", "Really delete?"]);
	s.say({ type: "answer", id: ask.id, accept: true, values: [] }); await until(async () => await s.title() === "Yes", "yes"); s.leave();
	const alone = await scene("/ask", { look: false }); await alone.page().evaluate(() => { document.querySelector("#b").click(); }); assert.equal(await alone.title(), "No"); const { person, pageSaid } = await alone.snapshot(); assert.equal(person, undefined, "that was no person"); assert.match(pageSaid, /Really delete.*nobody was there/); alone.leave();
});

test("a window that a page opens is a tab, and closing it leads back", async () => {
	const s = await scene("/pop"); s.say({ type: "tap", x: 60, y: 40, count: 1 }); await until(() => s.state().tabs.length === 2 && s.state().tabs[1].title === "Next", "the second tab"); assert.equal(s.state().tab, s.state().tabs[1].id); assert.match((await s.snapshot()).snapshot, /Second page/, "the agent is in the same tab");
	s.say({ type: "tab", action: "close", tab: s.state().tab }); await until(() => s.state().tabs.length === 1, "one tab"); assert.equal(s.state().tabs[0].title, "Opener"); s.leave();
});

test("words in the address line are searched for, with a page of our own that back leads to", async () => {
	const s = await scene(null); s.say({ type: "go", address: "tea & cake" }); await until(() => s.state()?.tabs[0]?.title === "tea & cake", "the results"); assert.equal(s.state().tabs[0].url, "tea & cake", "no made-up address"); assert.deepEqual(await s.page().evaluate(() => [...document.querySelectorAll("a")].map((a) => [a.querySelector("b").textContent, a.href.slice(0, 11)])), [["Next <b>& more</b>".replace(/[<>]/g, (c) => c === ">" ? " " : c).trim(), "http://127."], ["tea & cake", "https://a.e"]]);
	await s.page().locator("a").first().click(); await until(() => s.state().tabs[0].title === "Next" && s.state().canGoBack, "a result"); s.say({ type: "back" }); await until(() => s.state().tabs[0].title === "tea & cake", "back to the results"); assert.match((await s.snapshot()).person, /searched for “tea & cake”/); s.leave();
});

test("a page that does not open says why, for people and for the agent", async () => {
	const dead = "http://127.0.0.1:1/x", s = await scene("/"); await assert.rejects(engine.navigate(s.sess, { url: dead }), { code: "navigation-failed" }); await until(() => s.state().tabs[0].title === "Not opened", "the page"); assert.equal(s.state().tabs[0].url, dead, "its own address"); assert.equal(await s.page().evaluate(() => document.querySelector("a").href), dead);
	s.say({ type: "reload" }); await sleep(400); assert.equal(s.state().tabs[0].url, dead, "tries the same address again"); s.say({ type: "go", address: base + "/" }); await until(() => s.state().tabs[0].title === "Start", "another page"); await s.page().evaluate((to) => { document.querySelector("a").href = to; }, dead); s.say({ type: "tap", x: 60, y: 168, count: 1 }); await until(() => s.state().tabs[0].title === "Not opened", "after a dead link"); assert.match(await s.page().evaluate(() => document.body.innerText), /does not answer|did not open/);
	s.say({ type: "go", address: "http://nothing-here.invalid/" }); await sleep(1500); assert.ok(s.last("notice") || s.state().tabs[0].title === "Not opened"); s.leave();
});

test("a site that lets no automated browser in: people and agent are told, until another page is there", async () => {
	const s = await scene("/no"); assert.equal(s.opened.http, 403); assert.match(s.opened.note, /own browser/); await until(() => s.state().tabs[0].refused === true, "people are told");
	assert.equal(s.state().tabs[0].url, base + "/no"); s.say({ type: "tap", x: 60, y: 168, count: 1 }); await until(() => s.state().tabs[0].title === "Next", "the next page"); assert.equal(s.state().tabs[0].refused, undefined, "that one is fine"); assert.equal((await engine.navigate(s.sess, { url: base + "/" })).note, undefined); s.leave();
});

test("a site that is closed to agents opens for a person, in this conversation only", async () => {
	const closed = base.replace("127.0.0.1", "127.0.0.2") + "/next", s = await scene("/pop"); await assert.rejects(engine.navigate(s.sess, { url: closed }), { code: "domain-block" });
	s.say({ type: "tap", x: 50, y: 108, count: 1 }); await until(() => s.state().tabs.some((tab) => tab.url === closed), "the site"); assert.match((await s.snapshot()).snapshot, /Second page/); assert.equal((await engine.navigate(s.sess, { url: closed })).status, "ok", "and the agent may work there now"); s.leave();
	const other = await scene("/pop"); await assert.rejects(engine.navigate(other.sess, { url: closed }), { code: "domain-block" }); await other.page().evaluate(() => document.querySelector("#out").click()); await sleep(500); assert.ok(!other.live.state().tabs.some((tab) => tab.url === closed), "not by a click of the page itself"); other.leave();
	const typed = await scene(null); typed.say({ type: "go", address: closed }); await until(() => typed.state()?.phase === "open" && typed.state().tabs[0]?.url === closed, "typed into the address line"); typed.leave();
});

test("a page reaches no program on this PC by a WebSocket or a service worker", async () => {
	const seen = []; server.on("upgrade", (q, socket) => { seen.push(q.headers.host); socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); });
	const s = await scene("/"), { port } = server.address(), open = (host) => s.page().evaluate((address) => new Promise((done) => { const ws = new WebSocket(address); ws.onclose = (e) => done(e.code); }), `ws://${host}:${port}/x`);
	await open("127.0.0.1"); assert.equal(await open("localhost"), 1008); assert.deepEqual(seen, [`127.0.0.1:${port}`], "the allowed one arrives, the other one does not");
	assert.equal(await s.page().evaluate(async () => { await navigator.serviceWorker.register("/next").catch(() => {}); return (await navigator.serviceWorker.getRegistrations()).length; }), 0, "no worker"); s.leave();
});

test("agent and person work at the same time; the agent lets a word be finished", async () => {
	const s = await scene("/form"), look = await s.snapshot(), ref = refOf(look, "Notes"); assert.ok(ref); s.say({ type: "tap", x: 100, y: 35, count: 1 }); let typing = true; const typist = (async () => { for (const letter of "abcdefgh") { s.say({ type: "text", text: letter }); await sleep(120); } typing = false; })();
	await sleep(150); const filled = await engine.act(s.sess, { ref, action: "fill", value: "from the agent" }); assert.equal(typing, false, "after the word"); await typist; assert.equal(filled.status, "ok");
	assert.deepEqual(await s.page().evaluate(() => [u.value, t.value]), ["abcdefgh", "from the agent"]); const mark = s.last("agent"); assert.deepEqual([mark.action, mark.label, mark.x, mark.y], ["fill", "Notes", 20, 270]); assert.ok(s.got.some((one) => one.type === "state" && one.state.agent), "people see that it works"); s.leave();
});

test("the agent waits for a person: until they are done, until they say so, or until nobody comes", async () => {
	const s = await scene("/"); let start = Date.now(), waiting = engine.wait(s.sess, { reason: "Please accept and open the next page" }); await until(() => s.state().waiting?.reason === "Please accept and open the next page", "the reason"); s.say({ type: "tap", x: 60, y: 168, count: 1 });
	let result = await waiting; assert.equal(result.status, "ok"); assert.match(result.snapshot, /Second page/); assert.match(result.person, /clicked “Next page”/); assert.ok(Date.now() - start < 7000, `${Date.now() - start} ms`); await until(() => !s.state().waiting, "no longer waiting");
	await engine.navigate(s.sess, { url: base + "/form" }); await until(() => s.last("fields")?.fields.some((f) => f.kind === "email"), "the form"); start = Date.now(); waiting = engine.wait(s.sess, { reason: "Please sign in" }); s.say({ type: "tap", x: 100, y: 35, count: 1 }); s.say({ type: "text", text: "me" }); await sleep(300); await s.page().evaluate(() => location.reload()); await waiting; assert.ok(Date.now() - start < 5000, `the same address after signing in: ${Date.now() - start} ms`);
	start = Date.now(); waiting = engine.wait(s.sess, { reason: "Look at this" }); await sleep(300); s.say({ type: "continue" }); assert.equal((await waiting).status, "ok"); assert.ok(Date.now() - start < 1500);
	const stop = new AbortController(); waiting = engine.wait(s.sess, { reason: "Look at this" }, { signal: stop.signal }); setTimeout(() => stop.abort(), 200); await assert.rejects(waiting, { code: "aborted" }); assert.equal(await s.live.wait("Look", 400), "time"); s.leave();
	await assert.rejects(engine.wait(engine.getSession("job", { posture: "unattended" }), { reason: "Please sign in" }), { code: "nobody-there" });
});

test("when nobody looks, people are called, once and not for longer than needed", async () => {
	const seen = await scene("/"); let waiting = engine.wait(seen.sess, { reason: "Please look" }); await sleep(5600); assert.deepEqual(engine.waiting(), [], "somebody is looking"); seen.say({ type: "continue" }); await waiting; seen.leave();
	const s = await scene("/", { look: false }); waiting = engine.wait(s.sess, { reason: "Please sign in" }); await until(() => engine.waiting().length === 1, "the call", 7000); assert.deepEqual(engine.waiting().map(({ session, reason }) => [session, reason]), [[s.id, "Please sign in"]]); s.say({ type: "continue" }); await waiting; assert.deepEqual(engine.waiting(), []); s.leave();
});

test("passwords are not the agent's to type, and it is told what to do instead", async () => {
	const s = await scene("/form"), ref = refOf(await s.snapshot(), "Password"); await assert.rejects(engine.act(s.sess, { ref, action: "fill", value: "x" }), (e) => e.code === "login-wall" && /browser_wait/.test(e.message)); s.leave();
});

test("nothing stays: every conversation starts empty, and the end forgets everything", async () => {
	const a = await scene("/cookie"), b = await scene("/cookie"); assert.equal(await a.title(), "none"); assert.equal(await b.title(), "none", "the other one's sign-in is not there"); await a.page().reload(); assert.equal(await a.title(), "signed=in");
	a.say({ type: "end" }); await until(() => a.state().phase === "none" && a.state().tabs.length === 0, "closed"); a.say({ type: "go", address: base + "/cookie" }); await until(() => a.state().phase === "open" && a.state().tabs[0]?.title === "none", "empty again"); a.leave(); b.leave();
});

test("two devices look at once: the page follows the one that is used", async () => {
	const s = await scene("/"), desk = { sent: [], send: (m) => desk.sent.push(m), picture: (head) => setImmediate(() => s.live.receive(desk, { type: "shown", sequence: head.sequence })) }, leave = s.live.attach(desk);
	s.live.receive(desk, { type: "view", width: 900, height: 800, scale: 1, touch: false, visible: true }); await until(() => s.page().evaluate(() => innerWidth === 900), "the desktop's size"); await until(() => s.pictures.at(-1).head.width === 900, "its picture on the phone"); await sleep(50); s.say({ type: "tap", x: 100, y: 80, count: 1 }); await until(() => s.page().evaluate(() => innerWidth === 390), "the phone's size"); leave(); s.leave();
});

test("websites are dark where DSH is dark, and follow a change", async () => {
	const s = await scene("/pop"), is = () => s.page().evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches), look = (dark) => s.say({ type: "view", width: 390, height: 700, scale: 2, touch: true, visible: true, dark }); assert.equal(await is(), false);
	look(true); await until(is, "dark"); s.say({ type: "tap", x: 60, y: 40, count: 1 }); await until(() => s.state().tabs.length === 2 && s.state().tabs[1].title === "Next", "a new tab"); assert.equal(await is(), true, "a new tab as well"); look(false); await until(async () => !await is(), "light again"); s.leave();
});

test("what real sites hide: a field under a symbol, their own checkboxes, symbols without a name; not what is for nobody", async () => {
	PAGES["/hidden"] = `<title>Hidden</title><form action="/next"><input type=submit tabindex=-1 aria-hidden=true style="position:absolute;left:100px;top:20px;width:4px;height:4px"><input id=q aria-label="Search by place" style="position:absolute;left:20px;top:10px;width:30px;height:30px;opacity:0"></form><label style="position:absolute;left:20px;top:60px"><input id=box type=checkbox style="position:absolute;opacity:0;width:1px;height:1px">Send me news</label><button id=x class="btn a1b2 icon-close" style="position:absolute;left:20px;top:100px;width:30px;height:30px" onclick="document.title='Closed'"><svg width=10 height=10></svg></button><button id=under style="position:absolute;left:20px;top:150px;width:100px;height:30px">Under</button><div class=veil style="position:absolute;left:0;top:140px;width:300px;height:60px;background:#ccc"></div><button aria-hidden=true tabindex=-1 style="position:absolute;left:200px;top:20px;width:50px;height:20px"></button>`;
	const s = await scene("/hidden", { width: 700, touch: false }), { snapshot } = s.opened; assert.match(snapshot, /"Search by place"/); assert.match(snapshot, /input:checkbox: "Send me news" \(off\)/); assert.match(snapshot, /button \(only a symbol, called "x"\)/); assert.ok(!/input:submit/.test(snapshot) && (snapshot.match(/ button/g) ?? []).length === 2, snapshot);
	assert.match((await engine.act(s.sess, { ref: refOf(s.opened, "Send me news") })).snapshot, /"Send me news" \(on\)/); assert.equal(await s.page().evaluate(() => document.querySelector("#box").checked), true); assert.equal((await engine.act(s.sess, { ref: refOf(s.opened, "Search by place"), action: "fill", value: "Rome" })).status, "ok"); assert.equal((await engine.find(s.sess, { query: "search" })).elements.length, 1);
	const start = Date.now(), blocked = await engine.act(s.sess, { ref: refOf(s.opened, "Under") }); assert.equal(blocked.status, "act-failed"); assert.match(blocked.message, /something lies over it: <div class="veil"/); assert.ok(Date.now() - start < 11_000); s.leave();
});
