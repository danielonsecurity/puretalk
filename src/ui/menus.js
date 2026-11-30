// src/ui/menus.js
import { sendMenuOrEdit } from '../lib/telegram.js';
import { t } from '../config/locales.js';

const COLS_DEFAULT = 2;

export async function sendListMenu(
	chatId,
	text,
	fullList,
	userList,
	prefix,
	token,
	msgId = null,
	cols = COLS_DEFAULT,
	lang = 'en',
	labels = null,
) {
	const buttons = [];
	const checkIcon = t(lang, 'icon_check');

	for (let i = 0; i < fullList.length; i += cols) {
		const row = [];
		for (let j = 0; j < cols; j++) {
			const idx = i + j;
			if (idx >= fullList.length) break;
			const id = fullList[idx];
			const displayLabel = labels ? labels[idx] : id;
			const isSel = userList.includes(id);
			row.push({ text: `${isSel ? checkIcon + ' ' : ''}${displayLabel}`, callback_data: `${prefix}_${id}` });
		}
		buttons.push(row);
	}
	buttons.push([{ text: t(lang, 'btn_back_prof'), callback_data: 'view_profile' }]);
	await sendMenuOrEdit(chatId, text, buttons, token, msgId, 'HTML');
}

export async function sendRadioMenu(
	chatId,
	text,
	fullList,
	selected,
	prefix,
	token,
	msgId = null,
	cols = COLS_DEFAULT,
	lang = 'en',
	labels = null,
) {
	const buttons = [];
	const radioOn = t(lang, 'icon_radio_sel') + ' ';
	const radioOff = t(lang, 'icon_radio_unsel') + ' ';

	for (let i = 0; i < fullList.length; i += cols) {
		const row = [];
		for (let j = 0; j < cols; j++) {
			const idx = i + j;
			if (idx >= fullList.length) break;
			const id = fullList[idx];
			const displayLabel = labels ? labels[idx] : id;
			const isSel = id === selected;
			row.push({ text: `${isSel ? radioOn : radioOff}${displayLabel}`, callback_data: `${prefix}_${id}` });
		}
		buttons.push(row);
	}
	buttons.push([{ text: t(lang, 'btn_back_prof'), callback_data: 'view_profile' }]);
	await sendMenuOrEdit(chatId, text, buttons, token, msgId, 'HTML');
}
