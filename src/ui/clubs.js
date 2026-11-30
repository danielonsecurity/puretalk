// src/ui/clubs.js
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { sendMenuOrEdit } from '../lib/telegram.js';
import { getClub, getClubEmployees, getClubMsgCount, getUser, resolveIdentity } from '../lib/db.js';

// ============================================================
// 🎯 AGNOSTIC DATA MODELS
// ============================================================

export async function getClubsBoardData(env, user, isPremium) {
	const userUuid = user.id;
	const { isClubOwner, isClubEmployee, clubRanking, weekOf, WEEKLY_PRIZES, trialUsed } = await import('../core/clubs.js');
	const { listEvents } = await import('../core/events.js');
	const { results: memberships } = await env.DB.prepare('SELECT club_id, expires_at FROM club_memberships WHERE user_id = ?').bind(userUuid).all();
	const membershipMap = {};
	for (const m of memberships || []) membershipMap[m.club_id] = m.expires_at;

	const canNsfw = parseInt(user.profile?.age, 10) >= 18 && !!user.profile?.nsfwEnabled;
	const ranking = await clubRanking(env, weekOf());
	const rankOf = new Map(ranking.map((r, i) => [r.clubId, { rank: i + 1, score: r.score }]));
	const events = await listEvents(env, user, { days: 7 }).catch(() => []);

	const { results } = await env.DB.prepare("SELECT id, type FROM rooms WHERE id LIKE 'club_%'").all();
	const compiledClubs = [];
	for (const row of results || []) {
		if (row.type === 'nsfw' && !canNsfw) continue;
		const club = await getClub(env.DB, row.id);
		if (!club) continue;
		const expiration = membershipMap[row.id];
		const inside = await env.DB.prepare('SELECT COUNT(*) n FROM room_members WHERE room_id = ? AND user_id NOT IN (SELECT user_id FROM bots)').bind(row.id).first();
		const next = events.find((e) => e.roomId === row.id);
		compiledClubs.push({
			id: club.id,
			title: club.title,
			type: row.type,
			priceDay: club.priceDay,
			priceWeek: club.priceWeek,
			priceLifetime: club.priceLifetime,
			isOwner: isClubOwner(club, user),
			isEmployee: await isClubEmployee(env, club.id, userUuid),
			hasActiveTicket: expiration !== undefined && (expiration === 0 || expiration > Date.now()),
			expiration,
			canTrial: !(await trialUsed(env, club.id, userUuid)),
			inside: inside?.n || 0,
			week: rankOf.get(club.id) || null,
			next: next ? { title: next.title, startsAt: next.startsAt, live: next.status === 'live' } : null,
		});
	}
	compiledClubs.sort((a, b) => (a.week?.rank || 99) - (b.week?.rank || 99) || b.inside - a.inside);
	return {
		clubs: compiledClubs,
		isPremium,
		leaderboard: ranking.slice(0, WEEKLY_PRIZES.length).map((r, i) => ({ ...r, prize: WEEKLY_PRIZES[i] })).filter((r) => compiledClubs.some((c) => c.id === r.clubId)),
	};
}

export async function getClubManagePanelData(env, clubId) {
	const club = await getClub(env.DB, clubId);
	if (!club) return null;

	const { clubRanking, weekOf, WEEKLY_PRIZES, ACTIVE_MIN_MESSAGES } = await import('../core/clubs.js');
	const ranking = await clubRanking(env, weekOf());
	const i = ranking.findIndex((r) => r.clubId === clubId);
	const lastPrize = await env.DB.prepare('SELECT rank, amount FROM club_rewards WHERE club_id = ? ORDER BY week DESC LIMIT 1').bind(clubId).first().catch(() => null);
	const upcoming = await env.DB.prepare("SELECT COUNT(*) n FROM events WHERE room_id = ? AND status IN ('pending', 'scheduled', 'live')").bind(clubId).first().catch(() => null);
	return {
		id: club.id,
		title: club.title,
		balance: club.balance,
		week: i >= 0 ? { rank: i + 1, score: ranking[i].score, prize: WEEKLY_PRIZES[i] || 0 } : null,
		activeMin: ACTIVE_MIN_MESSAGES,
		lastPrize,
		upcoming: upcoming?.n || 0,
		priceDay: club.priceDay,
		priceWeek: club.priceWeek,
		priceMonth: club.priceMonth,
		priceLifetime: club.priceLifetime,
	};
}

