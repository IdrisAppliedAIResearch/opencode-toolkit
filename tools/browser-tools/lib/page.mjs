// page.mjs - what runs inside of web pages, and what makes its answers safe to use.
//
// A page can change the functions that these scripts use, so nothing they answer is trusted: `clean...` checks it.

/** Marks what must never be told to an agent, and stays marked when a page shows a password in clear text. */
export const MARK = "data-dsh-secret";

/** Shared by the scripts below, inside of the page. */
function helper(mark) {
	const field = (el) => el.tagName === "TEXTAREA" || el.tagName === "INPUT" && !["button", "submit", "reset", "checkbox", "radio", "range", "image", "file", "hidden"].includes(el.type);
	const labelOf = (el) => el.labels?.[0] ? [...el.labels[0].childNodes].filter((n) => n !== el && !n.contains?.(el)).map((n) => n.textContent).join(" ") : "";
	// Whole words only: "pin" is not in "shipping", and a postcode is not a code.
	const words = /(?<![\p{L}\p{N}])(password|passwd|pwd|passcode|passphrase|passwort|kennwort|mot de passe|contrase[ñn]a|senha|wachtwoord|has[łl]o|lösenord|adgangskode|otp|totp|2fa|mfa|pin|pin ?code|cvc|cvv|cvn|csc|iban|ssn|tan|(credit|debit|bank)? ?card (number|no|nr)|cardnumber|ccnumber|kartennummer|num[ée]ro de (la )?carte|n[úu]mero de (la )?tarjeta|pr(ü|ue)fnummer|((security|verification|authentication|authenticator|confirmation|access|sms|login|log in|sign in|one time|recovery|backup|\d+ ?digit) )(code|number|key)|(sicherheits|best(ä|ae)tigungs|einmal|zugangs|verifizierungs)code|code de (s[ée]curit[ée]|v[ée]rification|confirmation)|c[óo]digo de (seguridad|verificaci[óo]n|confirmaci[óo]n)|codice di (sicurezza|verifica)|kod (weryfikacyjny|sms)|do[ğg]rulama kodu|verificatiecode|beveiligingscode|verifieringskod)(?![\p{L}\p{N}])|парол|密码|密碼|验证码|驗證碼|パスワード|認証コード|暗証番号|비밀번호|인증번호/iu;
	const plain = (text) => String(text ?? "").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\-.:/]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
	const named = (el, by) => (el.getAttribute(by) || "").split(/\s+/).slice(0, 5).map((id) => id && el.getRootNode().getElementById?.(id)?.textContent || "").join(" ");
	/** One of several small boxes in a row, as codes and card numbers are often entered. No single one says what it is for. */
	const boxed = (el) => {
		const small = (one) => field(one) && one.tagName === "INPUT" && (one.maxLength >= 1 && one.maxLength <= 4 || one.getBoundingClientRect().width > 0 && one.getBoundingClientRect().width <= 100 && String(one.value).length <= 4), same = (one) => small(one) && one.maxLength === el.maxLength;
		if (!small(el)) return false;
		for (let up = el.parentElement, i = 0; up && i < 5; up = up.parentElement, i++) { const row = [...up.querySelectorAll("input")].filter(same).length; if (row >= 3) return row <= 19; }      // more of them is a puzzle, and no number
		return false;
	};
	/** For a field that says nothing about itself: the short text right around it. */
	const around = (el) => { for (let up = el.parentElement, i = 0; up && i < 6; up = up.parentElement, i++) { const text = plain(up.textContent); if (text.length >= 6) return text.length <= 400 ? text : ""; } return ""; };
	const secret = (el) => {
		if (!field(el)) return false;
		let is = el.type === "password" || el.hasAttribute(mark) || /one-time-code|cc-(?!name|type|exp)|password/i.test(el.getAttribute("autocomplete") || "");
		if (!is && el.type !== "search" && el.type !== "email") {
			const label = [el.getAttribute("aria-label"), labelOf(el), named(el, "aria-labelledby"), el.getAttribute("placeholder"), el.title].map(plain).join(" ").trim(), said = [label, plain(el.name), plain(el.id), named(el, "aria-describedby")].join(" ");
			is = words.test(said) || el.inputMode === "numeric" && /\bcode\b/i.test(said) && !/\b(post|postal|zip|promo|discount|gift|area|country) ?code\b/i.test(said) || (!label || /digit|character|\bchar\b|\bbox\b|\bpart\b|ziffer|chiffre|d[íi]gito|\d/i.test(label)) && boxed(el) || !label && words.test(around(el));
		}
		if (is && !el.hasAttribute(mark)) el.setAttribute(mark, "");
		return is;
	};
	const every = (root, see) => { for (const el of root.querySelectorAll("*")) { see(el); if (el.shadowRoot) every(el.shadowRoot, see); } };
	/** @returns a function that takes out of a text what stands in the secret fields: some pages repeat it. */
	const cover = () => {
		const hidden = [];
		every(document, (el) => { if (hidden.length < 40 && secret(el)) { const value = String(el.value || "").trim(); if (value.length >= 4 && value.length <= 200) hidden.push(/^[\d\s-]+$/.test(value) ? new RegExp(value.replace(/\D/g, "").split("").join("[\\s-]?"), "g") : value); } });
		return (text) => hidden.reduce((all, one) => typeof one === "string" ? all.split(one).join("(hidden)") : all.replace(one, "(hidden)"), String(text ?? ""));
	};
	const tidy = (text, length) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, length);
	/** Part of a search: one or two fields that say so, and nothing else to send. */
	const isSearch = (el) => (() => { const form = el.form ?? el.closest?.("form"), box = el.closest?.('[role="search"]') ?? form; if (!box || (form?.getAttribute("method") || "get").toLowerCase() !== "get" || box.querySelector('input[type="password"],input[type="file"],input[type="email"],input[type="tel"],textarea:not([name="q"])')) return false; const fields = [...box.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]),textarea')]; return fields.length > 0 && fields.length <= 2 && (box.matches('[role="search"]') || fields.some((f) => f.type === "search" || /^(q|s|query|search|keywords?|term|suche|suchbegriff)$/i.test(f.name) || /^(search|suche|suchen|rechercher|buscar)\b/i.test(f.getAttribute("aria-label") || f.placeholder || ""))); })();
	return { field, labelOf, secret, every, cover, tidy, isSearch };
}

