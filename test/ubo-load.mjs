// Loads a user resource file exactly the way uBlock Origin 1.77.x does, and returns the code uBO
// would inject into the page for `##+js(<name>)`. Ported from uBO's source:
//   src/js/redirect-engine.js   resourcesFromString()  (resource file parsing)
//   src/js/make-scriptlets.js   importScriptlet()      (wrapping as a scriptlet function)
// Run directly to validate the resource file: node test/ubo-load.mjs [file] [name]
import fs from 'node:fs';
import vm from 'node:vm';

// uBO 1.77.4 derives the accepted legacy header types from extToMimeMap.
// In particular, application/javascript is NOT a recognized resource type.
const mimeByExtension = new Map([
  ['css', 'text/css'], ['fn', 'fn/javascript'], ['gif', 'image/gif'], ['html', 'text/html'],
  ['js', 'text/javascript'], ['json', 'application/json'], ['mp3', 'audio/mp3'],
  ['mp4', 'video/mp4'], ['png', 'image/png'], ['txt', 'text/plain'], ['xml', 'text/xml'],
]);
const validMimes = new Set(mimeByExtension.values());

// redirect-engine.js: removeTopCommentBlock + resourcesFromString
function resourcesFromString(text) {
  text = text.replace(/^\/\*[\S\s]+?\n\*\/\s*/, '');
  const lines = (text + '\n\n').split(/\r?\n/);
  const out = new Map();
  let fields;
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    if (line.startsWith('// ')) continue;
    if (fields === undefined) {
      if (line === '') continue;
      if (line.startsWith('/// ')) {
        const name = line.slice(4).trim();
        fields = [name, mimeByExtension.get(name.split('.').pop())];
        continue;
      }
      const head = line.trim().split(/\s+/);
      if (head.length !== 2 || head[0] === 'none') continue;
      if (!validMimes.has(head[1].split(';')[0])) continue;
      fields = head;
      continue;
    }
    if (line.startsWith('/// ')) continue;
    if (/\S/.test(line)) { fields.push(line); continue; }
    out.set(fields[0], fields.slice(2).join('\n'));
    fields = undefined;
  }
  return out;
}

// make-scriptlets.js: importScriptlet
function importScriptlet(name, data) {
  const funcBody = data.replace(/\/\*.+?\*\//gs, '').trim();
  const funcName = 'zeta_test';
  return /^function\s+[^(]+\(.*?\)\s*\{.*\}$/s.test(funcBody)
    ? `function ${funcName}(...args) { // ${name}\n(${funcBody})(...args)\n}`
    : `function ${funcName}() { // ${name}\n${funcBody}\n}`;
}

export function loadLikeUBO(file, name) {
  const text = fs.readFileSync(file, 'utf8');
  const resources = resourcesFromString(text);
  const token = name.endsWith('.js') ? name : name + '.js';
  if (!resources.has(token)) throw new Error(`uBO would not find resource "${token}" in ${file} (found: ${[...resources.keys()].join(', ') || 'none'})`);
  const fn = importScriptlet(token, resources.get(token));
  new vm.Script(fn); // throws on syntax errors, e.g. if the resource got truncated
  // uBO's main-world wrapper (scriptlet-filtering.js) then calls the scriptlet function.
  return `(function uBO_mainWorldScriptlets() {\n${fn}\ntry { zeta_test(); } catch (e) { console.error('[uBO scriptlet error]', e); }\n})();`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2] || 'twitch-adblock.js';
  const name = process.argv[3] || 'twitch-adblock';
  const raw = fs.readFileSync(file, 'utf8');
  const code = loadLikeUBO(file, name);
  const rawLines = raw.split('\n').filter((l) => /\S/.test(l) && !l.startsWith('// ')).length - 1;
  const keptLines = resourcesFromString(raw).get(name + '.js').split('\n').length;
  if (keptLines !== rawLines) throw new Error(`uBO keeps only ${keptLines}/${rawLines} lines (blank line inside the resource?)`);
  console.log(`OK: uBO parses ${file} as "${name}.js", ${keptLines} lines, ${code.length} bytes, valid JS`);
}
