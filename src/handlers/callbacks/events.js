// src/handlers/callbacks/events.js
//
// "📅 What's on" on Telegram: the schedule, an event's card (I'm going, Join,
// cancel), planning one step by step (place, activity, title, day, hour, minute,
// repeat, public or invite-only), setting your own time once, and moderator review.
// The rules are in core/events.js. The plan in progress is kept in KV.

import { t } from '../../config/locales.js';
import { esc, chunkArray } from '../../lib/utils.js';
import { answerCallback, sendMenuOrEdit, sendMessageHTML } from '../../lib/telegram.js';
import { getKV, putKV, delKV, saveUser } from '../../lib/db.js';
import * as events from '../../core/events.js';

const draftKey = (uid) => `ev_draft:${uid}`;
const getDraft = async (env, uid) => (await getKV(env, draftKey(uid), null).catch(() => null)) || {};
const putDraft = (env, uid, d) => putKV(env, draftKey(uid), d);

export async function handleEventCallbacks(context) {
	const { env, user, data, chatId, token, msgId, cb, ctx } = context;
	const lang = user.profile?.botLang || 'en';
	let answered = false;
	const ack = async (text = '', alert = false) => {
		if (answered) return;
		answered = true;
		await answerCallback(cb.id, token, text, alert).catch(() => {});
	};
	try {
		return await route();
	} finally {
		await ack();
	}

	async function route() {
		// --- Your time (asked once; changeable from the schedule) ---
		if (data === 'tz_menu' || data.startsWith('tz_menu_')) return sendTzPicker(chatId, user, token, msgId, data.slice(8) || 'ev_list');
		if (data.startsWith('tz_set_')) {
			const [off, ...rest] = data.slice(7).split('_');
			const offset = parseInt(off, 10);
			if (!events.TZ_OFFSETS.includes(offset)) return ack('❌', true);
			user.tzOffset = offset;
			await saveUser(env, user.id, user);
			await ack(t(lang, 'ev_tz_saved', { time: events.clock(Date.now(), offset) }));
			const next = rest.join('_') || 'ev_list';
			if (next === 'ev_new') return startPlanning();
			if (next === 'ev_from_party') return fromParty();
			return sendSchedule(env, chatId, user, token, msgId);
		}

		if (data === 'ev_list') {
			if (user.tzOffset === null || user.tzOffset === undefined) return sendTzPicker(chatId, user, token, msgId, 'ev_list');
			return sendSchedule(env, chatId, user, token, msgId);
		}
		if (data.startsWith('ev_view_')) return sendEventCard(env, chatId, user, data.slice(8), token, msgId);

		if (data.startsWith('ev_rsvp_') || data.startsWith('ev_going_')) {
			// ev_rsvp_ (the card) switches; ev_going_ (announcements, friends) only ever adds you.
			const add = data.startsWith('ev_going_');
			const id = data.slice(add ? 9 : 8);
			const ev = await events.getEvent(env, id);
			if (ev?.hostId === user.id) {
				await ack(t(lang, 'ev_err_host_going'), true);
				return sendEventCard(env, chatId, user, id, token, msgId);
			}
			const going = add || !(await env.DB.prepare('SELECT 1 FROM event_rsvps WHERE event_id = ? AND user_id = ?').bind(id, user.id).first());
			const r = await events.setRsvp(env, user, id, going);
			if (!r.ok) return ack(r.message, true);
			await ack(t(lang, going ? 'ev_toast_going' : 'ev_toast_not_going'));
			return sendEventCard(env, chatId, user, ev.id, token, msgId);
		}

		// --- Featuring and prizes (core/events.js; coins through core/wallet.js) ---
		if (data.startsWith('ev_feat_')) {
			const r = await events.featureEvent(env, user, data.slice(8), token);
			if (!r.ok) return ack(r.message, true);
			await ack(t(lang, 'ev_toast_featured'), true);
			return sendEventCard(env, chatId, user, data.slice(8), token, msgId);
		}
		if (data.startsWith('ev_prizeadd_')) {
			const [id, amount] = data.slice(12).split(':');
			const r = await events.addPrize(env, user, id, Number(amount));
			if (!r.ok) return ack(r.message, true);
			await ack(t(lang, 'ev_toast_prize', { amount: r.prize }));
			return sendEventCard(env, chatId, user, id, token, msgId);
		}
		if (data.startsWith('ev_prizeto_')) {
			const [id, idx] = data.slice(11).split(':');
			const r = await events.givePrize(env, user, id, Number(idx), token);
			if (!r.ok) return ack(r.message, true);
			await ack(t(lang, 'ev_toast_prize_given', { amount: r.amount, name: r.winner }), true);
			return sendEventCard(env, chatId, user, id, token, msgId);
		}
		if (data.startsWith('ev_prizegive_')) {
			const id = data.slice(13);
			const ev = await events.getEvent(env, id);
			if (!ev) return ack(t(lang, 'ev_err_gone'), true);
			const v = await events.eventView(env, ev, user, lang);
			if (!v.canGivePrize) return ack(t(lang, 'ev_err_prize_not_yet'), true);
			if (!v.goingNames.length) return ack(t(lang, 'ev_err_prize_who'), true);
			const buttons = v.goingNames.map((n, i) => [{ text: `🏆 ${n}`, callback_data: `ev_prizeto_${id}:${i}` }]);
			buttons.push([{ text: t(lang, 'btn_ev_keep'), callback_data: `ev_view_${id}` }]);
			return sendMenuOrEdit(chatId, t(lang, 'ev_prize_pick', { amount: v.prize, title: esc(v.title) }), buttons, token, msgId, 'HTML');
		}
		if (data.startsWith('ev_prize_')) {
			const id = data.slice(9);
			const buttons = [events.PRIZE_AMOUNTS.map((n) => ({ text: `🏆 ${n}`, callback_data: `ev_prizeadd_${id}:${n}` })), [{ text: t(lang, 'btn_ev_keep'), callback_data: `ev_view_${id}` }]];
			return sendMenuOrEdit(chatId, t(lang, 'ev_prize_ask', { coins: user.wallet.coins }), buttons, token, msgId, 'HTML');
		}

		if (data.startsWith('ev_go_')) {
			const r = await events.goToEvent(env, user, data.slice(6), ctx, cb._transport === 'web' ? 'web' : 'telegram');
			if (!r.ok) return ack(r.message, true);
			return ack();
		}

		if (data.startsWith('ev_cancel_')) {
			const rest = data.slice(10);
			const mode = rest.startsWith('one_') ? 'one' : rest.startsWith('all_') ? 'all' : null;
			const id = mode ? rest.slice(4) : rest;
			const ev = await events.getEvent(env, id);
			if (!ev) return ack(t(lang, 'ev_err_gone'), true);
			if (!mode) {
				const buttons = [[{ text: t(lang, 'btn_ev_cancel_one'), callback_data: `ev_cancel_one_${id}` }]];
				if (ev.seriesId) buttons.push([{ text: t(lang, 'btn_ev_cancel_all'), callback_data: `ev_cancel_all_${id}` }]);
				buttons.push([{ text: t(lang, 'btn_ev_keep'), callback_data: `ev_view_${id}` }]);
				return sendMenuOrEdit(chatId, t(lang, 'ev_cancel_confirm', { title: esc(ev.title) }), buttons, token, msgId, 'HTML');
			}
			const r = await events.cancelEvent(env, user, id, { series: mode === 'all' }, token);
			if (!r.ok) return ack(r.message, true);
			await ack(t(lang, 'ev_toast_cancelled'));
			return sendSchedule(env, chatId, user, token, msgId);
		}

		// --- Moderators ---
		if (data.startsWith('ev_mod_')) {
			if (!user.isMod && !user.isAdmin) return ack('⛔', true);
			const approve = data.startsWith('ev_mod_ok_');
			const ev = await events.reviewEvent(env, data.slice(10), approve, token);
			if (!ev) return ack('Already reviewed.', true);
			await ack(approve ? '✅ Approved' : '🗑 Rejected');
			return sendMenuOrEdit(chatId, `${approve ? '✅ Approved' : '🗑 Rejected'}: <i>${esc(ev.title)}</i>`, [], token, msgId, 'HTML');
		}

		// --- Planning ---
		// From "Host a party": its name and who can see it are known; pick the day and time.
		if (data === 'ev_from_party') {
			if (user.tzOffset === null || user.tzOffset === undefined) return sendTzPicker(chatId, user, token, msgId, 'ev_from_party');
			return fromParty();
		}
		if (data === 'ev_new') {
			if (user.tzOffset === null || user.tzOffset === undefined) return sendTzPicker(chatId, user, token, msgId, 'ev_new');
			return startPlanning();
		}
		const d = await getDraft(env, user.id);
		// An old button from a plan that's gone (or another one started since): start again.
		const needs = { ev_title_default: ['place', 'activity'], ev_title_back: ['title'], ev_day_: ['title'], ev_hr_: ['title', 'day'], ev_min_: ['title', 'day', 'hour'], ev_rep_: ['startsAt'], ev_vis_: ['startsAt'], ev_create: ['startsAt'] };
		const need = Object.entries(needs).find(([k]) => data.startsWith(k))?.[1];
		if (need && need.some((f) => d[f] === undefined || d[f] === null || !d.place)) return startPlanning();
		if (data.startsWith('ev_pl_')) {
			const place = d.places?.[parseInt(data.slice(6), 10)];
			if (!place) return startPlanning();
			d.place = place;
			await putDraft(env, user.id, d);
			const buttons = chunkArray(
				Object.entries(events.ACTIVITIES).map(([k, a]) => ({ text: `${a.emoji} ${t(lang, `ev_act_${k}`)}`, callback_data: `ev_act_${k}` })),
				2,
			);
			buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]);
			return sendMenuOrEdit(chatId, t(lang, 'ev_step_activity', { place: esc(place.name) }), buttons, token, msgId, 'HTML');
		}
		if (data.startsWith('ev_act_')) {
			const activity = data.slice(7);
			if (!events.ACTIVITIES[activity] || !d.place) return startPlanning();
			d.activity = activity;
			await putDraft(env, user.id, d);
			user.awaitingInput = 'ev_title';
			await saveUser(env, user.id, user);
			const def = events.defaultTitle(activity, lang);
			return sendMenuOrEdit(
				chatId,
				t(lang, 'ev_step_title', { def: esc(def) }),
				[[{ text: t(lang, 'btn_ev_use_title', { title: def }), callback_data: 'ev_title_default' }], [{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]],
				token,
				msgId,
				'HTML',
			);
		}
		if (data === 'ev_title_default') {
			if (!d.activity) return startPlanning();
			d.title = events.defaultTitle(d.activity, lang);
			await putDraft(env, user.id, d);
			user.awaitingInput = null;
			await saveUser(env, user.id, user);
			return sendDayStep(env, chatId, user, token, msgId);
		}
		if (data === 'ev_title_back') return sendDayStep(env, chatId, user, token, msgId);
		if (data.startsWith('ev_day_')) {
			d.day = parseInt(data.slice(7), 10);
			await putDraft(env, user.id, d);
			return sendHourStep(chatId, user, d, token, msgId);
		}
		if (data.startsWith('ev_hr_')) {
			d.hour = parseInt(data.slice(6), 10);
			await putDraft(env, user.id, d);
			return sendMinuteStep(chatId, user, d, token, msgId);
		}
		if (data.startsWith('ev_min_')) {
			d.minute = parseInt(data.slice(7), 10);
			d.startsAt = events.startsAtFrom(d.day, d.hour, d.minute, user.tzOffset || 0);
			if (d.startsAt < Date.now() + events.MIN_AHEAD_MS - 60000) {
				await ack(t(lang, 'ev_err_too_soon'), true);
				return sendHourStep(chatId, user, d, token, msgId);
			}
			await putDraft(env, user.id, d);
			const buttons = [
				events.REPEATS.map((r) => ({ text: t(lang, `btn_ev_repeat_${r}`), callback_data: `ev_rep_${r}` })),
				[{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }],
			];
			return sendMenuOrEdit(chatId, t(lang, 'ev_step_repeat', { when: events.whenLabel(d.startsAt, user, lang) }), buttons, token, msgId, 'HTML');
		}
		if (data.startsWith('ev_rep_')) {
			d.repeat = data.slice(7);
			await putDraft(env, user.id, d);
			if (d.place?.kind === 'party' && d.isPrivate === undefined) {
				const buttons = [
					[{ text: t(lang, 'btn_party_public'), callback_data: 'ev_vis_pub' }],
					[{ text: t(lang, 'btn_party_private'), callback_data: 'ev_vis_priv' }],
					[{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }],
				];
				return sendMenuOrEdit(chatId, t(lang, 'ev_step_visibility'), buttons, token, msgId, 'HTML');
			}
			return sendConfirm(env, chatId, user, d, token, msgId);
		}
		if (data.startsWith('ev_vis_')) {
			d.isPrivate = data === 'ev_vis_priv';
			await putDraft(env, user.id, d);
			return sendConfirm(env, chatId, user, d, token, msgId);
		}
		if (data === 'ev_create') {
			if (!d.place || !d.startsAt) return startPlanning();
			const r = await events.createEvent(env, user, { title: d.title, activity: d.activity, place: d.place.key, startsAt: d.startsAt, repeat: d.repeat, isPrivate: d.isPrivate }, token);
			if (!r.ok) return ack(r.message, true);
			await delKV(env, draftKey(user.id)).catch(() => {});
			await ack(t(lang, r.status === 'pending' ? 'ev_toast_pending' : 'ev_toast_planned'), r.status === 'pending');
			return sendEventCard(env, chatId, user, r.event.id, token, msgId);
		}
	}

	async function fromParty() {
		const p = user.pendingParty || {};
		const places = await events.placesFor(env, user, lang);
		const place = places.find((x) => x.key === `party_${p.type === 'nsfw' ? 'nsfw' : 'sfw'}`);
		if (!place) return startPlanning();
		await putDraft(env, user.id, { places, place, activity: 'hangout', title: events.cleanTitle(p.topic) || events.defaultTitle('hangout', lang), isPrivate: !!p.isPrivate });
		return sendDayStep(env, chatId, user, token, msgId);
	}

	async function startPlanning() {
		const places = await events.placesFor(env, user, lang);
		await putDraft(env, user.id, { places });
		const buttons = places.map((p, i) => [{ text: `${p.kind === 'party' ? '🎉 ' : p.kind === 'lobby' ? '🛋️ ' : ''}${p.name}${p.review ? ' 🛡️' : ''}`, callback_data: `ev_pl_${i}` }]);
		buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]);
		return sendMenuOrEdit(chatId, t(lang, 'ev_step_place'), buttons, token, msgId, 'HTML');
	}
}

