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

export function t(langInput, key, vars = {}) {
	const langId = langInput?.length > 5 ? getLangId(langInput) : langInput || 'en';
	const dictionary = STRINGS[langId] || STRINGS['en'];

	let text = dictionary[key];
	if (!text) {
		text = STRINGS['en'][key] || key;
	}

	for (const [k, v] of Object.entries(vars)) {
		text = text.replace(new RegExp(`{${k}}`, 'g'), v);
	}
	return text;
}
