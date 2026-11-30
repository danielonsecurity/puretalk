// src/handlers/mod.js
import { getUser, saveUser, isUserBanned, banUser, unbanUser, resolveIdentity, getAllUserIds, getPendingShoutouts } from '../lib/db.js';
import { sendMessage, sendMessageHTML, sendMenu } from './admin/send.js';
import { migrateUser, getKarmaTier } from '../core/user.js';
import { leaveGroup } from '../core/groups.js';
import { esc } from '../lib/utils.js';

const getModVisibleName = (usr) => {
	if (!usr) return 'Unknown';
	const p = usr.profile || {};
	const hasRealNick = p.nickname && p.nickname !== 'Anon' && p.nickname !== 'identity_anon';
	return hasRealNick ? p.nickname : usr.tempName || 'Anon';
};

/**
 * Address for outbound notifications. tg() routes user ids to Telegram or web,
 * so this falls back to the user id for web-only accounts.
 */
async function getTelegramId(env, uuid) {
	if (!uuid) return null;
	const row = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(uuid).first();
	return row?.telegram_id || uuid;
}

async function getRealTelegramId(env, uuid) {
	const row = await env.DB.prepare('SELECT telegram_id FROM identities WHERE id = ?').bind(uuid).first();
	return row ? row.telegram_id : null;
}

export async function handleMod(text, chatId, env, token, user) {
	const args = text.split(' ').filter(Boolean);
	const cmd = (args[1] || '').toLowerCase();
	const catalog = await import('../admin/catalog.js');

	if (!String(chatId).startsWith('capture:')) {
		const { auditCommand } = await import('../admin/runner.js');
		await auditCommand(env, user?.id || chatId, catalog.findCommand(cmd), text, 'telegram').catch(() => {});
	}

	// Moderator-level commands that live in the admin handlers (locate, blocks, rooms, …).
	const c = catalog.findCommand(cmd);
	if (c && c.role === 'mod' && !catalog.MOD_COMMANDS.has(cmd)) {
		const { handleAdmin } = await import('./admin/main.js');
		return handleAdmin(text.replace(/^\/mod/, '/admin'), chatId, env, token, user);
	}

	try {
		switch (cmd) {
			case 'user':
				return await modUserInfo(args[2], chatId, env, token);
			case 'ban':
				return await modBan(args.slice(2).join(' '), chatId, env, token);
			case 'unban':
				return await modUnban(args[2], chatId, env, token);
			case 'reports':
				return await modReports(chatId, env, token);
			case 'bans':
				return await modBansList(chatId, env, token);
			case 'jail':
			case 'unjail':
			case 'release':
			case 'forgive': {
				return await modJailAction(cmd, args[2], chatId, env, token);
			}

			case 'find':
			case 'search':
				return await modFindUser(args.slice(2).join(' '), chatId, env, token);
			case 'shoutouts': {
				const queue = await getPendingShoutouts(env);
				if (queue.length === 0) return sendMessage(chatId, '📭 No shoutouts pending approval.', token);

				for (const s of queue) {
					const txt =
						`📢 <b>Pending Shoutout</b> (${s.type.toUpperCase()})\n\n` + `User: <b>${esc(s.name)}</b>\n` + `Text: <i>"${esc(s.text)}"</i>`;

					const buttons = [
						[
							{ text: '✅ Approve', callback_data: `shout_mod_ok_${s.id}` },
							{ text: '🗑 Delete', callback_data: `shout_mod_del_${s.id}` },
						],
					];
					await sendMenu(chatId, txt, buttons, token, 'HTML');
				}
				return;
			}
			case 'queue': {
				const queue = await getPendingShoutouts(env);
				if (queue.length === 0) return sendMessage(chatId, '📭 Queue is empty.', token);

				const s = queue[0];
				const txt =
					`🛡️ <b>Queue Audit</b> (${queue.length} left)\n\n` +
					`From: <b>${esc(s.name)}</b> (${s.type})\n` +
					`Text: <i>"${esc(s.text)}"</i>`;

				const buttons = [
					[
						{ text: '✅ Approve', callback_data: `shout_mod_ok_${s.id}` },
						{ text: '🗑 Reject', callback_data: `shout_mod_del_${s.id}` },
					],
				];
				return sendMenu(chatId, txt, buttons, token, 'HTML');
			}
			case 'summon':
				return await modSummon(args[2], chatId, env, token);

			default:
				return await modHelp(chatId, token);
		}
	} catch (err) {
		console.error('[MOD-ROUTING-CRASH]', err);
		return sendMessageHTML(chatId, `❌ <b>Moderator Error:</b> Failed to execute command.\n<pre>${esc(err.message)}</pre>`, token);
	}
}

