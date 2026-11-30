// src/core/polls.js
import { getUser } from '../lib/db.js';
import { sendMessageHTML, tg } from '../lib/telegram.js';
import { t } from '../config/locales.js';
import { esc } from '../lib/utils.js';
import { getRoster } from './groups.js';

// Helper to resolve voter name
async function resolveVoterName(env, userId) {
	const uData = await getUser(env, userId);
	if (!uData) return 'Anon';
	const hasRealNick = uData.profile?.nickname && uData.profile.nickname !== 'identity_anon' && uData.profile.nickname !== 'Anon';
	return hasRealNick ? uData.profile.nickname : uData.tempName || 'Anon';
}

// Helper to load complete Poll object relationally
export async function getPoll(db, groupId) {
	const pollRow = await db.prepare('SELECT * FROM polls WHERE group_id = ?').bind(groupId).first();
	if (!pollRow) return null;

	const votesRows = await db.prepare('SELECT user_id, option_index FROM poll_votes WHERE group_id = ?').bind(groupId).all();
	const votes = {};
	for (const r of votesRows.results || []) {
		votes[r.user_id] = r.option_index;
	}

	const msgsRows = await db.prepare('SELECT user_id, message_id FROM poll_messages WHERE group_id = ?').bind(groupId).all();
	const messageIds = {};
	for (const r of msgsRows.results || []) {
		messageIds[r.user_id] = r.message_id;
	}

	return {
		groupId: pollRow.group_id,
		creatorId: pollRow.creator_id,
		title: pollRow.title,
		isAnonymous: !!pollRow.is_anonymous,
		options: JSON.parse(pollRow.options),
		votes,
		messageIds,
	};
}

export async function renderCustomPoll(env, poll, lang) {
	const votes = poll.votes || {};
	const totalVotes = Object.keys(votes).length;

	let txt = `📊 <b>${esc(poll.title)}</b>\n`;
	const modeLabel = poll.isAnonymous ? t(lang, 'poll_mode_anon') : t(lang, 'poll_mode_public');
	txt += `<i>(${modeLabel})</i>\n\n`;

	for (let idx = 0; idx < poll.options.length; idx++) {
		const opt = poll.options[idx];

		const voterIds = Object.entries(votes)
			.filter(([uid, optIdx]) => optIdx === idx)
			.map(([uid]) => uid);

		const count = voterIds.length;
		const percent = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;

		const barLength = 10;
		const filled = Math.round((percent / 100) * barLength);
		const bar = '▓'.repeat(filled) + '░'.repeat(barLength - filled);

		txt += `<b>${idx + 1}. ${esc(opt)}</b>\n`;
		txt += `<code>${bar}</code> ${percent}% (${count} ${t(lang, 'poll_votes_count')})\n`;

		if (!poll.isAnonymous) {
			if (voterIds.length === 0) {
				txt += `└ <i>(No votes)</i>\n`;
			} else {
				let voterNames = [];
				for (const vid of voterIds) {
					const name = await resolveVoterName(env, vid);
					voterNames.push(esc(name));
				}
				txt += `└ 👥 ${voterNames.join(', ')}\n`;
			}
		}
		txt += `\n`;
	}

	txt += t(lang, 'poll_total_voters', { totalVotes });
	return txt;
}

export async function createCustomPoll(env, groupId, creatorId, title, isAnonymous, options, token) {
	await env.DB.batch([
		env.DB.prepare('DELETE FROM polls WHERE group_id = ?').bind(groupId),
		env.DB.prepare('DELETE FROM poll_votes WHERE group_id = ?').bind(groupId),
		env.DB.prepare('DELETE FROM poll_messages WHERE group_id = ?').bind(groupId),
	]);

	await env.DB.prepare('INSERT INTO polls (group_id, creator_id, title, is_anonymous, options, created_at) VALUES (?, ?, ?, ?, ?, ?)')
		.bind(groupId, creatorId.toString(), title, isAnonymous ? 1 : 0, JSON.stringify(options), Date.now())
		.run();

	const roster = await getRoster(env, groupId);
	const poll = {
		groupId,
		creatorId: creatorId.toString(),
		title,
		isAnonymous,
		options,
		votes: {},
		messageIds: {},
	};

	for (const item of roster) {
		const mId = item.split('|')[0];
		const mData = await getUser(env, mId);
		const mLang = mData?.profile?.botLang || 'en';

		const text = await renderCustomPoll(env, poll, mLang);
		const buttons = poll.options.map((opt, index) => [{ text: `${index + 1}. ${opt}`, callback_data: `poll_vote_${groupId}_${index}` }]);

		const res = await tg(
			'sendMessage',
			{
				chat_id: mId,
				text,
				parse_mode: 'HTML',
				reply_markup: { inline_keyboard: buttons },
			},
			token,
		);

		if (res?.ok && res.result?.message_id) {
			const mIdStr = mId.toString();
			const msgIdStr = res.result.message_id.toString();

			await env.DB.prepare('INSERT INTO poll_messages (group_id, user_id, message_id) VALUES (?, ?, ?)')
				.bind(groupId, mIdStr, msgIdStr)
				.run();
			poll.messageIds[mIdStr] = msgIdStr;
		}
	}
}

export async function castCustomPollVote(env, groupId, userId, optionIdx, token) {
	const poll = await getPoll(env.DB, groupId);
	if (!poll) return { success: false, err: 'poll_err_not_found' };

	const userIdStr = userId.toString();
	const alreadyVotedValue = poll.votes[userIdStr];

	await env.DB.prepare(
		`INSERT INTO poll_votes (group_id, user_id, option_index, created_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(group_id, user_id) DO UPDATE SET option_index = excluded.option_index, created_at = excluded.created_at`,
	)
		.bind(groupId, userIdStr, optionIdx, Date.now())
		.run();

	poll.votes[userIdStr] = optionIdx;

	const roster = await getRoster(env, groupId);
	for (const item of roster) {
		const mId = item.split('|')[0];
		const msgId = poll.messageIds[mId];
		if (!msgId) continue;

		const mData = await getUser(env, mId);
		const mLang = mData?.profile?.botLang || 'en';

		const text = await renderCustomPoll(env, poll, mLang);
		const buttons = poll.options.map((opt, index) => [{ text: `${index + 1}. ${opt}`, callback_data: `poll_vote_${groupId}_${index}` }]);

		await tg(
			'editMessageText',
			{
				chat_id: mId,
				message_id: msgId,
				text,
				parse_mode: 'HTML',
				reply_markup: { inline_keyboard: buttons },
			},
			token,
		).catch(() => {});
	}

	return { success: true, changed: alreadyVotedValue !== undefined };
}
