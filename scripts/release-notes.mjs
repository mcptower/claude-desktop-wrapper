// Prints the CHANGELOG.md section of the version in package.json. Fails if
// there is none, so that a version cannot be released without notes.
import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
const sections = readFileSync('CHANGELOG.md', 'utf8').split(/^## /m).slice(1);
const section = sections.find((s) => s.split(/\r?\n/, 1)[0].trim() === version);
const notes = section?.slice(section.indexOf('\n')).trim();
if (!notes) {
  console.error(`CHANGELOG.md has no notes for version ${version}`);
  process.exit(1);
}
console.log(notes);