export async function getClubEmployeesPanelData(env, clubId) {
	const club = await getClub(env.DB, clubId);
	if (!club) return null;

	const employees = await getClubEmployees(env.DB, clubId);
	const compiledEmployees = [];

	for (const r of employees) {
		const uData = await getUser(env, r.user_id);
		const msgCount = await getClubMsgCount(env.DB, clubId, r.user_id);
		const name = uData ? uData.profile?.nickname || uData.tempName : 'Employee';

		compiledEmployees.push({
			userId: r.user_id,
			botId: uData?.botId || r.user_id,
			name,
			salary: r.salary,
			msgCount,
			qualified: msgCount >= 15,
			lastPaidAt: r.last_paid_at,
		});
	}

	return {
		id: club.id,
		balance: club.balance,
		employees: compiledEmployees,
	};
}

// ============================================================
// 📢 TELEGRAM ADAPTER RENDERERS
// ============================================================

export async function renderClubsBoardForTelegram(chatId, token, boardData, lang, msgId = null, user = null) {
	const { whenLabel } = await import('../core/events.js');
	const { CREATE_COST, WEEKLY_PRIZES } = await import('../core/clubs.js');
	let txt = `🏢 <b>Clubs</b>\n<i>Rooms run by people here. Every club gives you one free 30-minute visit.</i>\n`;
	if (boardData.isPremium) txt += `🌟 Premium: you get into every club free.\n`;

	if (boardData.leaderboard.length) {
		const medal = (n) => ['🥇', '🥈', '🥉', '4.', '5.'][n];
		txt += `\n🏆 <b>This week</b> (prizes on Monday)\n${boardData.leaderboard.map((r, i) => `${medal(i)} ${esc(r.title)} · ${r.score} active · ${r.prize} 🪙`).join('\n')}\n`;
	}

	const buttons = [];
	if (!boardData.clubs.length) {
		txt += `\n<i>No clubs yet. Open the first one: the 5 busiest clubs win up to ${WEEKLY_PRIZES[0]} 🪙 every week.</i>`;
	}
	for (const club of boardData.clubs) {
		let access;
		if (club.isOwner) access = '👑 yours';
		else if (club.isEmployee) access = '👥 you work here';
		else if (boardData.isPremium) access = '🌟 free for you';
		else if (club.hasActiveTicket) access = club.expiration === 0 ? '♾️ lifetime ticket' : `🎟️ ticket for ${Math.max(1, Math.ceil((club.expiration - Date.now()) / 3600000))} h`;
		else if (club.canTrial) access = '👀 free first visit';
		else access = `🎟️ from ${club.priceDay} 🪙/day`;
		const next = club.next ? `\n   📅 ${club.next.live ? 'Happening now' : whenLabel(club.next.startsAt, user || {}, lang)}: ${esc(club.next.title)}` : '';
		txt += `\n<b>${esc(club.title)}</b>${club.type === 'nsfw' ? ' 🔞' : ''} · 👥 ${club.inside} inside · ${access}${next}\n`;
		const row = [{ text: `🏢 ${club.title.slice(0, 28)}${club.inside ? ` · ${club.inside}` : ''}`, callback_data: `club_join_select_${club.id}` }];
		if (club.isOwner) row.push({ text: '⚙️ Manage', callback_data: `manage_club_${club.id}` });
		buttons.push(row);
	}

	buttons.push([{ text: `🏢 Open your club (${CREATE_COST} 🪙)`, callback_data: 'club_create_init' }]);
	buttons.push([{ text: t(lang, 'btn_back_hub'), callback_data: 'start_group' }]);
	return sendMenuOrEdit(chatId, txt.slice(0, 4000), buttons.slice(0, 30), token, msgId, 'HTML');
}

