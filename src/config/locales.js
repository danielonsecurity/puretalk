import { en } from './locales/en/index.js';
import { ar } from './locales/ar/index.js';
import { bn } from './locales/bn/index.js';
import { de } from './locales/de/index.js';
import { es } from './locales/es/index.js';
import { fa } from './locales/fa/index.js';
import { fr } from './locales/fr/index.js';
import { hi } from './locales/hi/index.js';
import { id } from './locales/id/index.js';
import { it } from './locales/it/index.js';
import { ja } from './locales/ja/index.js';
import { ko } from './locales/ko/index.js';
import { ms } from './locales/ms/index.js';
import { nl } from './locales/nl/index.js';
import { pl } from './locales/pl/index.js';
import { pt } from './locales/pt/index.js';
import { ro } from './locales/ro/index.js';
import { ru } from './locales/ru/index.js';
import { th } from './locales/th/index.js';
import { tl } from './locales/tl/index.js';
import { tr } from './locales/tr/index.js';
import { uk } from './locales/uk/index.js';
import { ur } from './locales/ur/index.js';
import { vi } from './locales/vi/index.js';
import { zh } from './locales/zh/index.js';
import { getLangId } from './geo.js';

export const STRINGS = {
	en: en, // Clean ID-based keys
	de: de,
	id: id,
	ru: ru,
	ro: ro,
	es: es,
	fr: fr,
	pt: pt,
	it: it,
	pl: pl,
	uk: uk,
	zh: zh,
	ja: ja,
	ko: ko,
	hi: hi,
	bn: bn,
	ms: ms,
	vi: vi,
	th: th,
	tl: tl,
	ar: ar,
	fa: fa,
	tr: tr,
	ur: ur,
	nl: nl,
};

// The server's own name (config/brand.js) and bot, in place of PureTalk's. Set by config/instance.js.
let ownName = null;
export function setBrandName(name) {
	ownName = name && name !== 'PureTalk' ? name : null;
}
function branded(text) {
	if (!/puretalk/i.test(text)) return text;
	const bot = globalThis.env?.BOT_USERNAME;
	if (bot) text = text.replace(/@PureTalk(Chat)?Bot\b/g, () => `@${bot}`);
	return ownName ? text.replace(/(?<![@/])\b(PureTalk|PURETALK)\b/g, (m) => (m === 'PURETALK' ? ownName.toUpperCase() : ownName)) : text;
}

// {coin_daily} and the like in a text: what the admin set (core/coin-rules.js gives the number).
let coinNumber = null;
export const setCoinNumbers = (f) => (coinNumber = f);

export function t(langInput, key, vars = {}) {
	const langId = langInput?.length > 5 ? getLangId(langInput) : langInput || 'en';
	const dictionary = STRINGS[langId] || STRINGS['en'];

	let text = dictionary[key];
	if (!text) {
		text = STRINGS['en'][key] || key;
	}
	if (typeof text === 'string') text = branded(text).replace(/\{coin_(\w+)\}/g, (m, rule) => coinNumber?.(rule) ?? m);

	for (const [k, v] of Object.entries(vars)) {
		text = text.replace(new RegExp(`{${k}}`, 'g'), v);
	}
	return text;
}
