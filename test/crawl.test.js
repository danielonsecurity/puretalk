// Presses every button reachable from the main menu, as a web user and as a
// Telegram user, and fails on any crash. Catches handlers that only work on one
// platform (wrong id type, Telegram-only API, missing import, ...).
// CRAWL_LIST=1 npx vitest run test/crawl.test.js   prints every press.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHarness } from './harness.js';

let h;
let errors;
beforeEach(async () => {
	h = await createHarness();
	errors = [];
	const orig = console.error;
	vi.spyOn(console, 'error').mockImplementation((...args) => {
		const text = args.map((a) => (a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
		if (/TypeError|ReferenceError|SyntaxError|is not a function|is not defined|Cannot read|undefined/.test(text)) errors.push(text.slice(0, 600));
		if (process.env.CRAWL_VERBOSE) orig(...args);
	});
	vi.spyOn(console, 'log').mockImplementation(() => {});
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
	vi.restoreAllMocks();
	await h.close();
});

// Buttons that end the session or need a second real person/admin rights.
const SKIP = /delete|deactivate|logout|wipe|reset_account|confirm_del|ban_|report_|admin_|mod_|block_|nuke|purge|stars_(?!request)|buy_|pay_/i;
// Buttons that wait for typed input or switch the bot's language would derail the crawl.
// The event planner: one path through it (every step is tested in events.test.js).
const SKIP_FLOW = /^(tz_set_(?!0_)|ev_create$|ev_from_party$|ev_day_(?!1$)|ev_hr_(?!20$)|ev_min_(?!0$)|ev_act_(?!hangout$)|ev_rep_(?!none$)|edit_(nickname|bio|country|age|age_min|age_max)|contact_admin|club_create_init|blang_(?!en$)|lang_(?!en$))/;

function buttonsOf(markup) {
	return (markup?.inline_keyboard || []).flat().filter((b) => b.callback_data && !SKIP.test(b.callback_data) && !SKIP_FLOW.test(b.callback_data));
}

const SKIP_TEXT = /delete|report|block/i;

/** Current inline buttons and reply-keyboard labels the user can see. */
function visible(user) {
	const inline = [];
	let keyboard = [];
	if (user.tgId) {
		for (const c of user.calls()) {
			const m = c.body.reply_markup;
			if (m?.inline_keyboard) inline.push({ markup: m, messageId: c.body.message_id || c.result?.message_id });
			if (m?.keyboard) keyboard = m.keyboard.flat().map((b) => b.text || b);
			if (m?.remove_keyboard) keyboard = [];
		}
	} else {
		for (const m of user.botMessages()) if (m.reply_markup?.inline_keyboard) inline.push({ markup: m.reply_markup, messageId: m.message_id });
		const kb = user.events.filter((e) => e.type === 'reply_keyboard').at(-1);
		keyboard = (kb?.keyboard?.keyboard || kb?.keyboard || []).flat?.().map((b) => b.text || b) || [];
	}
	return { inline, keyboard };
}

/** Where a button is shown right now (latest message carrying it). */
function locate(user, data) {
	const { inline } = visible(user);
	for (let i = inline.length - 1; i >= 0; i--) {
		if (buttonsOf(inline[i].markup).some((b) => b.callback_data === data)) return inline[i].messageId;
	}
	return null;
}

async function press(user, step) {
	if (step.kind === 'kb') {
		await user.text(step.data);
		return true;
	}
	const mid = locate(user, step.data);
	if (mid == null) return false;
	const lastAnswer = () =>
		user.tgId ? user.calls('answerCallbackQuery').at(-1)?.body.text : user.answers().at(-1)?.text;
	for (let attempt = 0; attempt < 3; attempt++) {
		const before = user.tgId ? user.calls('answerCallbackQuery').length : user.answers().length;
		if (user.tgId) await user.click(step.data, mid);
		else await user.click(mid, step.data);
		const after = user.tgId ? user.calls('answerCallbackQuery').length : user.answers().length;
		// The router ignores state-changing taps within 800 ms of the previous one.
		if (after > before && /Processing/.test(lastAnswer() || '')) {
			await new Promise((r) => setTimeout(r, 850));
			continue;
		}
		break;
	}
	return true;
}

/**
 * Depth-first: a menu's buttons are pressed while it is still on screen. When a
 * button is gone (its menu was replaced), the crawl replays the path to it.
 */
async function crawl(user, { maxPresses = 300 } = {}) {
	const seen = new Set();
	const stack = [];
	const discover = (path) => {
		const { inline, keyboard } = visible(user);
		const found = [];
		for (const it of inline) for (const b of buttonsOf(it.markup)) found.push({ kind: 'cb', data: b.callback_data });
		for (const label of keyboard) if (typeof label === 'string' && !SKIP_TEXT.test(label)) found.push({ kind: 'kb', data: label });
		for (const f of found.reverse()) {
			const k = `${f.kind}:${f.data}`;
			if (seen.has(k)) continue;
			seen.add(k);
			stack.push({ ...f, path });
		}
	};

	await user.text('/start');
	discover([]);
	let presses = 0;
	let unreachable = 0;
	while (stack.length && presses < maxPresses) {
		const item = stack.pop();
		const before = errors.length;
		let ok = await press(user, item);
		if (!ok) {
			// Replays send /start a lot; the typing limit is for people (tested elsewhere).
			await h.db.prepare('DELETE FROM rate_limits').run().catch(() => {});
			await user.text('/start');
			for (const step of item.path) await press(user, step);
			ok = await press(user, item);
		}
		if (!ok) {
			if (process.env.CRAWL_LIST) process.stdout.write(`UNREACHABLE ${[...item.path.map((p) => p.data), item.data].join(' > ')} | last=${JSON.stringify((user.botMessages ? user.botMessages().at(-1)?.text : user.lastText())?.slice(0, 200))} | ${JSON.stringify(visible(user).inline.slice(-2).map((i) => buttonsOf(i.markup).map((b) => b.callback_data)))}\n`);
			unreachable++;
			continue;
		}
		presses++;
		if (process.env.CRAWL_LIST) {
			const v = visible(user);
			const ans = user.answers ? user.answers().at(-1)?.text : '';
			const last = user.botMessages ? user.botMessages().at(-1) : null;
			process.stdout.write(`${user.tgId ? 'TG' : 'WEB'} ${item.kind} ${item.data} -> ${v.inline.map((i) => buttonsOf(i.markup).length).join('/')} kb=${v.keyboard.length} ans=${ans} last=${last?.message_id}:${(last?.text || '').slice(0, 40).replace(/\n/g, ' ')}\n`);
		}
		for (let i = before; i < errors.length; i++) errors[i] = `[${[...item.path.map((p) => p.data), item.data].join(' > ')}] ${errors[i]}`;
		discover([...item.path, { kind: item.kind, data: item.data }]);
	}
	return { presses, seen: seen.size, unreachable };
}

describe('button crawl', () => {
	it('web user: every reachable button works', async () => {
		const web = await h.webUser({ profile: { nickname: 'Crawler' } });
		await h.db.prepare('UPDATE users SET coins = 5000 WHERE id = ?').bind(web.id).run();
		const r = await crawl(web);
		if (process.env.CRAWL_LIST) process.stdout.write(`WEB ${JSON.stringify(r)}\n`);
		expect(r.presses).toBeGreaterThan(80);
		expect(r.unreachable).toBe(0);
		expect(errors).toEqual([]);
	}, 180000);

	it('telegram user: every reachable button works', async () => {
		const tg = await h.telegramUser(4440001, { nickname: 'TgCrawler' });
		await h.db.prepare('UPDATE users SET coins = 5000 WHERE id = ?').bind(tg.id).run();
		const r = await crawl(tg);
		if (process.env.CRAWL_LIST) process.stdout.write(`TG ${JSON.stringify(r)}\n`);
		expect(r.presses).toBeGreaterThan(80);
		expect(r.unreachable).toBe(0);
		expect(errors).toEqual([]);
	}, 180000);
});
