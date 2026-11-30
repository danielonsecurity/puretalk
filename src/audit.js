const fs = require('fs');
const path = require('path');

const OLD_FILE = './src/config/locales/en.js';
const NEW_DIR = './src/config/locales/en/';
const SRC_DIR = './src';

// Helper to extract keys from a JS object string using Regex
function extractKeys(filePath) {
	if (!fs.existsSync(filePath)) return new Set();
	const content = fs.readFileSync(filePath, 'utf8');
	const keys = new Set();
	// Matches patterns like:   key_name: 'value'  or  'key_name': 'value'
	const regex = /^\s*['"]?([a-zA-Z0-9_]+)['"]?:\s*['"]/gm;
	let match;
	while ((match = regex.exec(content)) !== null) {
		keys.add(match[1]);
	}
	return keys;
}

// Recursive file search
function getFiles(dir, fileList = []) {
	const files = fs.readdirSync(dir);
	files.forEach((file) => {
		const name = path.join(dir, file);
		if (fs.statSync(name).isDirectory()) {
			if (!name.includes('locales')) getFiles(name, fileList);
		} else if (file.endsWith('.js')) {
			fileList.push(name);
		}
	});
	return fileList;
}

async function runAudit() {
	console.log('🔍 Starting Translation Audit...\n');

	// 1. Get Old Keys
	const oldKeys = extractKeys(OLD_FILE);
	console.log(`- Found ${oldKeys.size} keys in old en.js`);

	// 2. Get New Keys
	const newKeys = new Set();
	const newFiles = fs.readdirSync(NEW_DIR).filter((f) => f.endsWith('.js'));
	newFiles.forEach((file) => {
		const keys = extractKeys(path.join(NEW_DIR, file));
		keys.forEach((k) => newKeys.add(k));
	});
	console.log(`- Found ${newKeys.size} keys in new en/ directory\n`);

	// 3. Find Missing Keys
	const missing = [...oldKeys].filter((k) => !newKeys.has(k));

	if (missing.length === 0) {
		console.log('✅ Success: All old keys are present in the new directory.');
		return;
	}

	console.log(`⚠️  ${missing.length} keys are missing from the new structure.\n`);
	console.log('------------------------------------------------------------');
	console.log('Checking if missing keys are still used in code...');
	console.log('------------------------------------------------------------\n');

	const codeFiles = getFiles(SRC_DIR);
	const results = {
		stillUsed: [],
		safeToDelete: [],
	};

	missing.forEach((key) => {
		let isUsed = false;
		const usageRegex = new RegExp(`['"]${key}['"]`, 'g');

		for (const file of codeFiles) {
			const content = fs.readFileSync(file, 'utf8');
			if (usageRegex.test(content)) {
				isUsed = true;
				break;
			}
		}

		if (isUsed) {
			results.stillUsed.push(key);
		} else {
			results.safeToDelete.push(key);
		}
	});

	if (results.stillUsed.length > 0) {
		console.log('❌ STILL IN USE (Move these to the new en/ files immediately!):');
		results.stillUsed.forEach((k) => console.log(`   - ${k}`));
		console.log('');
	}

	if (results.safeToDelete.length > 0) {
		console.log('🗑️  SAFE TO DELETE (Not found in code):');
		results.safeToDelete.forEach((k) => console.log(`   - ${k}`));
	}

	console.log('\nAudit Complete.');
}

runAudit();