/** @returns the script as text: works under every content policy, and brings the helper along. */
export const inPage = (script, options) => `(${script})(${JSON.stringify(options ?? null)}, (${helper})(${JSON.stringify(MARK)}))`;

// ---- for the agent ----

/**
 * What can be seen here, for the agent. An element keeps its number as long as it is there. Only what is in view or close
 * to it is listed: a long page costs no more than a short one.
 */
export function look({ maxElements, textLimit, next, find }, { field, labelOf, secret, cover, tidy, isSearch }) {
	const sel = 'a[href], button, input, select, textarea, summary, [role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="combobox"],[role="menuitem"],[role="tab"],[role="switch"],[role="option"],[contenteditable="true"],[contenteditable=""],[onclick]';
	const all = [], collect = (root) => { for (const el of root.querySelectorAll("*")) { if (all.length >= 4000) return; if (el.matches(sel)) all.push(el); if (el.shadowRoot) collect(el.shadowRoot); } };
	collect(document);
	const covered = cover();
	const short = (href) => { try { const to = new URL(href, location.href); if (!/^https?:$/.test(to.protocol)) return href.slice(0, 60); const path = to.pathname + (to.search.length > 24 ? "?…" : to.search) + (to.pathname === location.pathname ? to.hash.slice(0, 30) : ""); return (to.origin === location.origin ? path : to.host + (path === "/" ? "" : path)).slice(0, 70); } catch { return String(href).slice(0, 60); } };
	const items = [], numbers = new Set(), links = new Map(); let more = 0;
	/** Whether a click in the middle of an element reaches it. */
	const reached = (el, box) => { let top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); while (top?.shadowRoot) { const inner = top.shadowRoot.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); if (!inner || inner === top) break; top = inner; } return top === el; };
	/** Something to press that shows only a symbol: what its makers call it. */
	const hintOf = (el) => {
		const icon = el.querySelector("svg title")?.textContent || el.getAttribute("data-testid") || el.getAttribute("data-icon") || (el.querySelector("use")?.getAttribute("href") || el.querySelector("use")?.getAttribute("xlink:href") || "").split("#")[1] || el.id || (typeof el.className === "string" ? el.className.split(/\s+/).find((c) => /search|menu|close|cart|basket|user|account|login|play|pause|next|prev|back|share|download|upload|delete|edit|more|option|filter|sort|setting|like|heart|star|send|plus|minus|zoom|language|help/i.test(c)) : "") || "";
		return tidy(icon.replace(/[_\-.:/]+/g, " ").split(" ").filter((word) => !/\d.*[a-z]|[a-z].*\d/i.test(word) && word.length < 24).join(" "), 40);
	};
	for (const real of all) {
		if (real.closest("[inert]")) continue;
		let el = real, box = el.getBoundingClientRect(); const small = () => box.width < 6 || box.height < 6, kind = (real.getAttribute("type") || "").toLowerCase();
		const shown = (one) => !one.checkVisibility || one.checkVisibility({ checkVisibilityCSS: true });
		// Many sites draw their own box, switch or magnifying glass and hide the real field: then its label is what one clicks.
		if (real.labels?.length && kind !== "hidden" && (!shown(el) || small() || box.right <= 0 || box.bottom + scrollY <= 0 || el.checkVisibility && !el.checkVisibility({ checkOpacity: true }) && !reached(el, box))) {
			const label = [...real.labels].find((one) => shown(one) && one.getBoundingClientRect().width >= 6 && one.getBoundingClientRect().height >= 6);
			if (!label) continue;
			el = label; box = el.getBoundingClientRect();
		}
		if (!shown(el) || small()) continue;
		// Without colour, but still what a click reaches: a field under a symbol, for example.
		if (el === real && el.checkVisibility && !el.checkVisibility({ checkOpacity: true }) && !reached(el, box)) continue;
		const tag = real.tagName.toLowerCase(), type = kind, form = tag === "input" || tag === "textarea" || tag === "select";
		// A field is called by its label, never by what stands in it.
		const name = covered(tidy(real.getAttribute("aria-label") || form && labelOf(real) || (form ? "" : real.innerText) || real.getAttribute("placeholder") || real.getAttribute("title") || real.querySelector?.("img[alt]")?.alt || (["submit", "button", "reset"].includes(type) ? real.value : "") || (form ? real.getAttribute("name") : ""), 90)), hint = name ? "" : hintOf(real);
		if (!name && real.tabIndex < 0 && real.closest('[aria-hidden="true"]')) continue;      // a helper of the page, for nobody to press
		const href = (real.getAttribute("href") || "").slice(0, 2000) || undefined;
		if (find) { if (!(name + " " + hint + " " + (href ?? "")).toLowerCase().includes(find)) continue; }
		else if (box.bottom < -innerHeight * 0.25 || box.top > innerHeight * 1.5 || box.right < 0 || box.left > innerWidth) { more++; continue; }
		// The same link twice, as a picture and as its title, is one.
		if (tag === "a" && href) { const known = links.get(href); if (known !== undefined && (!name || known.includes(name))) continue; links.set(href, (known ?? "") + "|" + name); }
		if (items.length >= maxElements) { more++; continue; }
		let ref = el.getAttribute("data-dshref");
		if (!/^@e\d{1,6}$/.test(ref || "") || numbers.has(ref)) { ref = "@e" + next++; el.setAttribute("data-dshref", ref); }
		numbers.add(ref);
		const role = real.getAttribute("role") || (tag === "a" ? "link" : tag === "input" ? "input:" + (type || "text") : tag), toggles = type === "checkbox" || type === "radio" || /^(checkbox|radio|switch)$/.test(role), hidden = secret(real);
		items.push({
			ref, role, name, hint: hint || undefined,
			value: hidden ? undefined : tag === "select" ? tidy(real.selectedOptions?.[0]?.text, 60) || undefined : field(real) ? covered(String(real.value || "").slice(0, 120)) || undefined : undefined,
			hidden: hidden && !!real.value || undefined,
			checked: toggles ? (real.checked ?? real.getAttribute("aria-checked") === "true") : undefined,
			href: href && short(href), rawHref: href, tag, type: type || undefined,
			password: type === "password" || undefined, download: real.hasAttribute("download") || undefined, inForm: !!real.form || undefined, search: isSearch(real) || undefined, about: covered(String(el.closest('[role="dialog"],[role="alertdialog"],dialog,[aria-modal="true"]')?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 400)) || undefined, hasOnclick: real.hasAttribute("onclick") || undefined,
		});
	}
	const root = document.querySelector("main") || document.body;
	return { title: document.title.slice(0, 200), url: location.href.slice(0, 1000), doc: performance.timeOrigin, items, more, next, text: find ? "" : covered((root?.innerText ?? "").replace(/[ \t\u00a0]+/g, " ").replace(/\n\s*\n+/g, "\n").slice(0, textLimit)) };
}