export async function renderClubManagePanelForTelegram(chatId, token, manageData, lang, msgId = null) {
	let txt = `⚙️ <b>${esc(manageData.title)}</b>: your club\n──────────────────────\n\n`;
	txt += `💰 Treasury: <b>${manageData.balance} 🪙</b> (80% of every ticket)\n`;
	txt += manageData.week
		? `🏆 This week: <b>#${manageData.week.rank}</b> with ${manageData.week.score} active people${manageData.week.prize ? ` (prize: ${manageData.week.prize} 🪙 on Monday)` : ''}\n`
		: `🏆 This week: not ranked yet. ${manageData.activeMin}+ messages from 3 different people put you on the board.\n`;
	if (manageData.lastPrize) txt += `🥇 Last prize: +${manageData.lastPrize.amount} 🪙 (#${manageData.lastPrize.rank})\n`;
	txt += `📅 Events planned here: <b>${manageData.upcoming}</b>\n`;
	txt += `\n🎟️ Tickets: day <code>${manageData.priceDay}</code> · week <code>${manageData.priceWeek}</code> · month <code>${manageData.priceMonth}</code> · lifetime <code>${manageData.priceLifetime}</code> 🪙\n`;
	txt += `<i>Tip: a regular event (every Friday…) brings people back. Events are on everyone's What's on.</i>`;

	const buttons = [
		[
			{ text: '📅 Plan an event', callback_data: 'ev_new' },
			{ text: '💸 Withdraw', callback_data: `club_withdraw_${manageData.id}` },
		],
		[
			{ text: '⚙️ Ticket prices', callback_data: `club_set_price_menu_${manageData.id}` },
			{ text: '👥 Employees', callback_data: `club_employees_${manageData.id}` },
		],
		[
			{ text: '📝 Name', callback_data: `club_edit_name_${manageData.id}` },
			{ text: '📝 Intro', callback_data: `club_edit_intro_${manageData.id}` },
			{ text: '📜 Rules', callback_data: `club_edit_rules_${manageData.id}` },
		],
		[{ text: '💰 Add coins to the treasury', callback_data: `club_deposit_${manageData.id}` }],
		[
			{ text: '❌ Close the club', callback_data: `club_dissolve_confirm_${manageData.id}` },
			{ text: '⬅️ Back', callback_data: 'back_chat' },
		],
	];
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export async function renderClubEmployeesPanelForTelegram(chatId, token, empData, lang, msgId = null) {
	let txt = `👥 <b>EMPLOYEE PAYROLL SHEET</b>\n`;
	txt += `──────────────────────\n\n`;
	txt += `Vault Balance: <b>${empData.balance} 🪙</b>\n`;
	txt += `Decent job verification requires <b>15 weekly messages</b> in this room [1].\n\n`;

	const buttons = [];
	if (empData.employees.length === 0) {
		txt += `<i>No employees are currently hired. Hire members using their group profile cards!</i>`;
	} else {
		empData.employees.forEach((emp) => {
			const paidLabel = emp.lastPaidAt > 0 ? new Date(emp.lastPaidAt).toLocaleDateString('en-GB') : 'Never';
			const qualifiedStr = emp.qualified ? '✅ Decent Job' : '❌ Inactive';

			txt += `• <b>${esc(emp.name)}</b> (<code>${emp.botId}</code>)\n`;
			txt += `  ├ Salary: <code>${emp.salary} 🪙/wk</code> | Weekly Activity: <b>${emp.msgCount}/15 msgs</b> (${qualifiedStr})\n`;
			txt += `  └ Last Paid: <code>${paidLabel}</code>\n\n`;

			if (emp.qualified) {
				buttons.push([{ text: `💰 Pay Salary to ${esc(emp.name)}`, callback_data: `club_pay_${empData.id}_${emp.userId}` }]);
			}
		});
	}

	buttons.push([{ text: '⚙️ Set Employee Salary', callback_data: `club_set_salary_menu_${empData.id}` }]);
	buttons.push([{ text: '⬅️ Back to Panel', callback_data: `manage_club_${empData.id}` }]);

	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

// ============================================================
// 📢 PRESERVED ENTRY-APIS (TELEGRAM EXPORTS)
// ============================================================

export async function sendClubsBoard(chatId, user, env, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const isPremium = user.wallet?.isPremium || false;
	const data = await getClubsBoardData(env, user, isPremium);
	return await renderClubsBoardForTelegram(chatId, token, data, lang, msgId, user);
}

export async function sendClubManagePanel(chatId, clubId, env, token, msgId = null) {
	const uData = await getUser(env, chatId);
	const lang = uData?.profile?.botLang || 'en';

	const data = await getClubManagePanelData(env, clubId);
	if (!data) return;

	return await renderClubManagePanelForTelegram(chatId, token, data, lang, msgId);
}

export async function sendClubEmployeesPanel(chatId, clubId, env, token, msgId = null) {
	const uData = await getUser(env, chatId);
	const lang = uData?.profile?.botLang || 'en';

	const data = await getClubEmployeesPanelData(env, clubId);
	if (!data) return;

	return await renderClubEmployeesPanelForTelegram(chatId, token, data, lang, msgId);
}