/** Called from handlers/input.js with the typed title. */
export async function handleEventTitleInput(env, chatId, user, text, token) {
	const lang = user.profile?.botLang || 'en';
	const title = events.cleanTitle(text);
	if (title.length < events.TITLE_MIN) return sendMessageHTML(chatId, t(lang, 'ev_err_title', { min: events.TITLE_MIN, max: events.TITLE_MAX }), token);
	const d = await getDraft(env, user.id);
	user.awaitingInput = null;
	await saveUser(env, user.id, user);
	if (!d.activity) return sendMessageHTML(chatId, t(lang, 'ev_err_gone'), token);
	d.title = title;
	await putDraft(env, user.id, d);
	return sendDayStep(env, chatId, user, token, null);
}

// ============================================================
// Screens
// ============================================================

export async function sendTzPicker(chatId, user, token, msgId, next = 'ev_list') {
	const lang = user.profile?.botLang || 'en';
	const now = Date.now();
	const opts = events.TZ_OFFSETS.map((off) => ({ off, time: events.clock(now, off) })).sort((a, b) => a.time.localeCompare(b.time));
	const buttons = chunkArray(
		opts.map((o) => ({ text: o.time, callback_data: `tz_set_${o.off}_${next}` })),
		4,
	);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);
	return sendMenuOrEdit(chatId, t(lang, 'ev_tz_ask'), buttons, token, msgId, 'HTML');
}

