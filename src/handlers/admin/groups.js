// src/handlers/admin/groups.js
import { sendMessage, sendMessageHTML } from './send.js';
import { migrateUser, saveUser, displayName } from '../../core/user.js';
import { getRoster, getMeta, leaveGroup, joinGroup } from '../../core/groups.js';
import { getLobbyIds } from '../../config/lobbies.js';
import { esc, chunkArray, sleep } from '../../lib/utils.js';
import { t } from '../../config/locales.js';
import { getRoom, saveRoom, getRoomRoster, joinRoom, getUser, resolveTID } from '../../lib/db.js';
import { startLink } from '../../lib/links.js';

export async function handleGroupAdmin(cmd, args, chatId, env, token) {
	switch (cmd) {
		case 'groups':
			return adminGroups(args[2] || 1, chatId, env, token);

		case 'group':
			return adminGroupInfo(args[2], chatId, env, token);

		case 'groupkick':
			return adminGroupKick(args[2], args[3], chatId, env, token);

		case 'groupdel':
			return adminGroupDel(args[2], chatId, env, token);

		case 'groupsize': {
			const gid = args[2];
			const newSize = parseInt(args[3], 10);

			if (!gid || isNaN(newSize)) {
				return sendMessageHTML(chatId, 'Usage: <code>/admin groupsize [groupId] [number]</code>', token);
			}

			const meta = await getRoom(env, gid);
			if (!meta) return sendMessageHTML(chatId, '❌ Group not found.', token);

			meta.limitOverride = newSize;
			await saveRoom(env, gid, meta);

			return sendMessageHTML(chatId, `✅ <b>Capacity Updated:</b> Room <code>${gid}</code> now allows <b>${newSize}</b> members.`, token);
		}

		case 'formgroup':
			return adminFormGroup(chatId, env, token);
		case 'pull':
			return adminPull(args[2], args[3], chatId, env, token);
		case 'summonall':
			return adminSummonAll(chatId, env, token);
		case 'fixrosters':
			return adminFixRosters(chatId, env, token);
		case 'blastparty':
			return adminBlastParty(args[2], chatId, env, token);

		// --- 🏢 CLUBS & CORPORATIONS CASES ---
		case 'clubs':
			return exportClubsList(args[2] || 1, chatId, env, token);

		case 'clubinfo':
			return exportClubInfo(args[2], chatId, env, token, null, args[3] || 1);

		case 'delclub':
		case 'deleteclub':
			return exportDelClub(args[2], chatId, env, token, args[3] || 1);

		case 'restrictgroups': // 🎯 Added here
			return adminRestrictGroups(chatId, env, token);
	}
}

