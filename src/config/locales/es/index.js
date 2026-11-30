import chat from './chat.json' with { type: 'json' };
import games from './games.json' with { type: 'json' };
import main from './main.json' with { type: 'json' };
import mod from './mod.json' with { type: 'json' };
import profile from './profile.json' with { type: 'json' };
import prompts from './prompts.json' with { type: 'json' };
import shop from './shop.json' with { type: 'json' };
import social from './social.json' with { type: 'json' };

export const es = {
	...chat,
	...games,
	...main,
	...mod,
	...profile,
	...prompts,
	...shop,
	...social
};