async function modHelp(chatId, token) {
	// From the catalog (src/admin/catalog.js): the same list as the web admin's Tools tab.
	const { helpText } = await import('../admin/catalog.js');
	for (const part of helpText('mod')) await sendMessageHTML(chatId, part, token);
}

async function modUserInfo(targetId, chatId, env, token) {
	if (!targetId) return sendMessage(chatId, 'Usage: /mod user <id/alias/uuid>', token);

	const uuid = await resolveIdentity(env, targetId);
	if (!uuid) return sendMessage(chatId, '❌ User/Alias/UUID not found.', token);

	let u = await getUser(env, uuid);
	if (!u) return sendMessage(chatId, '❌ Database record missing.', token);
	u = migrateUser(u, uuid, env.ADMIN_ID?.toString());

	const isBanned = await isUserBanned(env, uuid);
	const { getKarmaTier } = await import('../core/user.js');
	const tier = getKarmaTier(u);

	const txt =
		`👤 <b>User Info</b>\n\n` +
		`<b>UUID:</b> <code>${uuid}</code>\n` +
		`<b>Nickname:</b> ${esc(getModVisibleName(u))}\n` +
		`<b>Age/Gender:</b> ${u.profile.age}, ${u.profile.gender}\n` +
		`🔞 <b>NSFW:</b> ${u.profile.nsfwEnabled ? 'YES' : 'NO'}\n` +
		`📝 <b>Bio:</b> <i>${esc(u.profile.bio || 'empty')}</i>\n\n` +
		`📊 <b>Stats & Safety:</b>\n` +
		`• ⭐ Karma Tier: ${tier.e} ${tier.name}\n` +
		`• 🚨 Reports: <b>${u.stats.reports || 0}</b>\n` +
		`• 🔨 Banned: <b>${isBanned ? 'YES' : 'no'}</b>\n` +
		`• 📍 State: <code>${u.state}</code>`;

	return sendMessageHTML(chatId, txt, token);
}

async function modBan(targetQuery, chatId, env, token) {
	if (!targetQuery) return sendMessage(chatId, 'Usage: /mod ban <id/alias/uuid/name>', token);

	let uuid = await resolveIdentity(env, targetQuery);

	if (!uuid) {
		const all = await getAllUserIds(env, 500);
		let foundIds = [];
		for (const uid of all) {
			const u = await getUser(env, uid);
			if (
				u &&
				(u.profile?.nickname?.toLowerCase().includes(targetQuery.toLowerCase()) ||
					u.tempName?.toLowerCase().includes(targetQuery.toLowerCase()))
			) {
				foundIds.push(uid);
			}
		}
		if (foundIds.length === 0) return sendMessage(chatId, `❌ No user found matching "${targetQuery}".`, token);
		if (foundIds.length > 1) return sendMessage(chatId, `⚠️ Multiple users found. Please use the exact Alias or UUID.`, token);
		uuid = foundIds[0];
	}

	let u = await getUser(env, uuid);
	if (u) {
		u = migrateUser(u, uuid, env.ADMIN_ID?.toString());
		if (u.isAdmin || u.isMod) return sendMessageHTML(chatId, '❌ <b>Access Denied:</b> You cannot ban staff.', token);

		const { executeBan } = await import('../core/user.js');
		await executeBan(env, uuid, 'MOD_TEXT_BAN', chatId, token);

		const targetTelegramId = await getTelegramId(env, uuid);
		if (targetTelegramId) {
			await sendMessageHTML(targetTelegramId, '⛔️ <b>Your account has been banned by a Moderator.</b>', token).catch(() => {});
		}
		return sendMessage(chatId, `🔨 Banned and Kicked user with UUID: <code>${uuid}</code>`, token);
	}
	return sendMessage(chatId, '❌ User not found.', token);
}