async function adminGroups(pageStr, chatId, env, token) {
	const lobbyIds = getLobbyIds();
	const activeGroupsRow = await env.DB.prepare('SELECT id FROM rooms').all();
	let activeGroups = (activeGroupsRow.results || []).map((r) => r.id);

	for (const lid of lobbyIds) {
		if (!activeGroups.includes(lid)) activeGroups.push(lid);
	}

	if (activeGroups.length > 400) activeGroups = activeGroups.slice(0, 400);

	await sendMessageHTML(chatId, '⏳ <i>Sorting active rooms...</i>', token);

	const allGroupsData = [];
	const chunks = chunkArray(activeGroups, 25);

	for (const chunk of chunks) {
		const chunkData = await Promise.all(
			chunk.map(async (gId) => {
				const roster = await getRoomRoster(env, gId);
				const meta = (await getRoom(env, gId)) || {};
				return { gId, roster, meta };
			}),
		);
		allGroupsData.push(...chunkData);
	}

	allGroupsData.sort((a, b) => {
		if (b.roster.length !== a.roster.length) {
			return b.roster.length - a.roster.length;
		}
		const aActive = a.meta.lastActivityTs || a.meta.createdAt || 0;
		const bActive = b.meta.lastActivityTs || b.meta.createdAt || 0;
		return bActive - aActive;
	});

	const total = allGroupsData.length;
	const pageSize = 8;
	let page = parseInt(pageStr, 10);
	if (isNaN(page) || page < 1) page = 1;
	const maxPage = Math.ceil(total / pageSize) || 1;
	if (page > maxPage) page = maxPage;

	const start = (page - 1) * pageSize;
	const slice = allGroupsData.slice(start, start + pageSize);

	if (total === 0) return sendMessageHTML(chatId, '📭 No active groups found.', token);

	let txt = `👨‍👩‍👧‍👦 <b>Groups Dashboard</b> (Pg ${page}/${maxPage})\n`;
	txt += `<i>Total Rooms: ${total}</i>\n\n`;

	const now = Date.now();

	for (const group of slice) {
		const { gId, roster, meta } = group;

		const lastActive = meta.lastActivityTs || meta.createdAt || 0;
		const diffMins = Math.floor((now - lastActive) / 60000);

		let pulse =
			roster.length === 0
				? '💀 <b>Empty</b>'
				: roster.length === 1
					? '👤 <b>Lonely</b>'
					: diffMins < 5
						? '🔥 <b>Vibrant</b>'
						: diffMins < 30
							? '💬 <b>Active</b>'
							: '💤 <b>Quiet</b>';

		const topicDisplay = meta.topic?.startsWith('ib_')
			? 'Auto-Prompt'
			: meta.topic?.startsWith('lobby_name_')
				? t('en', meta.topic)
				: meta.topic || 'No topic';

		const limit = meta.limitOverride || (lobbyIds.includes(gId) ? 100 : meta.isParty ? 10 : 5);
		const typeIcon = meta.type === 'nsfw' ? '🔞' : '🟢';

		let timerStr = '';
		if (!lobbyIds.includes(gId) && lastActive > 0) {
			const GROUP_STALE_PURGE_MS = 12 * 60 * 60 * 1000;
			const remaining = GROUP_STALE_PURGE_MS - (now - lastActive);
			if (remaining <= 0) {
				timerStr = ' | ⚠️ Expired';
			} else {
				const h = Math.floor(remaining / 3600000);
				const m = Math.floor((remaining % 3600000) / 60000);
				timerStr = ` | ⏳ ${h}h ${m}m left`;
			}
		}

		txt +=
			`• <code>${gId}</code> [${typeIcon}]\n` +
			`  ├ Members: <b>${roster.length}/${limit}</b> | ${pulse}${timerStr}\n` +
			`  └ Topic: <i>${esc(topicDisplay)}</i>\n\n`;
	}

	const buttons = [];
	const navRow = [];
	if (page > 1) navRow.push({ text: '⬅️ Previous', callback_data: `admin_groups_page_${page - 1}` });
	if (page < maxPage) navRow.push({ text: 'Next ➡️', callback_data: `admin_groups_page_${page + 1}` });

	if (navRow.length > 0) buttons.push(navRow);
	buttons.push([{ text: '🔄 Refresh Page', callback_data: `admin_groups_page_${page}` }]);

	const { sendMenuOrEdit } = await import('./send.js');
	return sendMenuOrEdit(chatId, txt, buttons, token, null, 'HTML');
}