const line = (v, user, lang) =>
	`${v.status === 'live' ? '🟢' : events.clock(v.startsAt, user.tzOffset ?? 0)} ${v.featured ? '⭐' : ''}${v.prize && v.prizeStatus === 'held' ? '🏆' : ''}${v.emoji} <b>${esc(v.title)}</b> · ${esc(v.place.name)}${v.going ? ` · ${t(lang, 'ev_going_n', { n: v.going })}` : ''}${v.youGoing ? ' ✅' : ''}${v.repeat !== 'none' ? ' 🔁' : ''}`;

export async function sendSchedule(env, chatId, user, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const off = user.tzOffset ?? 0;
	const list = await events.listEvents(env, user);
	const views = await Promise.all(list.map((ev) => events.eventView(env, ev, user, lang)));
	let txt = t(lang, 'ev_list_title', { now: events.clock(Date.now(), off) });
	const section = (vs, header) => {
		if (!vs.length) return '';
		let out = header ? `\n\n<b>${header}</b>` : '';
		const live = vs.filter((v) => v.status === 'live');
		if (live.length) out += `\n\n<b>${t(lang, 'ev_now')}</b>\n${live.map((v) => line(v, user, lang)).join('\n')}`;
		let day = null;
		for (const v of vs.filter((x) => x.status !== 'live')) {
			const label = events.dayLabel(v.startsAt, off, lang);
			if (label !== day) {
				out += `\n\n<b>${label}</b>`;
				day = label;
			}
			out += `\n${line(v, user, lang)}`;
		}
		return out;
	};
	const featured = views.filter((v) => v.featured && v.status !== 'live');
	if (featured.length) txt += `\n\n<b>⭐ ${t(lang, 'ev_featured')}</b>\n${featured.map((v) => `${events.dayLabel(v.startsAt, off, lang)} ${line(v, user, lang)}`).join('\n')}`;
	const sfw = views.filter((v) => v.type !== 'nsfw');
	const nsfw = views.filter((v) => v.type === 'nsfw');
	if (!views.length) txt += `\n\n${t(lang, 'ev_list_empty')}`;
	txt += section(sfw, nsfw.length ? t(lang, 'ev_section_sfw') : null);
	txt += section(nsfw, t(lang, 'ev_section_nsfw'));
	const mine = (await events.upcomingOf(env, user.id)).filter((e) => e.status === 'pending');
	if (mine.length) txt += `\n\n${t(lang, 'ev_your_pending', { n: mine.length })}`;

	const buttons = chunkArray(
		[...views.filter((v) => v.status === 'live'), ...views.filter((v) => v.status !== 'live')].slice(0, 10).map((v) => ({
			text: `${v.status === 'live' ? '🟢' : events.clock(v.startsAt, off)} ${v.emoji} ${v.title.slice(0, 20)}`,
			callback_data: `ev_view_${v.id}`,
		})),
		2,
	);
	buttons.push([
		{ text: t(lang, 'btn_ev_plan'), callback_data: 'ev_new' },
		{ text: t(lang, 'btn_ev_my_time'), callback_data: 'tz_menu' },
	]);
	buttons.push([{ text: t(lang, 'btn_back_main'), callback_data: 'back_main' }]);
	return sendMenuOrEdit(chatId, txt.slice(0, 4000), buttons, token, msgId, 'HTML');
}

