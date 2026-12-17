import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));

it.each(['a', 'b'] as const)('reads config edits across physical installs when %s installs the loader first', (first) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-loader-installs-'));
  try {
    for (const name of ['a', 'b']) {
      const install = path.join(dir, name, 'node_modules', 'e2e');
      mkdirSync(install, { recursive: true });
      cpSync(path.join(packageRoot, 'dist'), path.join(install, 'dist'), { recursive: true });
      cpSync(path.join(packageRoot, 'package.json'), path.join(install, 'package.json'));
      symlinkSync(path.join(packageRoot, 'node_modules'), path.join(install, 'node_modules'), 'junction');
      writeFileSync(path.join(dir, name, 'client.mjs'), "export { loadConfigModule } from './node_modules/e2e/dist/config/load.js';");
    }
    const engine = new URL('../helpers/fake-engine.ts', import.meta.url).href;
    for (const name of ['primer', 'consumer']) {
      mkdirSync(path.join(dir, name));
      writeFileSync(path.join(dir, name, 'name.mjs'), "export const name = 'one';");
      writeFileSync(path.join(dir, name, 'e2e.config.mjs'), `
import { name } from './name.mjs';
import { createFakeEngine } from ${JSON.stringify(engine)};
export default { targets: [{ name, engine: createFakeEngine({ storage: true }).engine }] };
`);
    }
    const second = first === 'a' ? 'b' : 'a';
    writeFileSync(path.join(dir, 'probe.mjs'), `
import { writeFileSync } from 'node:fs';
import path from 'node:path';

let seq = 0;
async function target(loadConfigModule, name) {
  const config = await loadConfigModule(path.resolve(name, 'e2e.config.mjs'), { graph: 'g-' + (++seq) });
  return config.targets[0].name;
}

const { loadConfigModule: first } = await import('./${first}/client.mjs');
const results = [await target(first, 'primer')];
const { loadConfigModule: second } = await import('./${second}/client.mjs');
results.push(await target(second, 'consumer'));
writeFileSync('consumer/name.mjs', "export const name = 'two';");
results.push(await target(second, 'consumer'));
writeFileSync('consumer/name.mjs', "export const name = 'three';");
results.push(await target(first, 'consumer'));
console.log(JSON.stringify(results));
`);
    const actual = execFileSync(process.execPath, ['probe.mjs'], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    expect(JSON.parse(actual)).toEqual(['one', 'one', 'two', 'three']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);

it.each([
  ['fragment', 'before'],
  ['fragment', 'after'],
  ['query', 'before'],
  ['query', 'after'],
  ['parameter', 'before'],
  ['parameter', 'after'],
] as const)('reloads config dependencies and compiler options with a hook that adds a %s, registered %s the loader', (added, order) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-loader-fragment-hook-'));
  try {
    const loader = new URL('../../dist/config/load.js', import.meta.url).href;
    const engine = new URL('../helpers/fake-engine.ts', import.meta.url).href;
    for (const tag of ['config', 'child']) {
      writeFileSync(path.join(dir, tag + '-signal.mjs'), `
import { writeFileSync } from 'node:fs';
writeFileSync('${tag}-touched', '');
export const unused = true;
`);
    }
    writeFileSync(path.join(dir, 'child.ts'), `
import { unused } from './child-signal.mjs';
export { name } from './name.mjs';
`);
    writeFileSync(path.join(dir, 'e2e.config.ts'), `
import { existsSync } from 'node:fs';
import { unused } from './config-signal.mjs';
import { name } from './child.ts#user';
import { createFakeEngine } from ${JSON.stringify(engine)};
const signals = ['config', 'child'].filter(tag => existsSync(tag + '-touched'));
export default { targets: [{ name: [name, ...signals].join('-'), engine: createFakeEngine({ storage: true }).engine }] };
`);
    writeFileSync(path.join(dir, 'probe.mjs'), `
import { loadConfigModule } from ${JSON.stringify(loader)};
import path from 'node:path';
import { registerHooks } from 'node:module';
import { rmSync, writeFileSync } from 'node:fs';
const order = ${JSON.stringify(order)};
function instrument() {
  registerHooks({ resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith('file:') && /\\/(?:e2e\\.config|child)\\.ts$/.test(new URL(result.url).pathname)) {
      const added = ${JSON.stringify(added)};
      if (added === 'fragment') return { ...result, url: result.url + '#instrumented' };
      // Appended after everything, a fragment the import carries included.
      if (added === 'query') return { ...result, url: result.url + (result.url.includes('?') ? '&' : '?') + 'instrumented=1' };
      // Written into the query, before the fragment, with the query written out again.
      const url = new URL(result.url);
      url.searchParams.set('instrumented', '1');
      return { ...result, url: url.href };
    }
    return result;
  } });
}
let seq = 0;
async function target(name, verbatimModuleSyntax) {
  writeFileSync('name.mjs', 'export const name = ' + JSON.stringify(name));
  writeFileSync('tsconfig.json', JSON.stringify({ compilerOptions: { verbatimModuleSyntax } }));
  for (const tag of ['config', 'child']) rmSync(tag + '-touched', { force: true });
  const config = await loadConfigModule(path.resolve('e2e.config.ts'), { graph: 'g-' + (++seq) });
  return config.targets[0].name;
}
if (order === 'before') instrument();
const first = await target('one', false);
if (order === 'after') instrument();
console.log(JSON.stringify([first, await target('two', true), await target('three', false)]));
`);
    const actual = execFileSync(process.execPath, ['probe.mjs'], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    expect(JSON.parse(actual)).toEqual(['one', 'two-config-child', 'three']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);

it('keeps a module in its load and its graph when a resolver registered after the loader changes its URL or answers for it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-loader-later-resolver-'));
  try {
    mkdirSync(path.join(dir, 'real'));
    symlinkSync(path.join(dir, 'real'), path.join(dir, 'alias'), 'junction');
    writeFileSync(path.join(dir, 'real', 'entry.mjs'), "export const importChild = (specifier = './child.mjs') => import(specifier);");
    writeFileSync(path.join(dir, 'real', 'helper.mjs'), "export const importChild = () => import('./child.mjs');");
    writeFileSync(path.join(dir, 'real', 'child.mjs'), 'export const url = import.meta.url;');
    const hooks = new URL('../../dist/config/esm-hooks.js', import.meta.url).href;
    writeFileSync(path.join(dir, 'probe.mjs'), `
import { realpathSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { importFreshModule, registerLoader, runInLoad } from ${JSON.stringify(hooks)};

registerLoader();
registerHooks({ resolve(specifier, context, next) {
  // Answers for one entry itself, so the loader never resolves it.
  if (specifier.includes('/entry.mjs?') && specifier.includes('bypassed')) return { url: specifier, shortCircuit: true };
  const result = next(specifier, context);
  return result.url.includes('/entry.mjs?') && result.url.includes('tagged') ? { ...result, url: result.url + '#late' } : result;
} });
const search = async (load) => new URL((await load).url).search;

// The first load evaluates the child as written; registering it makes later loads evaluate it again.
const first = await importFreshModule(path.resolve('real/entry.mjs'), 'first', 'shared');
await runInLoad('first', () => first.importChild());
globalThis[Symbol.for('e2e.registrar-module.v1')](realpathSync('real/child.mjs'));

// An entry reached through a symlink, whose URL a later resolver appended a fragment to.
const tagged = await importFreshModule(path.resolve('alias/entry.mjs'), 'tagged', 'shared');
const outsideLoad = await search(tagged.importChild());
const inOtherLoad = await search(runInLoad('other', () => tagged.importChild('././child.mjs')));
const sharedHelper = await tagged.importChild('./helper.mjs');
const fromSharedHelper = await search(sharedHelper.importChild());

// An entry another resolver answered for.
const bypassed = await importFreshModule(realpathSync('real/entry.mjs'), 'bypassed', 'apart');
const afterBypass = await search(bypassed.importChild());
console.log(JSON.stringify({ outsideLoad, inOtherLoad, fromSharedHelper, afterBypass }));
`);
    const actual = execFileSync(process.execPath, ['probe.mjs'], { cwd: dir, encoding: 'utf8', timeout: 20_000 });
    expect(JSON.parse(actual)).toEqual({
      // The module's own load, wherever its import runs; a helper with no load key keeps none outside runInLoad.
      outsideLoad: '?e2e-graph=shared&e2e=tagged',
      inOtherLoad: '?e2e-graph=shared&e2e=tagged',
      fromSharedHelper: '?e2e-graph=shared',
      afterBypass: '?e2e-graph=apart&e2e=bypassed',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);