async function adminGroupInfo(groupId, chatId, env, token) {
	if (!groupId) return sendMessage(chatId, 'Usage: /admin group <groupId>', token);

	const roster = await getRoomRoster(env, groupId);
	let txt = `🔎 <b>Group Audit:</b> <code>${groupId}</code>\n\n`;
	let staleCount = 0;
	let cleanRoster = [];

	const now = Date.now();

	for (const item of roster) {
		const mId = item.split('|')[0];
		let u = await getUser(env, mId);
		if (!u || u.groupId !== groupId) {
			staleCount++;
			continue;
		}
		cleanRoster.push(item);

		const uMigrated = migrateUser(u, mId, env.ADMIN_ID?.toString());
		const isGhost = uMigrated.ghostEnabled && (uMigrated.wallet?.isPremium || (uMigrated.ghostUntil || 0) > now);

		let name = displayName(uMigrated);
		let ghostIndicator = '';

		if (isGhost) {
			const { getObserverGhostIndex } = await import('../../lib/db.js');
			const gIdx = getObserverGhostIndex(groupId, mId, chatId);
			ghostIndicator = ` <b>[👻 GHOST (Ghost_${gIdx})]</b>`;
		}

		txt += `• <b>${esc(name)}</b> (Alias: <code>${uMigrated.botId}</code> | ID: <code>${mId}</code>)${ghostIndicator}\n`;
	}

	const lobbies = getLobbyIds();
	const isLobby = lobbies.includes(groupId);

	if (staleCount > 0) {
		if (cleanRoster.length === 0 && !isLobby) {
			await env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(groupId).run();
			await env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(groupId).run();
			txt += `\n` + `✨ <i>Removed ${staleCount} stale database records. Group is empty and has been completely deleted!</i>`;
		} else {
			await env.DB.prepare('DELETE FROM room_members WHERE room_id = ? AND user_id NOT IN (SELECT id FROM users WHERE group_id = ?)')
				.bind(groupId, groupId)
				.run();
			txt += `\n` + `✨ <i>Removed ${staleCount} stale database records and updated database!</i>`;
		}
	}

	if (cleanRoster.length === 0 && isLobby) {
		txt += `<i>(Empty Lobby)</i>`;
	} else if (cleanRoster.length === 0 && !isLobby && staleCount === 0) {
		txt += `<i>(Empty Group)</i>`;
	}

	if (!isLobby) {
		const meta = await getRoom(env, groupId);

		const lastActive = meta?.lastActivityTs || meta?.createdAt || now;
		const GROUP_STALE_PURGE_MS = 24 * 60 * 60 * 1000;
		const elapsed = now - lastActive;
		const remainingMs = GROUP_STALE_PURGE_MS - elapsed;

		let purgeTimerStr = '';
		if (remainingMs <= 0) {
			purgeTimerStr = '⚠️ <b>Expired</b> (will purge on next tick)';
		} else {
			const h = Math.floor(remainingMs / 3600000);
			const m = Math.floor((remainingMs % 3600000) / 60000);
			purgeTimerStr = `⏳ <b>${h}h ${m}m</b> remaining`;
		}

		txt += `\n` + `⏱️ <b>Purge Status:</b> ${purgeTimerStr}\n`;
	}

	return sendMessageHTML(chatId, txt, token);
}

async function adminGroupKick(groupId, userId, chatId, env, token) {
	if (!groupId || !userId) return sendMessage(chatId, 'Usage: /admin groupkick <groupId> <userId>', token);
	let u = await getUser(env, userId);
	if (u && u.groupId === groupId) {
		u = migrateUser(u, userId, env.ADMIN_ID.toString());
		await leaveGroup(env, userId, u, token);
		u.state = 'idle';
		u.groupId = null;
		await saveUser(env, userId, u);
		await sendMessage(userId, '🛑 *You were removed from the group by a moderator.*', token);
	}
	return sendMessage(chatId, `✅ Kicked ${userId}.`, token);
}

async function adminGroupDel(groupId, chatId, env, token) {
	if (!groupId) return sendMessage(chatId, 'Usage: /admin groupdel <groupId>', token);
	const roster = await getRoomRoster(env, groupId);
	for (const item of roster) {
		const mId = item.split('|')[0];
		let u = await getUser(env, mId);
		if (u) {
			u.state = 'idle';
			u.groupId = null;
			await saveUser(env, mId, u);
			await sendMessage(mId, '⚠️ *Group disbanded by admin.*', token);
		}
	}
	await env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(groupId).run();
	await env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(groupId).run();
	return sendMessage(chatId, `💥 Group deleted.`, token);
}

async function adminFormGroup(chatId, env, token) {
	const allUsersRows = await env.DB.prepare('SELECT id FROM users').all();
	let sent = 0;
	for (const r of allUsersRows.results || []) {
		const uid = r.id;
		if (uid === chatId) continue;
		const u = await getUser(env, uid);
		if (u && (u.state === 'idle' || u.state === 'searching')) {
			const txt = `👋 *A random group chat is forming!* Want to jump in?`;
			const btns = [[{ text: '✅ Join Group', callback_data: 'start_group' }], [{ text: '❌ Maybe Later', callback_data: 'noop' }]];
			await (await import('../../lib/telegram.js')).sendMenu(uid, txt, btns, token);
			sent++;
		}
	}
	return sendMessage(chatId, `✅ Push notification sent to *${sent}* idle users!`, token);
}