export async function sendEventCard(env, chatId, user, id, token, msgId = null) {
	const lang = user.profile?.botLang || 'en';
	const ev = await events.getEvent(env, id);
	const list = ev ? await events.listEvents(env, user, { days: 15, roomId: ev.roomId || undefined }).catch(() => []) : [];
	const visible = ev && (ev.hostId === user.id || user.isMod || user.isAdmin || list.some((e) => e.id === ev.id));
	if (!visible) return sendMenuOrEdit(chatId, t(lang, 'ev_err_gone'), [[{ text: t(lang, 'btn_ev_all'), callback_data: 'ev_list' }]], token, msgId, 'HTML');
	const v = await events.eventView(env, ev, user, lang);
	const statusLine =
		ev.status === 'pending'
			? t(lang, 'ev_status_pending')
			: ev.status === 'live'
			? t(lang, 'ev_status_live')
			: ['cancelled', 'rejected', 'expired', 'done'].includes(ev.status)
			? t(lang, `ev_status_${ev.status}`)
			: `🕐 <b>${events.whenLabel(ev.startsAt, user, lang)}</b> (${events.relLabel(ev.startsAt, lang)})`;
	const txt = t(lang, 'ev_card', {
		emoji: v.emoji,
		title: esc(v.title),
		status: statusLine,
		activity: v.activityLabel,
		place: esc(v.place.name),
		host: esc(v.host),
		going: v.going,
		repeat: v.repeat !== 'none' ? `\n🔁 ${t(lang, `ev_repeats_${v.repeat}`)}` : '',
		nsfw: v.type === 'nsfw' ? ' · 🔞' : '',
		share: v.isPrivate && v.isHost ? `\n\n${t(lang, 'ev_share_private', { link: v.link })}` : v.isHost ? `\n\n${t(lang, 'ev_share', { link: v.link })}` : '',
	});
	const extra =
		(v.featured ? `\n⭐ ${t(lang, 'ev_featured')}` : '') +
		(v.prize ? `\n🏆 ${v.prizeStatus === 'given' ? t(lang, 'ev_prize_won_by', { amount: v.prize, name: esc(v.prizeWinner || '') }) : t(lang, 'ev_prize_line', { amount: v.prize })}` : '');
	const buttons = [];
	if (ev.status === 'live') buttons.push([{ text: t(lang, 'btn_ev_join'), callback_data: `ev_go_${ev.id}` }]);
	if (['scheduled', 'live'].includes(ev.status) && !v.isHost)
		buttons.push([{ text: t(lang, v.youGoing ? 'btn_ev_not_going' : 'btn_ev_going'), callback_data: `ev_rsvp_${ev.id}` }]);
	if (v.isHost && ['scheduled', 'live'].includes(ev.status)) {
		const row = [];
		if (!v.featured && !v.isPrivate) row.push({ text: t(lang, 'btn_ev_feature', { price: (await import('../../core/coin-rules.js')).coinRule('feature_event') }), callback_data: `ev_feat_${ev.id}` });
		if (v.prizeStatus !== 'given') row.push({ text: t(lang, v.prize ? 'btn_ev_prize_more' : 'btn_ev_prize_add'), callback_data: `ev_prize_${ev.id}` });
		if (row.length) buttons.push(row);
	}
	if (v.canGivePrize) buttons.push([{ text: t(lang, 'btn_ev_prize_give', { amount: v.prize }), callback_data: `ev_prizegive_${ev.id}` }]);
	if (['pending', 'scheduled', 'live'].includes(ev.status) && (v.isHost || user.isMod || user.isAdmin)) buttons.push([{ text: t(lang, 'btn_ev_cancel'), callback_data: `ev_cancel_${ev.id}` }]);
	buttons.push([{ text: t(lang, 'btn_ev_all'), callback_data: 'ev_list' }]);
	return sendMenuOrEdit(chatId, txt + extra, buttons, token, msgId, 'HTML');
}