async function modUnban(targetId, chatId, env, token) {
	if (!targetId) return sendMessage(chatId, 'Usage: /mod unban <id/alias/uuid>', token);

	const uuid = await resolveIdentity(env, targetId);
	if (!uuid) return sendMessage(chatId, '❌ Identity not found.', token);

	await unbanUser(env, uuid);

	const targetTelegramId = await getTelegramId(env, uuid);
	if (targetTelegramId) {
		await sendMessageHTML(targetTelegramId, `✨ <b>Your account has been reinstated.</b>`, token).catch(() => {});
	}
	return sendMessageHTML(chatId, `✅ Unbanned user with UUID: <code>${uuid}</code>.`, token);
}

async function modReports(chatId, env, token) {
	// Query all active targets who have report counts > 0
	const { results: targets } = await env.DB.prepare(
		`SELECT id, nickname, temp_name, reports_count
		 FROM users
		 WHERE reports_count > 0
		   AND state != 'deactivated'
		   AND id NOT IN (SELECT user_id FROM banned_users)
		 ORDER BY reports_count DESC
		 LIMIT 10`,
	).all();

	if (!targets || targets.length === 0) {
		return sendMessageHTML(chatId, '✅ <b>No pending reports.</b> All clear!', token);
	}

	let txt = `🚩 <b>Active Investigations</b>\n\n`;

	for (const row of targets) {
		const hasRealNick = row.nickname && row.nickname !== 'identity_anon' && row.nickname !== 'Anon';
		const name = hasRealNick ? row.nickname : row.temp_name || 'Anon';

		// Display Target Name & UUID
		txt += `🚨 <b>${esc(name)}</b> (UUID: <code>${row.id}</code>)\n`;
		txt += `├ Total Reports: <b>${row.reports_count}</b>\n`;
		txt += `├ 📜 <b>Forensic Report Logs:</b>\n`;

		const { results: details } = await env.DB.prepare(
			`SELECT reporter_id, reason, created_at
			 FROM user_reports
			 WHERE target_id = ?
			 ORDER BY created_at DESC`,
		)
			.bind(row.id)
			.all();

		if (!details || details.length === 0) {
			txt += `│ └ <i>(No detailed logs found, likely pre-update)</i>\n`;
		} else {
			for (let i = 0; i < details.length; i++) {
				const d = details[i];
				const joint = i === details.length - 1 ? '└' : '├';

				// 🎯 FIXED: Query the reporter's account details to fetch and append their nickname
				const repUser = await getUser(env, d.reporter_id);
				let repName = 'Deleted User';
				if (repUser) {
					const isRepAnon =
						!repUser.profile?.nickname || repUser.profile.nickname === 'identity_anon' || repUser.profile.nickname === 'Anon';
					repName = isRepAnon ? repUser.tempName : repUser.profile.nickname;
				}

				const diffMs = Date.now() - d.created_at;
				let timeAgoStr = '';
				if (diffMs < 60000) {
					timeAgoStr = 'Just now';
				} else {
					const mins = Math.floor(diffMs / 60000);
					timeAgoStr = mins < 60 ? `${mins}m ago` : `${Math.floor(mins / 60)}h ago`;
				}

				txt += `│ ${joint} <code>${d.reporter_id}</code> (<b>${esc(repName)}</b>): <b>${d.reason.toUpperCase()}</b> (${timeAgoStr})\n`;
			}
		}

		txt += `└ <i>Action: <code>/mod summon ${row.id}</code></i>\n\n`;
	}

	txt += `<i>Tools: <code>/mod user [UUID]</code> to inspect, <code>/mod summon [UUID]</code> to question.</i>`;
	return sendMessageHTML(chatId, txt, token);
}