async function adminPull(targetQuery, groupQuery, chatId, env, token) {
	if (!targetQuery || !groupQuery) return sendMessage(chatId, 'Usage: /admin pull [id/alias] [group_id]', token);
	const tid = await resolveTID(env, targetQuery);
	if (!tid) return sendMessage(chatId, '❌ User not found.', token);
	let u = await getUser(env, tid);
	if (!u) return sendMessage(chatId, '❌ Database record missing.', token);

	let gid = groupQuery;
	let meta = await getRoom(env, gid);
	if (!meta) {
		const { PERMANENT_LOBBIES } = await import('../../config/lobbies.js');
		const lobbyDef = PERMANENT_LOBBIES.find((l) => l.id === gid);
		if (lobbyDef) {
			meta = { topic: lobbyDef.name_key, type: lobbyDef.type, isLobby: true, createdAt: Date.now(), lastActivityTs: Date.now() };
			await saveRoom(env, gid, meta);
		} else {
			return sendMessage(chatId, `❌ Group metadata not found.`, token);
		}
	}

	u = migrateUser(u, tid, env.ADMIN_ID?.toString());
	if (u.groupId) await leaveGroup(env, tid, u, token);
	await (await import('../../core/matching.js')).dequeue(env, tid);

	await joinRoom(env, gid, tid, u.profile.botLang);
	u.state = 'in_group';
	u.groupId = gid;
	u.lastActiveInGroupTs = Date.now();
	await saveUser(env, tid, u);

	const { announceJoin } = await import('../../ui/chat.js');
	await announceJoin(tid, u, await getRoomRoster(env, gid), meta, token);
	return sendMessageHTML(chatId, `🚀 <b>Pulled</b> <code>${tid}</code> into <code>${gid}</code>`, token);
}

async function adminSummonAll(chatId, env, token) {
	const destId = 'global_sfw_lounge';
	const allUsersRows = await env.DB.prepare('SELECT id FROM users').all();

	const meta = await getRoom(env, destId);
	if (meta) {
		meta.limitOverride = 5000;
		meta.topic = '📢 MAJOR UPDATE: Join the Town Hall!';
		await saveRoom(env, destId, meta);
	}

	await sendMessageHTML(
		chatId,
		`🚀 <b>Nuclear Summon Initiated</b>\nTargeting <b>${allUsersRows.results?.length || 0}</b> users. This may take a few minutes...`,
		token,
	);

	globalThis.ctx.waitUntil(
		(async () => {
			let movedCount = 0;

			for (const r of allUsersRows.results || []) {
				const uid = r.id;
				let u = await getUser(env, uid);
				if (!u) continue;

				if (u.partnerId) {
					const pId = u.partnerId;
					const pData = await getUser(env, pId);
					if (pData && pData.partnerId === uid) {
						await sendMessageHTML(
							pId,
							'⚠️ <b>Chat Interrupted:</b> The Admin has initiated a global Town Hall. Your partner has been moved to the Lounge.',
							token,
						).catch(() => {});
						pData.state = 'idle';
						pData.partnerId = null;
						await saveUser(env, pId, pData);
					}
				}

				u.state = 'in_group';
				u.groupId = destId;
				u.partnerId = null;
				u.awaitingInput = null;
				await saveUser(env, uid, u);

				await joinRoom(env, destId, uid, u.profile?.botLang || 'en');
				movedCount++;

				const msg = `🚀 <b>The Big Update is Here!</b>\n\nYou've been moved to the <b>Lounge</b> for a community announcement. Please check the room topic!`;
				sendMessageHTML(uid, msg, token).catch(() => {});

				if (movedCount % 30 === 0) {
					await new Promise((r) => setTimeout(r, 1500));
				}
			}

			await sendMessageHTML(chatId, `✅ <b>Nuclear Summon Complete</b>\nMoved ${movedCount} users to <code>${destId}</code>.`, token);
		})(),
	);
}

async function adminFixRosters(chatId, env, token) {
	const allUsersRows = await env.DB.prepare('SELECT id FROM users').all();
	const lobbies = getLobbyIds();

	for (const lobby of lobbies) {
		const meta = await getRoom(env, lobby);
		if (!meta) {
			await saveRoom(env, lobby, { createdAt: Date.now(), lastActivityTs: Date.now(), isLobby: 1, topic: 'default_topic' });
		}
	}

	await env.DB.prepare('DELETE FROM room_members').run();

	let count = 0;
	for (const r of allUsersRows.results || []) {
		const uid = r.id;
		const u = await getUser(env, uid);
		if (u && u.state === 'in_group' && u.groupId) {
			await joinRoom(env, u.groupId, uid, u.profile?.botLang);
			count++;
		}
	}
	return sendMessage(chatId, `🚀 Rebuilt rosters for ${count} users.`, token);
}