/** Gives the element with the caret a number, if it has none. */
export function caretRef(next) {
	let el = document.activeElement;
	while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
	if (!el || el === document.body || el === document.documentElement || el.tagName === "IFRAME") return null;
	const ref = el.getAttribute("data-dshref");
	if (ref && document.querySelectorAll(`[data-dshref="${CSS.escape(ref)}"]`).length === 1) return ref;
	el.setAttribute("data-dshref", "@e" + next);
	return "@e" + next;
}

/** What one element is, before something is done with it. */
export function probe(el) {
	el = el.tagName === "LABEL" && el.control || el;      // what a label stands for
	const safely = (read) => { try { return read(); } catch { return ""; } };
	const form = /^(input|textarea|select)$/i.test(el.tagName), label = form && el.labels?.[0] ? [...el.labels[0].childNodes].filter((n) => n !== el && !(n.contains && n.contains(el))).map((n) => n.textContent).join(" ") : "";
	return {
		tag: el.tagName.toLowerCase(), type: el.getAttribute("type") || "", role: el.getAttribute("role") || "",
		password: el.getAttribute("type") === "password" || el.type === "password", download: el.hasAttribute("download"), inForm: !!el.form, search: (() => { const form = el.form ?? el.closest?.("form"), box = el.closest?.('[role="search"]') ?? form; if (!box || (form?.getAttribute("method") || "get").toLowerCase() !== "get" || box.querySelector('input[type="password"],input[type="file"],input[type="email"],input[type="tel"],textarea:not([name="q"])')) return false; const fields = [...box.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]),textarea')]; return fields.length > 0 && fields.length <= 2 && (box.matches('[role="search"]') || fields.some((f) => f.type === "search" || /^(q|s|query|search|keywords?|term|suche|suchbegriff)$/i.test(f.name) || /^(search|suche|suchen|rechercher|buscar)\b/i.test(f.getAttribute("aria-label") || f.placeholder || ""))); })(), href: (el.getAttribute("href") || "").slice(0, 2000), hasOnclick: el.hasAttribute("onclick"),
		about: String(el.closest('[role="dialog"],[role="alertdialog"],dialog,[aria-modal="true"]')?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
		// A box for messages, where Enter sends. It says so itself, or there is a button for it close by. In any other box of several lines Enter is a new line.
		composes: safely(() => {
			if (!(el.isContentEditable || el.tagName === "TEXTAREA" || el.getAttribute("role") === "textbox")) return false;
			const says = /(?<![\p{L}])(message|reply|respond|comment|post|chat|compose|mail|tweet|send|ask|nachricht|antwort\w*|kommentar|schreib\w*|message|répon\w*|commentaire|mensaje|responder|comentario)(?![\p{L}])/iu, sends = /^(send|post|reply|comment|tweet|publish|submit|senden|absenden|antworten|posten|envoyer|publier|enviar|publicar)(?![\p{L}])/iu;
			if (says.test([el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("data-placeholder"), el.getAttribute("aria-placeholder"), el.title, el.id, el.getAttribute("name"), label].join(" ").replace(/[_-]+/g, " "))) return true;
			for (let up = el.parentElement, i = 0; up && i < 7; up = up.parentElement, i++) for (const one of [...up.querySelectorAll('button,[role="button"],input[type="submit"]')].slice(0, 60)) if (sends.test((one.getAttribute("aria-label") || one.innerText || one.title || one.value || "").replace(/^[^\p{L}]+/u, "").trim())) return true;
			return false;
		}) === true,
		// Where it leads or sends to. An approval is for this, too.
		target: safely(() => String(el.form ? `${(el.getAttribute("formmethod") || el.form.method || "get").toLowerCase()} ${el.hasAttribute("formaction") ? el.formAction : new URL(el.form.getAttribute("action") || "", document.baseURI).href}` : el.href ?? "").slice(0, 2000)),
		name: (el.getAttribute("aria-label") || (form ? label || el.getAttribute("placeholder") || (/^(submit|button|reset)$/i.test(el.type) ? el.value : "") || el.getAttribute("name") : el.innerText) || el.getAttribute("title") || "").replace(/\s+/g, " ").trim().slice(0, 80),
	};
}

export function pageText(_options, { cover }) { return cover()(((document.querySelector("main") || document.body)?.innerText ?? "").slice(0, 2_000_000)); }

export function extractData({ textLimit }, { cover, tidy }) {
	const covered = cover(), all = (selector, count) => [...document.querySelectorAll(selector)].slice(0, count), root = document.querySelector("main") || document.body, meta = {};
	for (const m of all("meta[name],meta[property]", 200)) { const k = m.getAttribute("name") || m.getAttribute("property"); if (/^(description|author|date|og:(title|description|type|site_name)|article:.*time|product:.*)$/i.test(k || "")) meta[k.slice(0, 60)] = (m.getAttribute("content") || "").slice(0, 200); }
	return {
		headings: all("h1,h2,h3", 60).map((h) => covered(tidy(h.innerText, 200))).filter(Boolean),
		links: all("a[href]", 400).map((a) => ({ text: covered(tidy(a.innerText, 100)), href: a.href.slice(0, 400) })).filter((l) => l.text).slice(0, 50),
		tables: all("table", 5).map((t) => covered((t.innerText || "").slice(0, 2000))), meta,
		jsonLd: all('script[type="application/ld+json"]', 3).map((s) => (s.textContent || "").replace(/\s+/g, " ").slice(0, 1500)),
		text: covered((root?.innerText ?? "").slice(0, textLimit)),
	};
}

// ---- for people ----

/** Marks the secret fields, also when nobody has typed in them yet. */
export function markSecrets(_options, { every, secret }) { every(document, secret); return true; }

/** For a picture: marks the secret fields, and every element that repeats what stands in one, such as the preview of a card. */
export function markForPicture({ echo }, { every, secret, cover }) {
	every(document, secret);
	const covered = cover();
	let marked = 0;
	every(document, (el) => {
		const repeats = [...el.childNodes].some((node) => { if (node.nodeType !== 3) return false; const text = node.data.trim(); return text.length >= 4 && text.length < 5000 && covered(text) !== text; }) || el.childElementCount > 0 && el.childElementCount <= 24 && el.textContent.length < 200 && covered(el.textContent) !== el.textContent;
		if (repeats) el.setAttribute(echo, ""); else if (el.hasAttribute(echo)) el.removeAttribute(echo);
		if (repeats || el.type !== "password" && secret(el)) marked++;
	});
	return marked;
}

/** Runs in every frame: where a tap needs something from the device. */
export function collectFields(_options, { secret }) {
	const found = [], fields = ["text", "email", "number", "tel", "url", "search", "password"], pickers = ["date", "time", "datetime-local", "month", "week", "color", "file"];
	let looked = 0;
	const kindOf = (el) => {
		const tag = el.tagName;
		if (tag === "SELECT") return el.multiple || el.size > 1 ? null : "select";
		if (tag === "TEXTAREA") return "multiline";
		if (tag === "INPUT") {
			const type = (el.getAttribute("type") || "text").toLowerCase(), hint = (el.getAttribute("autocomplete") || "").toLowerCase();
			if (type === "text" && (hint.includes("one-time-code") || el.inputMode === "numeric")) return "code";
			return fields.includes(type) || pickers.includes(type) ? type : ["button", "submit", "reset", "checkbox", "radio", "range", "image", "hidden"].includes(type) ? null : "text";
		}
		return el.isContentEditable && !el.parentElement?.isContentEditable ? "multiline" : null;
	};
	const add = (el, facts) => {
		const box = el.getBoundingClientRect();
		if (box.width < 4 || box.height < 4 || box.bottom <= 0 || box.right <= 0 || box.top >= innerHeight || box.left >= innerWidth) return;
		const x = Math.min(innerWidth - 1, Math.max(0, box.left + box.width / 2)), y = Math.min(innerHeight - 1, Math.max(0, box.top + box.height / 2));
		let top = document.elementFromPoint(x, y);
		while (top?.shadowRoot) { const inner = top.shadowRoot.elementFromPoint(x, y); if (!inner || inner === top) break; top = inner; }
		if (top && top !== el && !el.contains(top) && !top.contains(el)) return;                 // something lies over it
		found.push({ x: box.left, y: box.top, width: box.width, height: box.height, ...facts });
	};
	const walk = (root) => {
		for (const el of root.querySelectorAll("*")) {
			if (++looked > 6000 || found.length >= 80) return;
			if (el.shadowRoot) walk(el.shadowRoot);
			if (!(["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || el.isContentEditable)) continue;
			if (el.disabled || el.readOnly) continue;
			const kind = kindOf(el), hint = (el.getAttribute("autocomplete") || "").toLowerCase();
			if (!kind) continue;
			// What the page asks of a keyboard, for a device that has one of its own.
			const literal = el.getAttribute("autocorrect") === "off" || el.getAttribute("spellcheck") === "false" || /username|one-time-code|email|off/.test(hint) || kind === "code" || secret(el);
			const facts = { kind, ...(el.inputMode ? { mode: el.inputMode } : {}), ...(literal ? { literal: true } : {}), ...(kind === "number" && el.min !== "" && Number(el.min) < 0 ? { negative: true } : {}) };
			add(el, facts);
			for (const label of el.labels ?? []) if (!label.contains(el)) add(label, facts);
		}
	};
	walk(document);
	return found;
}

/** Runs in one frame: what is at this place, by its own name, and whether the device has to help. */
export function lookAt([x, y]) {
	let el = document.elementFromPoint(x, y);
	while (el?.shadowRoot) { const inner = el.shadowRoot.elementFromPoint(x, y); if (!inner || inner === el) break; el = inner; }
	if (!el) return null;
	const control = el.closest("label")?.control ?? el.closest("a,button,input,select,textarea,summary,[role],[contenteditable]"), own = control ?? el;
	if (own.tagName === "IFRAME") return { frame: true, target: own };
	const box = own.getBoundingClientRect(), type = (own.getAttribute("type") || "").toLowerCase(), form = ["INPUT", "TEXTAREA", "SELECT"].includes(own.tagName);
	// The name of a field is its label, never what stands in it.
	const name = (own.getAttribute("aria-label") || (form ? (own.labels?.[0] ? [...own.labels[0].childNodes].filter((n) => n !== own && !n.contains?.(own)).map((n) => n.textContent).join(" ") : "") || own.getAttribute("placeholder") || own.getAttribute("name") || (["submit", "button", "reset"].includes(type) ? own.value : "") : own.innerText) || own.getAttribute("title") || own.getAttribute("alt") || "").replace(/\s+/g, " ").trim().slice(0, 80);
	// Something to press is something to press, whatever the page's style says about the mouse over it: a finger may tap it twice.
	const pressed = control && (["A", "BUTTON", "SUMMARY"].includes(own.tagName) || ["button", "submit", "reset", "checkbox", "radio", "image"].includes(type) || /^(button|link|checkbox|radio|switch|tab|menuitem|option|gridcell)$/.test(own.getAttribute("role") || ""));
	const what = { cursor: pressed ? "pointer" : getComputedStyle(el).cursor, tag: own.tagName.toLowerCase(), type, name, x: box.left, y: box.top, width: box.width, height: box.height };
	if (own.tagName === "SELECT" && !own.disabled) return { ...what, target: own, select: { multiple: own.multiple, inline: own.multiple || own.size > 1, options: [...own.options].slice(0, 2000).map((o, i) => ({ value: String(i), label: (o.label || o.text).trim().slice(0, 300), ...(o.parentElement.tagName === "OPTGROUP" ? { group: o.parentElement.label.slice(0, 300) } : {}), selected: o.selected, disabled: o.disabled || o.parentElement.disabled === true })) } };
	if (own.tagName === "INPUT" && !own.disabled && !own.readOnly && ["date", "time", "datetime-local", "month", "week", "color"].includes(type)) return { ...what, target: own, value: { value: own.value, min: own.min || undefined, max: own.max || undefined } };
	return what;
}

/** Runs in every frame: whether the caret is in a field here, and marks it if what is typed there is secret. */
export function focusedField(_options, { labelOf, secret, tidy }) {
	let el = document.activeElement;
	while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
	if (!el || el === document.body || el.tagName === "IFRAME" || !document.hasFocus()) return null;
	const editable = el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "INPUT" && !["button", "submit", "reset", "checkbox", "radio", "range", "image", "file"].includes(el.type);
	return editable ? { secret: secret(el), name: tidy(el.getAttribute("aria-label") || labelOf(el) || el.getAttribute("placeholder") || el.getAttribute("name"), 60) } : null;
}

export function selectedText(_options, { secret }) {
	let el = document.activeElement;
	while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
	if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT") && typeof el.selectionStart === "number") return secret(el) ? "" : el.value.slice(el.selectionStart, el.selectionEnd);
	return String(getSelection() ?? "");
}

// ---- on the PC: nothing that a page answers is trusted ----

const text = (value, length) => typeof value === "string" ? value.slice(0, length) : "";
const number = (value) => Number.isFinite(value) ? value : 0;
const KINDS = new Set(["text", "multiline", "password", "email", "number", "tel", "url", "search", "code", "select", "date", "time", "datetime-local", "month", "week", "color", "file"]);
const MODES = new Set(["none", "text", "decimal", "numeric", "tel", "search", "email", "url"]);

/** @returns the answer of `look`, with everything in the form and size that it should have. */
export function cleanLook(snap, next) {
	const items = Array.isArray(snap?.items) ? snap.items.slice(0, 400) : [];
	return {
		title: text(snap?.title, 200), url: text(snap?.url, 1000), doc: number(snap?.doc), more: number(snap?.more), text: text(snap?.text, 100_000), next: Math.min(999_999, Math.max(next, number(snap?.next))),
		items: items.filter((it) => it && /^@e\d{1,6}$/.test(it.ref)).map((it) => ({
			ref: it.ref, role: text(it.role, 40), name: text(it.name, 90), hint: text(it.hint, 40) || undefined, value: text(it.value, 120) || undefined, hidden: it.hidden === true || undefined, checked: typeof it.checked === "boolean" ? it.checked : undefined,
			href: text(it.href, 70) || undefined, rawHref: text(it.rawHref, 2000) || undefined, tag: text(it.tag, 40), type: text(it.type, 40) || undefined,
			password: it.password === true || undefined, download: it.download === true || undefined, inForm: it.inForm === true || undefined, search: it.search === true || undefined, about: text(it.about, 400) || undefined, hasOnclick: it.hasOnclick === true || undefined,
		})),
	};
}

/** @returns the answer of `collectFields`, moved to where its frame is. */
export function cleanFields(fields, at) {
	if (!Array.isArray(fields)) return [];
	return fields.slice(0, 80).filter((one) => one && KINDS.has(one.kind) && [one.x, one.y, one.width, one.height].every(Number.isFinite)).map((one) => ({
		x: Math.round(one.x + at.x), y: Math.round(one.y + at.y), width: Math.round(one.width), height: Math.round(one.height), kind: one.kind,
		...(MODES.has(one.mode) ? { mode: one.mode } : {}), ...(one.literal === true ? { literal: true } : {}), ...(one.negative === true ? { negative: true } : {}),
	}));
}