async function sendDayStep(env, chatId, user, token, msgId) {
	const lang = user.profile?.botLang || 'en';
	const off = user.tzOffset ?? 0;
	const now = Date.now();
	const days = [...Array(8).keys()].filter((n) => n > 0 || new Date(now + off * 60000).getUTCHours() < 23);
	const buttons = chunkArray(
		days.map((n) => ({ text: events.dayLabel(events.startsAtFrom(n, 12, 0, off, now), off, lang, now), callback_data: `ev_day_${n}` })),
		2,
	);
	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]);
	return sendMenuOrEdit(chatId, t(lang, 'ev_step_day'), buttons, token, msgId, 'HTML');
}

function sendHourStep(chatId, user, d, token, msgId) {
	const lang = user.profile?.botLang || 'en';
	const off = user.tzOffset ?? 0;
	const now = Date.now();
	const hours = [...Array(24).keys()].filter((h) => events.startsAtFrom(d.day, h, 45, off, now) >= now + events.MIN_AHEAD_MS);
	const buttons = chunkArray(
		hours.map((h) => ({ text: `${String(h).padStart(2, '0')}:00`, callback_data: `ev_hr_${h}` })),
		4,
	);
	buttons.push([{ text: t(lang, 'btn_ev_other_day'), callback_data: 'ev_title_back' }]);
	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]);
	return sendMenuOrEdit(chatId, t(lang, 'ev_step_hour', { day: events.dayLabel(events.startsAtFrom(d.day, 12, 0, off, now), off, lang, now) }), buttons, token, msgId, 'HTML');
}