async function adminBlastParty(partyId, chatId, env, token) {
	if (!partyId) return sendMessage(chatId, 'Usage: /admin blastparty party_ID', token);
	const pMeta = await getRoom(env, partyId);
	if (!pMeta) return sendMessage(chatId, 'Party not found.', token);

	const allUsersRows = await env.DB.prepare('SELECT id FROM users').all();
	let count = 0;
	for (const r of allUsersRows.results || []) {
		const uid = r.id;
		const u = await getUser(env, uid);
		if (u && (u.state === 'idle' || u.state === 'in_group')) {
			await sendMessageHTML(uid, `🔥 <b>EVENT ALERT!</b>\n\nParty <b>"${pMeta.topic}"</b> is starting!`, token, {
				reply_markup: { inline_keyboard: [[{ text: '🚀 Join Event', url: startLink(`${partyId}`) }]] },
			}).catch(() => {});
			count++;
		}
	}
	return sendMessage(chatId, `✅ Blasted invite to ${count} users.`, token);
}

// ==========================================
// 🏢 EXPORTED CLUBS AND BUSINESSES MODERATION LOGIC
// ==========================================

/**
 * Renders a paginated directory of all registered clubs, their vaults, and owners
 */
export async function exportClubsList(pageStr, chatId, env, token) {
	const { results } = await env.DB.prepare('SELECT id, title, owner_id, balance FROM clubs ORDER BY created_at DESC').all();
	if (!results || results.length === 0) {
		return sendMessageHTML(chatId, '🏢 <b>No registered clubs found in database.</b>', token);
	}

	const total = results.length;
	const pageSize = 5;
	let page = parseInt(pageStr, 10);
	if (isNaN(page) || page < 1) page = 1;
	const maxPage = Math.ceil(total / pageSize) || 1;
	if (page > maxPage) page = maxPage;

	const slice = results.slice((page - 1) * pageSize, page * pageSize);

	let txt = `🏢 <b>COMPANY & CLUBS FORENSICS</b> (Pg ${page}/${maxPage})\n`;
	txt += `──────────────────────\n`;
	txt += `<i>Total Registered Enterprises: ${total}</i>\n`;
	txt += `──────────────────────\n\n`;

	const buttons = [];

	for (const club of slice) {
		const owner = await getUser(env, club.owner_id);
		const ownerName = owner ? owner.profile?.nickname || owner.tempName : 'Unknown';
		const ownerAlias = owner ? owner.botId : 'u_unknown';

		txt += `• <b>${esc(club.title)}</b> (Vault: <b>${club.balance} 🪙</b>)\n`;
		txt += `  ├ ID: <code>${club.id}</code>\n`;
		txt += `  ├ Owner: <b>${esc(ownerName)}</b> (Alias: <code>${ownerAlias}</code> | ID: <code>${club.owner_id}</code>)\n`;
		txt += `  └ Audit: <code>/admin clubinfo ${club.id}</code>\n\n`;

		buttons.push([
			{
				text: `🏢 Inspect "${club.title.substring(0, 15)}"`,
				callback_data: `admin_clubinfo_${club.id}_${page}`,
			},
		]);
	}

	const navRow = [];
	if (page > 1) navRow.push({ text: '⬅️ Previous', callback_data: `admin_clubs_page_${page - 1}` });
	if (page < maxPage) navRow.push({ text: 'Next ➡️', callback_data: `admin_clubs_page_${page + 1}` });
	if (navRow.length > 0) buttons.push(navRow);

	buttons.push([{ text: '⬅️ Back to Control Panel', callback_data: 'admin_help' }]);

	const { sendMenuOrEdit } = await import('./send.js');
	return sendMenuOrEdit(chatId, txt, buttons, token, null, 'HTML');
}

/**
 * Compiles a deep forensic report on an individual company, its employees, and tickets
 */