async function modSummon(targetQuery, chatId, env, token) {
	if (!targetQuery) return sendMessageHTML(chatId, 'Usage: <code>/mod summon [id/alias/uuid]</code>', token);

	const uuid = await resolveIdentity(env, targetQuery);
	if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);

	let u = await getUser(env, uuid);
	if (!u) {
		return sendMessageHTML(chatId, `❌ <b>Failed:</b> The user <code>${targetQuery}</code> no longer exists.`, token);
	}

	u = migrateUser(u, uuid, env.ADMIN_ID?.toString());

	const adminUuid = await resolveIdentity(env, chatId);
	let me = await getUser(env, adminUuid);
	me = migrateUser(me, adminUuid, env.ADMIN_ID?.toString());

	const usersToClean = [
		{ id: uuid, data: u },
		{ id: adminUuid, data: me },
	];

	const { leaveGroup } = await import('../core/groups.js');
	const { dequeue } = await import('../core/matching.js');

	for (const item of usersToClean) {
		if (item.data.partnerId) {
			const pId = item.data.partnerId;
			const pData = await getUser(env, pId);
			if (pData && pData.partnerId === item.id) {
				const partnerTelegramId = await getTelegramId(env, pId);
				if (partnerTelegramId) {
					await sendMessageHTML(
						partnerTelegramId,
						'⚠️ <b>Chat ended:</b> Your partner was summoned for a Moderation session.',
						token,
					).catch(() => {});
				}
				pData.state = 'idle';
				pData.partnerId = null;
				await saveUser(env, pId, pData);
			}
		}
		if (item.data.groupId) {
			await leaveGroup(env, item.id, item.data, token).catch(() => {});
		}
		await dequeue(env, item.id);
	}

	u.state = 'in_1v1';
	u.partnerId = adminUuid;
	u.groupId = null;

	me.state = 'in_1v1';
	me.partnerId = uuid;
	me.groupId = null;

	await Promise.all([saveUser(env, uuid, u), saveUser(env, adminUuid, me)]);

	const { sendMatchedCard } = await import('../ui/chat.js');

	const targetTelegramId = await getTelegramId(env, uuid);
	if (targetTelegramId) {
		await sendMessageHTML(
			targetTelegramId,
			'🛎 <b>Moderator Summon:</b> You have been pulled into a private session with a Moderator.',
			token,
		).catch(() => {});
		await sendMatchedCard(targetTelegramId, u, me, token, 'Direct Moderation Support 🛡️');
	}

	await sendMessageHTML(chatId, `✅ <b>Summoned:</b> Chatting with user.`, token);
	return sendMatchedCard(chatId, me, u, token, 'User Investigation 🔍');
}

