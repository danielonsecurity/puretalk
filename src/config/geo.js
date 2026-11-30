// src/config/geo.js

export const SUPPORTED_LANGUAGES = [
	// Global core
	{ id: 'en', label: 'English 🇬🇧', ai: 'en' },
	{ id: 'es', label: 'Español 🇪🇸', ai: 'es' },
	{ id: 'fr', label: 'Français 🇫🇷', ai: 'fr' },
	{ id: 'de', label: 'Deutsch 🇩🇪', ai: 'de' },
	{ id: 'pt', label: 'Português 🇵🇹', ai: 'pt' },
	{ id: 'it', label: 'Italiano 🇮🇹', ai: 'it' },
	{ id: 'ru', label: 'Русский 🇷🇺', ai: 'ru' },

	// Eastern Europe
	{ id: 'ro', label: 'Română 🇷🇴', ai: 'ro' },
	{ id: 'pl', label: 'Polski 🇵🇱', ai: 'pl' },
	{ id: 'uk', label: 'Українська 🇺🇦', ai: 'uk' },

	// Asia
	{ id: 'zh', label: '中文 🇨🇳', ai: 'zh' },
	{ id: 'ja', label: '日本語 🇯🇵', ai: 'ja' },
	{ id: 'ko', label: '한국어 🇰🇷', ai: 'ko' },
	{ id: 'hi', label: 'हिन्दी 🇮🇳', ai: 'hi' },
	{ id: 'bn', label: 'বাংলা 🇧🇩', ai: 'bn' },
	{ id: 'id', label: 'Bahasa Indonesia 🇮🇩', ai: 'id' },
	{ id: 'ms', label: 'Bahasa Melayu 🇲🇾', ai: 'ms' },
	{ id: 'vi', label: 'Tiếng Việt 🇻🇳', ai: 'vi' },
	{ id: 'th', label: 'ไทย 🇹🇭', ai: 'th' },
	{ id: 'tl', label: 'Filipino 🇵🇭', ai: 'tl' },

	// Middle East
	{ id: 'ar', label: 'العربية 🇸🇦', ai: 'ar' },
	{ id: 'fa', label: 'فارسی 🇮🇷', ai: 'fa' },
	{ id: 'tr', label: 'Türkçe 🇹🇷', ai: 'tr' },
	{ id: 'ur', label: 'اردو 🇵🇰', ai: 'ur' },

	// Misc high-value
	{ id: 'nl', label: 'Nederlands 🇳🇱', ai: 'nl' },
];

// Helper to get labels for menus
export const ALL_LANGUAGES = SUPPORTED_LANGUAGES.map((l) => ({ id: l.id, label: l.label }));

// Helper to get the AI code by label OR id
export function getAiCode(input) {
	const found = SUPPORTED_LANGUAGES.find((l) => l.id === input || l.label === input);
	return found ? found.ai : 'en';
}

// Helper to get ID by label
export function getLangId(label) {
	return SUPPORTED_LANGUAGES.find((l) => l.label === label)?.id || 'en';
}

export const ALL_COUNTRIES = [
	// Keep this as a simple array since we don't translate country names yet
	'Afghanistan 🇦🇫',
	'Albania 🇦🇱',
	'Algeria 🇩🇿',
	'Andorra 🇦🇩',
	'Argentina 🇦🇷',
	'Australia 🇦🇺',
	'Austria 🇦🇹',
	'Brazil 🇧🇷',
	'Canada 🇨🇦',
	'China 🇨🇳',
	'France 🇫🇷',
	'Germany 🇩🇪',
	'India 🇮🇳',
	'Italy 🇮🇹',
	'Japan 🇯🇵',
	'Mexico 🇲🇽',
	'Russia 🇷🇺',
	'Spain 🇪🇸',
	'United Kingdom 🇬🇧',
	'United States 🇺🇸',
];