export async function exportClubInfo(clubId, chatId, env, token, msgId = null, pageIdx = 1) {
	if (!clubId) return sendMessageHTML(chatId, 'Usage: <code>/admin clubinfo [id]</code>', token);

	const { getClub, getClubEmployees, getUser } = await import('../../lib/db.js');
	const club = await getClub(env.DB, clubId);
	if (!club) return sendMessageHTML(chatId, '❌ <b>Company not found.</b>', token);

	const owner = await getUser(env, club.ownerId);
	const ownerName = owner ? owner.profile?.nickname || owner.tempName : 'Unknown';
	const ownerAlias = owner ? owner.botId : 'u_unknown';

	const employees = await getClubEmployees(env.DB, clubId);
	const vipRows = await env.DB.prepare('SELECT COUNT(*) as count FROM club_memberships WHERE club_id = ?').bind(clubId).first();
	const vipCount = vipRows ? vipRows.count : 0;

	let txt = `🏢 <b>COMPANY AUDIT: ${esc(club.title)}</b>\n`;
	txt += `──────────────────────\n`;
	txt += `🆔 ID: <code>${club.id}</code>\n`;
	txt += `👑 Owner: <b>${esc(ownerName)}</b> (Alias: <code>${ownerAlias}</code> | ID: <code>${club.ownerId}</code>)\n`;
	txt += `💰 Vault Balance: <b>${club.balance} 🪙</b>\n\n`;

	txt += `📊 <b>Admission Pricing:</b>\n`;
	txt += `├ 1 Day: <code>${club.priceDay} 🪙</code> | 7 Days: <code>${club.priceWeek} 🪙</code>\n`;
	txt += `└ 30 Days: <code>${club.priceMonth} 🪙</code> | Lifetime: <code>${club.priceLifetime} 🪙</code>\n\n`;

	txt += `🎟️ <b>Active VIP Members (Tickets):</b> <b>${vipCount} users</b>\n\n`;

	txt += `👥 <b>Active Employees Payroll (${employees.length}):</b>\n`;
	if (employees.length === 0) {
		txt += `└ <i>No employees currently hired.</i>\n`;
	} else {
		for (const emp of employees) {
			const empUser = await getUser(env, emp.user_id);
			const empName = empUser ? empUser.profile?.nickname || empUser.tempName : 'Employee';
			const empAlias = empUser ? empUser.botId : 'u_unknown';

			const msgCountRow = await env.DB.prepare('SELECT msg_count FROM club_messages_count WHERE club_id = ? AND user_id = ?')
				.bind(clubId, emp.user_id.toString())
				.first();
			const msgCount = msgCountRow ? msgCountRow.msg_count : 0;
			const paidLabel = emp.last_paid_at > 0 ? new Date(emp.last_paid_at).toLocaleDateString('en-GB') : 'Never';

			txt += `• <b>${esc(empName)}</b> (<code>${empAlias}</code>)\n`;
			txt += `  └ Salary: <code>${emp.salary} 🪙/wk</code> | Activity: <b>${msgCount}/15 msgs</b> | Paid: <code>${paidLabel}</code>\n`;
		}
	}

	const buttons = [
		[{ text: `🗑 Dissolve Company (Purge)`, callback_data: `admin_delclub_${clubId}_${pageIdx}` }],
		[{ text: '⬅️ Back to Directory', callback_data: `admin_clubs_page_${pageIdx}` }],
	];

	const { sendMenuOrEdit } = await import('./send.js');
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

/**
 * Completely purges a company from all database layers, returning any vault balance to the owner's wallet
 */
export async function exportDelClub(clubId, chatId, env, token, pageIdx = 1) {
	if (!clubId) return sendMessageHTML(chatId, 'Usage: <code>/admin delclub [id]</code>', token);

	const { getClub, getUser, saveUser } = await import('../../lib/db.js');
	const club = await getClub(env.DB, clubId);
	if (!club) return sendMessageHTML(chatId, '❌ <b>Company not found.</b>', token);

	const refundAmount = club.balance || 0;
	let owner = await getUser(env, club.ownerId);
	if (owner && refundAmount > 0) {
		owner.wallet.coins = (owner.wallet.coins || 0) + refundAmount;
		await saveUser(env, club.ownerId, owner);

		const { logTransaction } = await import('../../lib/db.js');
		await logTransaction(env, club.ownerId, refundAmount, `club_dissolution_refund:${clubId}`);

		const ownerLang = owner.profile?.botLang || 'en';
		await sendMessageHTML(
			club.ownerId,
			`🏢 <b>Company Dissolved:</b> Your club <b>"${esc(club.title)}"</b> was dissolved by an admin. Your remaining vault balance of <b>+${refundAmount} 🪙</b> has been refunded to your personal wallet.`,
			token,
		).catch(() => {});
	}

	await env.DB.batch([
		env.DB.prepare('DELETE FROM clubs WHERE id = ?').bind(clubId),
		env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(clubId),
		env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(clubId),
		env.DB.prepare('DELETE FROM club_employees WHERE club_id = ?').bind(clubId),
		env.DB.prepare('DELETE FROM club_memberships WHERE club_id = ?').bind(clubId),
		env.DB.prepare('DELETE FROM club_messages_count WHERE club_id = ?').bind(clubId),
		env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(`room_rules:${clubId}`),
		env.DB.prepare('DELETE FROM cooldowns WHERE key = ?').bind(`club_intro:${clubId}`),
	]);

	await sendMessageHTML(
		chatId,
		`✅ <b>Dissolution Successful:</b>\n\nCompany <b>"${esc(club.title)}"</b> (<code>${clubId}</code>) was completely purged from SQL. Refunded <b>${refundAmount} 🪙</b> to the owner.`,
		token,
	);

	return exportClubsList(pageIdx, chatId, env, token);
}

async function adminRestrictGroups(chatId, env, token) {
	// 1. Fetch all users currently in a group/lobby state
	const { results: groupUsers } = await env.DB.prepare(
		"SELECT id, group_id FROM users WHERE state = 'in_group' AND group_id IS NOT NULL",
	).all();

	if (!groupUsers || groupUsers.length === 0) {
		return sendMessageHTML(chatId, 'ℹ️ <b>No active group chatters found to migrate.</b>', token);
	}

	await sendMessageHTML(chatId, `⏳ Starting migration of <b>${groupUsers.length}</b> users...`, token);

	const { getReplyKeyboard } = await import('../../ui/main_menu.js');

	let successCount = 0;
	const userChunks = chunkArray(groupUsers, 15); // Batch in chunks to prevent Telegram 429 rate limits

	for (const chunk of userChunks) {
		const promises = chunk.map(async (row) => {
			const uid = row.id;
			const currentGId = row.group_id;

			// Skip jail
			if (currentGId === 'sfw_jail' || currentGId === 'nsfw_jail') return;

			let u = await getUser(env, uid);
			if (u && u.groupId === currentGId) {
				const uLang = u.profile?.botLang || 'en';

				// Eject the user cleanly from group database tables and alert peers
				await leaveGroup(env, uid, u, token).catch(() => {});

				// Reset user state
				u.state = 'idle';
				u.groupId = null;
				await saveUser(env, uid, u).catch(() => {});

				// Send notice with 1v1 start callback
				const notificationText =
					'⚡ <b>Our 1-on-1 Chat Experiment is live!</b>\n\n' +
					'To try something new, we are temporarily moving everyone into direct 1-on-1 private conversations for the next couple of days! Lobbies and group rooms are currently offline.\n\n' +
					'Tap the button below to instantly find a private chat partner!';

				const inlineKeyboard = [[{ text: '⚡ Start 1v1 Chat', callback_data: 'start_1v1' }]];

				return sendMessageHTML(uid, notificationText, token, {
					reply_markup: {
						inline_keyboard: inlineKeyboard,
					},
				})
					.then(async () => {
						successCount++;

						// Push physical reply keyboard update
						await sendMessageHTML(uid, '💤 <b>Your menu has been updated.</b> Ready to find new connections!', token, {
							reply_markup: getReplyKeyboard(u, uLang),
							disable_notification: true,
						}).catch(() => {});
					})
					.catch(() => {});
			}
		});

		await Promise.allSettled(promises);
		await sleep(200); // Wait between batches
	}

	return sendMessageHTML(chatId, `✅ Successfully notified and migrated <b>${successCount}</b> users to idle!`, token);
}
