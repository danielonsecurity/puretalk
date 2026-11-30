// src/platform/web/format.js
//
// Converts Bot API text (plain / HTML / legacy Markdown) into the Telegram
// HTML subset, which is the single format the web client renders. The client
// still sanitizes with an allow-list; this module only normalizes.

export function escapeHtml(s) {
	return String(s ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export function htmlToPlain(html) {
	return String(html ?? '')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<[^>]*>/g, '')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&');
}

const SAFE_URL = /^(https?:|tg:|mailto:)/i;

function linkTag(label, url) {
	const href = url.trim();
	if (!SAFE_URL.test(href)) return label;
	return `<a href="${escapeHtml(href)}">${label}</a>`;
}

/**
 * Telegram legacy Markdown: *bold* _italic_ `code` ```pre``` [text](url), with
 * backslash escapes for _ * ` [
 */
export function markdownToHtml(md) {
	const src = String(md ?? '');
	let out = '';
	let i = 0;
	const n = src.length;

	const readUntil = (start, delim) => {
		const end = src.indexOf(delim, start);
		return end === -1 ? null : end;
	};

	while (i < n) {
		const c = src[i];
		if (c === '\\' && i + 1 < n && '_*`['.includes(src[i + 1])) {
			out += escapeHtml(src[i + 1]);
			i += 2;
			continue;
		}
		if (src.startsWith('```', i)) {
			const end = readUntil(i + 3, '```');
			if (end !== null) {
				let body = src.slice(i + 3, end);
				body = body.replace(/^[a-zA-Z0-9_+-]*\n/, '');
				out += `<pre>${escapeHtml(body)}</pre>`;
				i = end + 3;
				continue;
			}
		}
		if (c === '`') {
			const end = readUntil(i + 1, '`');
			if (end !== null) {
				out += `<code>${escapeHtml(src.slice(i + 1, end))}</code>`;
				i = end + 1;
				continue;
			}
		}
		if (c === '*' || c === '_') {
			const end = readUntil(i + 1, c);
			if (end !== null && end > i + 1) {
				const tag = c === '*' ? 'b' : 'i';
				out += `<${tag}>${markdownToHtml(src.slice(i + 1, end))}</${tag}>`;
				i = end + 1;
				continue;
			}
		}
		if (c === '[') {
			const close = readUntil(i + 1, '](');
			if (close !== null) {
				const urlEnd = readUntil(close + 2, ')');
				if (urlEnd !== null) {
					out += linkTag(markdownToHtml(src.slice(i + 1, close)), src.slice(close + 2, urlEnd));
					i = urlEnd + 1;
					continue;
				}
			}
		}
		out += escapeHtml(c);
		i++;
	}
	return out;
}

/** MarkdownV2 is close enough to legacy for our strings; add ~strike~ and ||spoiler||. */
function markdownV2ToHtml(md) {
	const pre = String(md ?? '')
		.replace(/\|\|([^|]+)\|\|/g, '\u0001S$1\u0001s')
		.replace(/~([^~]+)~/g, '\u0001X$1\u0001x')
		.replace(/\\([_*\[\]()~`>#+\-=|{}.!])/g, (_, ch) => (ch === '_' || ch === '*' || ch === '`' || ch === '[' ? `\\${ch}` : ch));
	return markdownToHtml(pre)
		.replace(/\u0001S/g, '<tg-spoiler>')
		.replace(/\u0001s/g, '</tg-spoiler>')
		.replace(/\u0001X/g, '<s>')
		.replace(/\u0001x/g, '</s>');
}

export function toHtml(text, parseMode) {
	if (text === null || text === undefined) return '';
	const mode = String(parseMode || '').toLowerCase();
	if (mode === 'html') return String(text);
	if (mode === 'markdown') return markdownToHtml(text);
	if (mode === 'markdownv2') return markdownV2ToHtml(text);
	return escapeHtml(text);
}