function sendMinuteStep(chatId, user, d, token, msgId) {
	const lang = user.profile?.botLang || 'en';
	const off = user.tzOffset ?? 0;
	const now = Date.now();
	const mins = [0, 15, 30, 45].filter((m) => events.startsAtFrom(d.day, d.hour, m, off, now) >= now + events.MIN_AHEAD_MS - 60000);
	const hh = String(d.hour).padStart(2, '0');
	const buttons = [mins.map((m) => ({ text: `${hh}:${String(m).padStart(2, '0')}`, callback_data: `ev_min_${m}` }))];
	buttons.push([{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]);
	return sendMenuOrEdit(chatId, t(lang, 'ev_step_minute'), buttons, token, msgId, 'HTML');
}

async function sendConfirm(env, chatId, user, d, token, msgId) {
	const lang = user.profile?.botLang || 'en';
	const txt = t(lang, 'ev_step_confirm', {
		emoji: events.ACTIVITIES[d.activity]?.emoji || '📅',
		title: esc(d.title),
		activity: t(lang, `ev_act_${d.activity}`),
		place: esc(d.place.name) + (d.place.kind === 'party' && d.isPrivate ? ` (${t(lang, 'ev_invite_only')})` : ''),
		when: events.whenLabel(d.startsAt, user, lang),
		repeat: d.repeat && d.repeat !== 'none' ? `\n🔁 ${t(lang, `ev_repeats_${d.repeat}`)}` : '',
		review: d.place.review ? `\n\n${t(lang, 'ev_needs_review')}` : '',
	});
	const buttons = [[{ text: t(lang, 'btn_ev_create'), callback_data: 'ev_create' }], [{ text: t(lang, 'btn_cancel'), callback_data: 'ev_list' }]];
	return sendMenuOrEdit(chatId, txt, buttons, token, msgId, 'HTML');
}

export { sendDayStep };
