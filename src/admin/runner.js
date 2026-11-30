// src/admin/runner.js
//
// Runs a catalog command (src/admin/catalog.js) for the web admin: the same
// code as /admin and /mod on Telegram, with its replies captured and returned
// to the page. Commands that change things are written to the audit log, from
// either place (auditCommand).

import { COMMANDS, GROUPS, MOD_COMMANDS, findCommand } from './catalog.js';

export { GROUPS };
import { startCapture, endCapture } from '../lib/telegram.js';
import { AdminError, resolveUser } from './service.js';

let runs = 0;

/** Builds "/admin cmd …" text from the form values, resolving users to uuids. */
async function commandLine(env, c, values, role) {
	const parts = [];
	for (const a of c.args) {
		let v = values?.[a.name];
		v = v === undefined || v === null ? '' : String(v).trim();
		if (!v) {
			if (a.optional) continue;
			throw new AdminError(400, `missing_${a.name}`);
		}
		if (a.kind === 'user') {
			const id = await resolveUser(env, v);
			if (!id) throw new AdminError(404, 'user_not_found');
			v = id;
		} else if (a.kind === 'number') {
			if (!/^-?\d+$/.test(v)) throw new AdminError(400, `bad_${a.name}`);
		} else if (a.kind === 'room') {
			v = v.replace(/\s+/g, '');
		}
		parts.push(v);
	}
	const viaMod = role !== 'admin' || c.source === 'mod';
	return `${viaMod ? '/mod' : '/admin'} ${c.cmd}${parts.length ? ' ' + parts.join(' ') : ''}`;
}

async function dispatch(env, text, chatId, actorUser) {
	const token = env.BOT_TOKEN;
	const cmd = text.split(' ')[1]?.toLowerCase();
	if (text.startsWith('/mod') && MOD_COMMANDS.has(cmd)) {
		const { handleMod } = await import('../handlers/mod.js');
		return handleMod(text, chatId, env, token, actorUser);
	}
	const { handleAdmin } = await import('../handlers/admin/main.js');
	return handleAdmin(text.replace(/^\/mod /, '/admin '), chatId, env, token, actorUser);
}

/**
 * Runs `cmd` with `values` for `actor` ({ id, role }). Or, with `callback`,
 * presses one of the buttons an earlier run returned (admin_… pagination).
 * @returns {{ command, messages: [{kind, text, parseMode, buttons}] }}
 */
export async function runCommand(env, actor, { cmd, values = {}, callback = null } = {}) {
	if (!actor?.role) throw new AdminError(403, 'staff_only');
	const { getUser } = await import('../lib/db.js');
	const actorUser = await getUser(env, actor.id);
	const id = `${Date.now().toString(36)}${(runs++).toString(36)}`;
	const chat = startCapture(id);
	let text;
	let c = null;
	let messages = [];
	try {
		if (callback) {
			if (actor.role !== 'admin' || !/^admin_[\w-]+$/.test(callback)) throw new AdminError(400, 'unsupported_button');
			text = callback;
			await dispatch(env, text, chat, actorUser);
		} else {
			c = findCommand(String(cmd || '').toLowerCase());
			if (!c || c.legacy) throw new AdminError(404, 'unknown_command');
			if (c.role === 'admin' && actor.role !== 'admin') throw new AdminError(403, 'admin_only');
			if (c.web === 'native') throw new AdminError(400, 'use_the_user_panel');
			text = await commandLine(env, c, values, actor.role);
			await dispatch(env, text, chat, actorUser);
		}
	} finally {
		messages = endCapture(id);
	}
	if (c) await auditCommand(env, actor.id, c, text, 'web');
	return { command: text, messages };
}

/**
 * Writes a staff command that changes things to the audit log (Telegram and web).
 * Lookups aren't logged.
 */
export async function auditCommand(env, actorId, c, text, via) {
	if (!c?.confirm) return;
	const parts = String(text).split(' ').slice(2);
	const userArg = c.args.findIndex((a) => a.kind === 'user');
	const target = userArg >= 0 ? parts[userArg] || null : null;
	await env.DB.prepare('INSERT INTO admin_audit (actor_id, action, target_id, details, created_at) VALUES (?, ?, ?, ?, ?)')
		.bind(String(actorId), `cmd:${c.cmd}`, target && /^[0-9a-f-]{36}$/i.test(target) ? target : null, JSON.stringify({ command: String(text).slice(0, 300), via }), Date.now())
		.run()
		.catch((e) => console.error('[AUDIT]', e?.message));
}

/** The catalog as the web page shows it, for this role. */
export function catalogFor(role) {
	return COMMANDS.filter((c) => !c.legacy && (role === 'admin' || c.role === 'mod')).map((c) => ({
		cmd: c.cmd,
		group: c.group,
		role: c.role,
		args: c.args,
		desc: c.desc,
		confirm: c.confirm || null,
		native: c.web === 'native',
	}));
}
