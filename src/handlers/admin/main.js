// src/handlers/admin/main.js
import { sendMessageHTML } from './send.js';

export async function handleAdmin(text, chatId, env, token, user) {
	if (text.startsWith('admin_groups_page_')) {
		const page = text.split('_')[3];
		const { handleGroupAdmin } = await import('./groups.js');
		return handleGroupAdmin('groups', ['/admin', 'groups', page], chatId, env, token);
	}
	if (text.startsWith('admin_users_page_')) {
		const page = text.split('_')[3];
		const { handleUserAdmin } = await import('./users.js');
		return handleUserAdmin('users', ['/admin', 'users', page], chatId, env, token);
	}

	if (text.startsWith('admin_clubs_page_')) {
		const page = text.split('_')[3];
		const { handleGroupAdmin } = await import('./groups.js');
		return handleGroupAdmin('clubs', ['/admin', 'clubs', page], chatId, env, token);
	}
	if (text.startsWith('admin_clubinfo_')) {
		const payload = text.replace('admin_clubinfo_', '');
		const lastUnderscore = payload.lastIndexOf('_');
		const clubId = payload.substring(0, lastUnderscore);
		const page = payload.substring(lastUnderscore + 1);

		const { handleGroupAdmin } = await import('./groups.js');
		return handleGroupAdmin('clubinfo', ['/admin', 'clubinfo', clubId, page], chatId, env, token);
	}
	if (text.startsWith('admin_delclub_')) {
		const payload = text.replace('admin_delclub_', '');
		const lastUnderscore = payload.lastIndexOf('_');
		const clubId = payload.substring(0, lastUnderscore);
		const page = payload.substring(lastUnderscore + 1);

		const { handleGroupAdmin } = await import('./groups.js');
		return handleGroupAdmin('delclub', ['/admin', 'delclub', clubId, page], chatId, env, token);
	}

	const args = text.split(' ').filter(Boolean);
	const cmd = (args[1] || '').toLowerCase();

	// Help, from the catalog (src/admin/catalog.js): /admin, /admin help, /admin help <group>
	if (!cmd || cmd === 'help') {
		const { helpText } = await import('../../admin/catalog.js');
		for (const part of helpText('admin', args[2] || null)) await sendMessageHTML(chatId, part, token);
		return;
	}
	// Commands that change things are written to the audit log (the web admin's Audit tab).
	if (!String(chatId).startsWith('capture:')) {
		const { findCommand } = await import('../../admin/catalog.js');
		const { auditCommand } = await import('../../admin/runner.js');
		await auditCommand(env, user?.id || chatId, findCommand(cmd), text, 'telegram').catch(() => {});
	}

	// Logic Routing
	if (
		[
			'user',
			'users',
			'ban',
			'unban',
			'bans',
			'search',
			'find',
			'promote',
			'summon',
			'resetname',
			'makemod',
			'removemod',
			'mods',
			'badges',
			'rembadge',
			'givebadge',
			'locate',
			'grant',
			'forensic',
			'forgive',
			'reputation',
			'unjail',
			'jailed',
			'blocks',
			'blockcheck',
			'ledger',
			'linkref',
			'rewardpendingrefs',
			'active', // 🎯 Added
			'checkblocked',
		].includes(cmd)
	) {
		return (await import('./users.js')).handleUserAdmin(cmd, args, chatId, env, token);
	}

	// Added 'queue', 'chats', and '1v1s' here
	if (
		[
			'stats',
			'leaderboard',
			'economy',
			'gender',
			'geo',
			'activity',
			'social',
			'badgestats',
			'liquidity',
			'lobby',
			'lobbies',
			'queue',
			'chats',
			'1v1s',
			'interests',
			'alerts',
			'roomactivity',
			'referrals',
			'velocity',
			'behavior',
			'waits',
		].includes(cmd)
	) {
		return (await import('./stats.js')).handleStatsAdmin(cmd, args, chatId, env, token);
	}

	if (
		[
			'clean',
			'repair',
			'audit',
			'migrateuuids',
			'detox',
			'recover',
			'recalc',
			'idmap',
			'detox',
			'vacuum',
			'sick',
			'cleanup',
			'testheartbeat',
			'migratelocations',
			'fixrooms',
			'clean_economy',
		].includes(cmd)
	) {
		return (await import('./system.js')).handleSystemAdmin(cmd, args, chatId, env, token);
	}

	if (
		[
			'groups',
			'group',
			'groupkick',
			'groupdel',
			'groupsize',
			'formgroup',
			'pull',
			'summonall',
			'fixrosters',
			'blastparty',
			'clearlounge',
			'clubs', // Added
			'clubinfo', // Added
			'delclub', // Added
			'deleteclub', // Added
			'restrictgroups',
		].includes(cmd)
	) {
		return (await import('./groups.js')).handleGroupAdmin(cmd, args, chatId, env, token);
	}

	if (
		['broadcast', 'broadcastw', 'broadcastanon', 'testw', 'poll', 'pulse', 'refund', 'promptlocations', 'airdrop', 'startcontest'].includes(
			cmd,
		)
	) {
		return (await import('./comms.js')).handleCommsAdmin(cmd, args, chatId, env, token, user);
	}

	// Telegram groups (platform/telegram-groups).
	if (cmd === 'tggroups' || cmd === 'tgdisconnect') {
		const tg = await import('../../platform/telegram-groups/index.js');
		const { esc } = await import('../../lib/utils.js');
		if (cmd === 'tgdisconnect') {
			const g = args[2] ? await tg.groupByRoom(env, args[2]) : null;
			if (!g) return sendMessageHTML(chatId, 'Usage: <code>/admin tgdisconnect tg_…</code> (see /admin tggroups)', token);
			await tg.disconnect(env, g, user);
			return sendMessageHTML(chatId, `✅ Disconnected <b>${esc(g.title || g.room_id)}</b>.`, token);
		}
		const list = await tg.listGroups(env);
		if (!list.length) return sendMessageHTML(chatId, 'No Telegram groups have connected yet.', token);
		const lines = [];
		for (const g of list) {
			const act = await env.DB.prepare('SELECT COUNT(*) n, SUM(messages) m FROM tg_group_activity WHERE chat_id = ? AND last_at > ?').bind(g.chat_id, Date.now() - 7 * 86400000).first();
			lines.push(`${g.status === 'active' ? '🟢' : '⚪'} <b>${esc(g.title || '')}</b> <code>${g.room_id}</code>\n   ${g.visibility} · ${g.audience} · bots ${g.bots_allowed ? 'on' : 'off'} · ${act?.n || 0} members active this week (${act?.m || 0} messages)`);
		}
		return sendMessageHTML(chatId, `👥 <b>Telegram groups</b> (${list.length})\n\n${lines.join('\n')}`, token);
	}

	// Moderator commands also work as /admin <cmd> (reports, shoutouts, …).
	const { MOD_COMMANDS } = await import('../../admin/catalog.js');
	if (MOD_COMMANDS.has(cmd)) {
		const { handleMod } = await import('../mod.js');
		return handleMod(text.replace(/^\/admin/, '/mod'), chatId, env, token, user);
	}

	const { findCommand, usage } = await import('../../admin/catalog.js');
	const known = findCommand(cmd);
	return sendMessageHTML(
		chatId,
		known ? `Usage: <code>${usage(known, 'admin')}</code>` : `❓ Unknown command <code>${cmd.replace(/[<>&]/g, '')}</code>. Send <code>/admin</code> for the list.`,
		token,
	);
}