async function modFindUser(query, chatId, env, token) {
	if (!query || query.length < 3) return sendMessage(chatId, '❌ Please enter at least 3 characters.', token);

	const lowerQuery = query.toLowerCase();
	const results = [];

	const directUuid = await resolveIdentity(env, query);

	if (directUuid) {
		const directUser = await getUser(env, directUuid);
		if (directUser) {
			const hasRealNick =
				directUser.profile?.nickname && directUser.profile.nickname !== 'identity_anon' && directUser.profile.nickname !== 'Anon';
			const dName = hasRealNick ? directUser.profile.nickname : directUser.tempName || 'Anon';
			results.push({
				name: dName,
				uuid: directUuid,
				state: directUser.state,
			});
		}
	}

	const searchRows = await env.DB.prepare(
		`SELECT id FROM users
		 WHERE LOWER(nickname) LIKE ?
		    OR LOWER(temp_name) LIKE ?
		    OR LOWER(bot_id) LIKE ?
		 LIMIT 10`,
	)
		.bind(`%${lowerQuery}%`, `%${lowerQuery}%`, `%${lowerQuery}%`)
		.all();

	for (const r of searchRows.results || []) {
		if (directUuid && r.id.toString() === directUuid.toString()) continue;
		const u = await getUser(env, r.id);
		if (u) {
			const hasRealNick = u.profile?.nickname && u.profile.nickname !== 'identity_anon' && u.profile.nickname !== 'Anon';
			const uName = hasRealNick ? u.profile.nickname : u.tempName || 'Anon';
			results.push({
				name: uName,
				uuid: u.id,
				state: u.state,
			});
		}
	}

	if (results.length === 0) {
		return sendMessageHTML(chatId, `❌ No users found matching "<b>${esc(query)}</b>".`, token);
	}

	let txt = `🔍 <b>Search Results:</b>\n\n`;
	for (const r of results) {
		txt += `👤 <b>${esc(r.name)}</b> (UUID: <code>${r.uuid}</code>)\n`;
		txt += `└ Action: <code>/mod user ${r.uuid}</code>\n\n`;
	}
	return sendMessageHTML(chatId, txt, token);
}

async function modJailAction(cmd, targetQuery, chatId, env, token) {
	if (!targetQuery) return sendMessageHTML(chatId, `Usage: <code>/mod ${cmd} [id/alias/uuid]</code>`, token);
	const uuid = await resolveIdentity(env, targetQuery);
	if (!uuid) return sendMessageHTML(chatId, '❌ User not found.', token);
	const jail = await import('../core/jail.js');

	if (cmd === 'unjail' || cmd === 'release') {
		const r = await jail.release(env, uuid);
		if (!r.wasJailed) return sendMessageHTML(chatId, '❌ That user is not currently jailed.', token);
		return sendMessageHTML(chatId, `✅ Released <code>${uuid}</code> from jail.`, token);
	}

	const { isUserJailed } = await import('../lib/db.js');
	if (await isUserJailed(env, uuid)) return sendMessageHTML(chatId, '❌ That user is already jailed.', token);
	const r = await jail.imprison(env, uuid, { durationMs: 0, reason: 'Sent by a moderator' });
	if (!r.ok) return sendMessageHTML(chatId, r.error === 'staff' ? '❌ <b>Access Denied:</b> You cannot jail staff.' : '❌ User not found.', token);
	return sendMessageHTML(chatId, `✅ Jailed <code>${uuid}</code> until released.`, token);
}

async function modBansList(chatId, env, token) {
	const { results } = await env.DB.prepare(
		`SELECT b.user_id, b.reason, b.banned_by, b.banned_at, u.nickname, u.temp_name, s.nickname s_nick
		 FROM banned_users b LEFT JOIN users u ON u.id = b.user_id LEFT JOIN users s ON s.id = b.banned_by
		 ORDER BY b.banned_at DESC LIMIT 15`,
	).all();
	if (!results?.length) return sendMessageHTML(chatId, '✅ <b>No active bans.</b>', token);
	const name = (n, t) => (n && n !== 'identity_anon' && n !== 'Anon' ? n : t || 'Anon');
	let txt = '🔨 <b>Recent bans</b>\n\n';
	for (const r of results) {
		const when = r.banned_at ? new Date(r.banned_at).toISOString().slice(0, 16).replace('T', ' ') : '?';
		txt += `• <b>${esc(name(r.nickname, r.temp_name))}</b> <code>${r.user_id}</code>\n`;
		txt += `  ${esc(r.reason || 'no reason')} · by ${esc(r.s_nick || r.banned_by || 'system')} · ${when}\n`;
		txt += `  <i>/mod unban ${r.user_id}</i>\n`;
	}
	txt += '\nThe web admin panel (/admin) has the full list with filters.';
	return sendMessageHTML(chatId, txt, token);
}
