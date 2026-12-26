/** Collects the license texts of everything a build contains in one file of the site. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const at = file => path.join(root, file);

const libs = fs.readdirSync(at('lib')).filter(name => fs.existsSync(at(`lib/${name}/LICENSE`)));
const texts = [
    ['This game', 'LICENSE'],
    ['The Iansui font', 'src/fonts/Iansui-OFL.txt'],
    ...libs.map(name => [name, `lib/${name}/LICENSE`]),
    ['The packages it uses', 'dist/text-rpg/3rdpartylicenses.txt'],
];
const rule = '='.repeat(80);
const sections = texts.map(([title, file]) => `${rule}\n${title}\n${rule}\n\n${fs.readFileSync(at(file), 'utf8').replace(/^\uFEFF/, '').trimEnd()}\n`);

// The byte order mark: a server that names no charset for .txt files would leave the encoding to the browser's guess.
fs.writeFileSync(at('dist/text-rpg/browser/licenses.txt'), '\uFEFF' + sections.join('\n'));
