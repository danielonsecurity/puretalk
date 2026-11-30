// src/core/jail.js
//
// One place that puts people in jail, keeps them there and lets them out.
// Every path (community vote, moderator command, admin panel) goes through
// imprison()/release(); handlers call enforceJail() first, so a jailed user is
// always back in their jail room whatever route they tried.

import { getUser, saveUser, resolveIdentity, jailUser, releaseUser, getJailSentence, joinRoom } from '../lib/db.js';
import { sendMessageHTML } from '../lib/telegram.js';

export const JAIL_ROOMS = new Set(['sfw_jail', 'nsfw_jail']);
const ROOM_TITLE = { sfw_jail: 'Jail 🔒', nsfw_jail: 'Horny Jail 🔞' };

/** Buttons a jailed user may still press: games in the jail room, their own profile, help. */
const ALLOWED_IN_JAIL = [
	/^(ww|poker|masq|game|arcade|bj|throw_dice|bet)_/,
	/^(play_blackjack|game_spin|group_who|group_who_page_\d+|group_arcade|noop|rules|view_help|back_main)$/,
	/^(view_profile|view_botlang|view_languages|view_mood|view_interests|view_boundaries|view_titles|view_achievements|view_shop|shop_view_\w+)$/,
	/^(edit_|blang_|lang_|setg_|setp_|moodset_|int_|bnd_|equip_)/,
	/^fedpeer_/,
];

export function jailAllowsCallback(data) {
	return ALLOWED_IN_JAIL.some((re) => re.test(String(data || '')));
}

function pickJail(user, currentRoomType) {
	if (currentRoomType === 'nsfw') return 'nsfw_jail';
	if (currentRoomType === 'sfw') return 'sfw_jail';
	return user.groupId?.includes('nsfw') || user.profile?.nsfwEnabled ? 'nsfw_jail' : 'sfw_jail';
}

/** Leaves whatever the user is doing: 1v1 (partner told), room, queue, a visit elsewhere. */
async function detach(env, uuid, user) {
	if (user.state === 'in_1v1' && user.partnerId) {
		const { dispatchCallback } = await import('../handlers/api/dispatch.js');
		await dispatchCallback(env, uuid, 'confirm_stop_yes', null, { transport: 'internal' }).catch(() => {});
	}
	const fresh = (await getUser(env, uuid)) || user;
	if (fresh.groupId) {
		const { leaveGroup } = await import('./groups.js');
		await leaveGroup(env, uuid, fresh, env.BOT_TOKEN).catch(() => {});
	}
	const { dequeue } = await import('./matching.js');
	await dequeue(env, uuid).catch(() => {});
	const { getVisit, endVisit } = await import('../platform/federation/home.js');
	if (await getVisit(env, uuid).catch(() => null)) await endVisit(env, uuid, { reason: 'You were sent to jail.' }).catch(() => {});
	return (await getUser(env, uuid)) || fresh;
}

/** Puts the user into the jail room (the sentence must already exist). */
async function moveIntoJail(env, uuid, user, jailId) {
	user.state = 'in_group';
	user.groupId = jailId;
	user.partnerId = null;
	await saveUser(env, uuid, user);
	const roster = await joinRoom(env, jailId, uuid, user.profile?.botLang || 'en');
	const { announceJoin } = await import('../ui/sessions.js');
	await announceJoin(uuid, user, roster, { isLobby: true, type: jailId === 'nsfw_jail' ? 'nsfw' : 'sfw', topic: `lobby_name_${jailId}` }, env.BOT_TOKEN).catch(
		() => {},
	);
}

/**
 * Sentences a user. durationMs = 0 means until released by staff.
 * @returns {{ ok: true, jailId, uuid, name } | { ok: false, error }}
 */
export async function imprison(env, target, { durationMs = 30 * 60 * 1000, jailId = null, roomType = null, reason = '', notify = true } = {}) {
	const uuid = await resolveIdentity(env, target);
	let user = uuid && (await getUser(env, uuid));
	if (!user) return { ok: false, error: 'not_found' };
	if (user.isAdmin || user.isMod) return { ok: false, error: 'staff' };

	const fromRoom = user.groupId && !JAIL_ROOMS.has(user.groupId) ? user.groupId : null;
	const jail = jailId || pickJail(user, roomType);
	user = await detach(env, uuid, user);
	await jailUser(env, uuid, jail, durationMs, fromRoom);
	await moveIntoJail(env, uuid, user, jail);

	if (notify) {
		const howLong = durationMs ? `for ${Math.round(durationMs / 60000)} minutes` : 'until a moderator releases you';
		await sendMessageHTML(
			uuid,
			`🔒 <b>You have been sent to ${ROOM_TITLE[jail]} ${howLong}.</b>${reason ? `\nReason: ${reason.replace(/[<>&]/g, '')}` : ''}\n\nYou can talk to the other inmates here, but you can't leave or start other chats until your sentence ends.`,
			env.BOT_TOKEN,
		).catch(() => {});
	}
	const name = user.profile?.nickname && user.profile.nickname !== 'identity_anon' ? user.profile.nickname : user.tempName;
	return { ok: true, jailId: jail, uuid, name };
}

/** Ends a sentence and takes the user out of the jail room. */
export async function release(env, target, { notify = true } = {}) {
	const uuid = await resolveIdentity(env, target);
	const user = uuid && (await getUser(env, uuid));
	if (!user) return { ok: false, error: 'not_found' };
	const had = await getJailSentence(env, uuid);
	await releaseUser(env, uuid);
	if (JAIL_ROOMS.has(user.groupId)) {
		const { leaveGroup } = await import('./groups.js');
		await leaveGroup(env, uuid, user, env.BOT_TOKEN).catch(() => {});
		user.state = 'idle';
		user.groupId = null;
		await saveUser(env, uuid, user);
	}
	if (notify && had) {
		await sendMessageHTML(uuid, '🔓 <b>You have been released from jail.</b> Welcome back!', env.BOT_TOKEN).catch(() => {});
		const { showMainMenu } = await import('../ui/chat.js');
		await showMainMenu(uuid, env.BOT_TOKEN, user).catch(() => {});
	}
	return { ok: true, uuid, wasJailed: !!had };
}

/**
 * Called at the top of message and callback handling. A jailed user who is
 * not in their jail room (whatever path got them out) is put back.
 * @returns {Promise<{ sentence: object|null, movedBack: boolean }>}
 */
export async function enforceJail(env, user) {
	if (!user?.id || user.isAdmin || user.isMod) return { sentence: null, movedBack: false };
	const sentence = await getJailSentence(env, user.id);
	if (!sentence) return { sentence: null, movedBack: false };
	if (user.state === 'in_group' && user.groupId === sentence.jailId) return { sentence, movedBack: false };

	const detached = await detach(env, user.id, user);
	await moveIntoJail(env, user.id, detached, sentence.jailId);
	Object.assign(user, { state: 'in_group', groupId: sentence.jailId, partnerId: null });
	await sendMessageHTML(user.id, `🔒 <b>You are still in ${ROOM_TITLE[sentence.jailId]}.</b> You can't leave until your sentence ends.`, env.BOT_TOKEN).catch(
		() => {},
	);
	return { sentence, movedBack: true };
}
