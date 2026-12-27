// src/lib/log.js
//
// Logs must not say who someone is or what they wrote. Code shouldn't log such things in
// the first place; this is the safety net: whatever goes to the console loses its account
// ids, Telegram ids, emails, addresses and tokens. index.js switches it on for both platforms.

const PATTERNS = [
	[/\b(?:bot|fed|cli|sess|session)_[A-Za-z0-9-]{16,}/g, '[token]'],
	[/\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '[token]'], // a Telegram bot's
	[/([?&](?:token|code|key|secret)=)[^&\s"']+/gi, '$1[hidden]'],
	[/[^\s@"'<>:=]+@[^\s@"'<>]+\.[a-z]{2,}/gi, '[email]'],
	[/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]'],
	[/\bu_[a-z0-9]{6,}\b/gi, '[id]'],
	[/\b[0-9a-f]{24,}\b/gi, '[id]'],
	[/-?(?<![\d.])\d{7,}(?![\d.])/g, '[id]'],
	[/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]'],
];

export function scrub(value) {
	let s;
	if (typeof value === 'string') s = value;
	else if (value instanceof Error) s = value.stack || String(value);
	else if (value && typeof value === 'object') {
		try {
			s = JSON.stringify(value);
		} catch {
			s = '[object]';
		}
	} else return value;
	for (const [find, put] of PATTERNS) s = s.replace(find, put);
	return s;
}

const DONE = Symbol.for('puretalk.quiet_console');

export function quietConsole(target = console) {
	if (target[DONE]) return;
	target[DONE] = true;
	for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
		const write = target[level].bind(target);
		target[level] = (...args) => write(...args.map(scrub));
	}
}
