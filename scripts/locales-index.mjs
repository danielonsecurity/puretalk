import fs from 'fs/promises';
import path from 'path';

const LOCALES_DIR = './src/config/locales';

async function migrateIndexes() {
	const dirs = await fs.readdir(LOCALES_DIR);

	for (const lang of dirs) {
		const langDir = path.join(LOCALES_DIR, lang);
		const stat = await fs.stat(langDir);
		if (!stat.isDirectory()) continue;

		const files = await fs.readdir(langDir);
		// Find only JSON files (ignoring index.json if it exists)
		const jsonFiles = files.filter(f => f.endsWith('.json') && f !== 'index.json');

		if (jsonFiles.length === 0) continue;

		let importBlock = '';
		let spreadKeys = [];

		for (const file of jsonFiles) {
			const name = path.basename(file, '.json');
			// Generate standard JSON ESM imports with assertions for broad platform support
			importBlock += `import ${name} from './${file}' with { type: 'json' };\n`;
			spreadKeys.push(`\t...${name}`);
		}

		// Recreate the index structure matching your previous index exports
		const indexContent = `${importBlock}
export const ${lang} = {
${spreadKeys.join(',\n')}
};
`;

		const indexPath = path.join(langDir, 'index.js');
		await fs.writeFile(indexPath, indexContent, 'utf8');
		console.log(`✅ Generated index: ${indexPath}`);
	}
}

migrateIndexes();
