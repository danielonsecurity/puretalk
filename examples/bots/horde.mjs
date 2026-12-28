// examples/bots/horde.mjs
//
// Minimal AI Horde text client for room bots: submit -> poll -> text.
// Free and NSFW-capable (community-run workers). No token budget like Groq; the
// only real limit is queue priority, which a registered HORDE_KEY improves.
//
// It identifies itself honestly (Client-Agent + a descriptive User-Agent); the
// Horde's Cloudflare blocks only anonymous scraper signatures (e.g. python-urllib),
// not normal HTTP clients.

const HORDE_BASE = 'https://aihorde.net/api/v2';
const AGENT = 'puretalk-bot:1.0:https://puretalk.chat';
const UA = 'puretalk-bot/1.0 (+https://puretalk.chat)';

function headers(apiKey) {
	return {
		'Content-Type': 'application/json',
		accept: 'application/json',
		apikey: apiKey || '0000000000',
		'Client-Agent': AGENT,
		'User-Agent': UA,
	};
}

/** Returns the names of online text models whose name contains one of `preferred`
 *  (in that order of preference). Empty list = let the Horde pick any worker. */
export async function hordeModels(preferred = [], fetchImpl = globalThis.fetch) {
	try {
		const res = await fetchImpl(`${HORDE_BASE}/status/models?type=text`, { headers: headers() });
		if (!res.ok) return [];
		const list = await res.json();
		const names = Array.isArray(list) ? list.map((m) => m.name || '') : [];
		const out = [];
		for (const want of preferred) {
			for (const n of names) if (n.toLowerCase().includes(want.toLowerCase()) && !out.includes(n)) out.push(n);
		}
		return out;
	} catch {
		return [];
	}
}

/** Submit one prompt, poll until done, return { text, model, ms }. Throws on failure
 *  or timeout. `stop` are stop-sequences; `models` empty = any worker. */
export async function hordeComplete({
	apiKey = '0000000000',
	prompt,
	models = [],
	nsfw = false,
	maxTokens = 400,
	maxContext = 4096,
	temperature = 0.9,
	repPen = 1.08,
	stop = [],
	timeoutMs = 120_000,
	pollMs = 4_000,
	fetchImpl = globalThis.fetch,
} = {}) {
	const body = {
		prompt,
		params: {
			max_length: maxTokens,
			max_context_length: maxContext,
			temperature,
			rep_pen: repPen,
			stop_sequence: stop,
		},
		nsfw,
		trusted_workers: false,
		models,
	};
	const sub = await fetchImpl(`${HORDE_BASE}/generate/text/async`, {
		method: 'POST',
		headers: headers(apiKey),
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(20_000),
	});
	if (!sub.ok) throw new Error(`horde submit HTTP ${sub.status}: ${(await sub.text().catch(() => '')).slice(0, 200)}`);
	const { id } = await sub.json();
	if (!id) throw new Error('horde: no job id in response');

	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		await new Promise((r) => setTimeout(r, pollMs));
		const st = await fetchImpl(`${HORDE_BASE}/generate/text/status/${id}`, {
			headers: headers(apiKey),
			signal: AbortSignal.timeout(20_000),
		}).catch(() => null);
		if (!st || !st.ok) continue;
		const data = await st.json().catch(() => null);
		if (data && data.done && Array.isArray(data.generations) && data.generations.length) {
			const g = data.generations[0];
			return { text: g.text || '', model: g.model || '?', ms: Date.now() - start };
		}
	}
	throw new Error(`horde: no result in ${Math.round(timeoutMs / 1000)}s (queue congested? set a registered HORDE_KEY)`);
}
