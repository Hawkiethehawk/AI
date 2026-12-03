import fs from 'node:fs';

const file = process.argv[2];
if (!file) throw new Error('missing napcat.mjs path');

const source = fs.readFileSync(file, 'utf8');
const oldText = '"napcat-plugin-qce"\n]), gge = [';
const newText = '"napcat-plugin-qce",\n  "napcat-plugin-fish-jm"\n]), gge = [';

if (source.includes('"napcat-plugin-fish-jm"')) {
  console.log('already patched');
  process.exit(0);
}
if (!source.includes(oldText)) {
  throw new Error('expected whitelist literal not found');
}
fs.writeFileSync(file, source.replace(oldText, newText), 'utf8');
console.log('patched whitelist');
