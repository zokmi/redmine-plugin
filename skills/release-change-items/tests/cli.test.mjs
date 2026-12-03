import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { importFixtureHistory } from '../../../redmine-mcp-node/test-support/git-fixture-history.mjs';

function workspace(t) {
  const repo = mkdtempSync(join(tmpdir(), 'release changes '));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  return repo;
}

function write(repo, name, contents = name) {
  const path = join(repo, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
}

function invoke(name, args, input, env = process.env) {
  const script = fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
  return spawnSync(process.execPath, [script, ...args], { input, env, encoding: 'utf8' });
}

function run(name, args, input, env) {
  const result = invoke(name, args, input, env);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function runWithHook(name, hook, args, input) {
  const script = fileURLToPath(new URL(`../scripts/${name}.mjs`, import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    script, ...args], { input, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('release logs consume Git lines without asynchronous iteration per file', t => {
  const repo = workspace(t);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const message = '#123 實際變更';
  const files = Array.from({length: 64}, (_, i) => 'source-' + String(i).padStart(2, '0') + '.ts');
  const empty = 'commit refs/heads/main\ncommitter Test <t@example.invalid> 1599999999 +0000\ndata 10\n#999 empty\n\n';
  const stream = empty + 'commit refs/heads/main\ncommitter Test <t@example.invalid> 1600000000 +0000\ndata ' +
    Buffer.byteLength(message) + '\n' + message + '\n' + files.map(file => 'M 100644 inline ' + file + '\ndata 3\nok\n\n').join('') + '\ndone\n';
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: stream });
  const hook = `
    import readline from 'node:readline'; import {syncBuiltinESMExports} from 'node:module';
    const create = readline.createInterface;
    readline.createInterface = (...args) => {
      const lines = create(...args);
      lines[Symbol.asyncIterator] = () => { throw Error('allocated an asynchronous iterator for Git lines'); };
      return lines;
    }; syncBuiltinESMExports();`;
  const result = runWithHook('collect_changes', hook, ['--repo', repo, '--range', 'main']);
  assert.deepEqual(result.issues[0].code, files.map(name => 'A ' + name));
  assert.ok(result.issues[0].commits[0].endsWith(message));
  assert.ok(result.issues[1].commits[0].endsWith('#999 empty'));
  assert.deepEqual(result.issues[1].code, []);
});

test('repeated nested file directories reuse the same route resolution across groups', t => {
  const repo = workspace(t);
  write(repo, 'app/routes.ts', "import { PageComponent } from './page/index'; const r = {path:'page',component:PageComponent};");
  const probe = 'app/page/shared/deep';
  const files = Array.from({length: 27}, (_, i) => (i % 2 ? probe : 'api/no/route') + '/' + i + '.ts');
  const hook = `
    import path from 'node:path';
    const dirname = path.posix.dirname;
    let calls = 0;
    path.posix.dirname = function(value) {
      if (value === 'app/page/shared/deep' && ++calls > 1) throw Error('walked the same directory again');
      return dirname(value);
    };`;
  const result = runWithHook('map_features', hook, ['--repo', repo, '--files-from', '-', '--compact'],
    JSON.stringify({ issues: [{ code: files.map(file => 'M ' + file) }] }));
  assert.deepEqual(result.routes[0].relative_files, files.filter(f => f.startsWith('app/')).map(f => f.slice('app/page/'.length)));
  assert.deepEqual(result.unmapped, files.filter(f => f.startsWith('api/')).sort());
});

test('unmapped path ordering preserves UTF-8 ties without encoding paths for every comparison', t => {
  const repo = workspace(t);
  const bmp = Array.from({length: 60}, (_, i) => 'sort-文件' + (i * 37 % 101));
  for (const files of [bmp, [...bmp, 'sort-\ufffd', 'sort-\ud800', 'sort-\ue001', 'sort-𐀀', 'sort-\udfff']]) {
    const limit = files === bmp ? 0 : files.length;
    const hook = `
      const from = Buffer.from;
      let encodings = 0;
      Buffer.from = function(value, ...rest) {
        if (typeof value === 'string' && value.startsWith('sort-') && ++encodings > ${limit}) throw Error('re-encoded sort paths');
        return from.call(this, value, ...rest);
      };`;
    const result = runWithHook('map_features', hook, ['--repo', repo, '--files-from', '-', '--compact'],
      JSON.stringify({ issues: [{ code: files.map(f => 'M ' + f) }] }));
    assert.deepEqual(result.unmapped, [...files].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
  }
});

test('route discovery joins candidate names and resolves only components used by routes', t => {
  const repo = workspace(t);
  for (let i = 0; i < 25; i++) write(repo, 'app/asset-' + i + '.png');
  write(repo, 'app/routes.ts', [
    "import { UnusedComponent } from './unused/page';",
    "import { OneComponent, TwoComponent } from './used/page';",
    "const routes=[{path:'a',component:OneComponent},{path:'b',component:TwoComponent}];",
  ].join('\n'));
  const hook = `
    import path from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
    const join = path.join, dirname = path.dirname; let used = 0;
    path.join = (...parts) => {
      if (/^asset-/.test(parts.at(-1))) throw Error('joined a non-route file');
      return join(...parts);
    };
    path.dirname = value => {
      if (value === './unused/page' || (value === './used/page' && ++used > 1)) throw Error('resolved a redundant component import');
      return dirname(value);
    }; syncBuiltinESMExports();`;
  const result = runWithHook('map_features', hook, ['--repo', repo, '--list-all']);
  assert.deepEqual(result.index, { 'app/used': ['/a', '/b'] });
});

test('route group sorting encodes each Unicode key at most once', t => {
  const repo = workspace(t);
  const dirs = ['𐀀', '\ue001', '文件', ...Array.from({ length: 20 }, (_, i) => 'page-' + ((13 * i) % 21))];
  write(repo, 'app/routes.ts', dirs.map((dir, i) =>
    "import { Page" + i + "Component } from './" + dir + "/index'; const r" + i + "={path:'page',component:Page" + i + "Component};").join('\n'));
  const hook = `const from = Buffer.from, seen = new Set();
    Buffer.from = function(value, ...rest) {
      if (typeof value === 'string' && (value === 'app' || value.startsWith('app/'))) {
        if (seen.has(value)) throw Error('re-encoded the same route sort key'); seen.add(value);
      }
      return from.call(this, value, ...rest);
    };`;
  const routes = runWithHook('map_features', hook, ['--repo', repo, '--files', ...dirs.map(d => 'app/' + d + '/test.ts')]).routes;
  assert.deepEqual(routes.map(g => g.dir), dirs.map(d => 'app/' + d).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))));
});

test('body-only matches skip path parsing and release serialization visits file arrays once', t => {
  const repo = workspace(t);
  execFileSync('git', ['init', '-qb', 'main', repo]);
  const stream = [];
  for (const [i, [subject, file]] of [['#123 feature', 'included.sql'], ['other\n\n#123', 'excluded.sql']].entries()) {
    stream.push('commit refs/heads/main\ncommitter Test <test@example.invalid> ' + (1600000000 + i) + ' +0000\ndata ' +
      Buffer.byteLength(subject) + '\n' + subject + '\nM 100644 inline ' + file + '\ndata 2\nx\n\n');
  }
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], { input: stream.join('') + '\ndone\n' });
  const hook = `
    const split = String.prototype.split, stringify = JSON.stringify;
    String.prototype.split = function(sep, ...args) {
      if (sep === '\\t' && this.includes('excluded.sql')) throw Error('parsed an excluded file');
      return split.call(this, sep, ...args);
    };
    JSON.stringify = function(value, replacer, indent) {
      if (value?.issue_count && typeof replacer === 'function') throw Error('traversed the release with a per-field replacer');
      return stringify(value, replacer, indent);
    };`;
  const result = runWithHook('collect_changes', hook, ['--repo', repo, '--range', 'HEAD', '--issues', '123', '--pretty']);
  assert.deepEqual(result.issues[0].sql, ['A included.sql']);
  assert.equal(result.issues[0].commits.length, 1);
});

test('Git range and history preserve grouping, status, renamed destinations and merge exclusion', (t) => {
  const repo = workspace(t);
  const changes = { 'old.txt': null, 'renamed file.txt': 'old.txt' };
  for (const name of ['schema.sql', 'appsettings.Prod.json', 'docs/readme.md', 'api.csproj', 'lib.cs']) changes[name] = name;
  importFixtureHistory(repo, [
    {message: 'baseline', files: {'old.txt': 'old.txt'}},
    {branch: 'topic', from: 1, message: '#321 and #456 變更', files: changes},
    {from: 1, merge: 2, message: '#999 merge', files: changes},
    {message: '#0000 misc', files: {'misc.ts': 'misc.ts'}},
  ], {base: 1});
  const result = run('collect_changes', ['--repo', repo, '--range', 'base..HEAD', '--pretty']);
  assert.deepEqual(result.issues.map(i => i.issue), ['321', '456', '未標號']);
  assert.equal(result.issue_count, 3);
  const first = result.issues[0];
  assert.match(first.commits[0], /^[0-9a-f]{8} \d{4}-\d{2}-\d{2} #321 and #456 變更$/);
  assert.deepEqual(first.sql, ['A schema.sql']);
  assert.deepEqual(first.config, ['A appsettings.Prod.json']);
  assert.deepEqual(first.doc, ['A docs/readme.md']);
  assert.deepEqual(first.build, ['A api.csproj']);
  assert.deepEqual(first.code, ['A lib.cs', 'R100 renamed file.txt']);
  assert.deepEqual(result.issues[1], { ...first, issue: '456' });
  const history = run('collect_changes', ['--repo', repo, '--issues', '#456,321']);
  assert.equal(history.range, null);
  assert.deepEqual(history.issues, result.issues.slice(0, 2));
  assert.deepEqual(run('collect_changes', ['--repo', repo, '--range=base..HEAD', '--issues', '456']).issues, [result.issues[1]]);
});

test('history ranks by the first matching query in the whole message and groups by subject', (t) => {
  const repo = workspace(t);
  importFixtureHistory(repo, [
    {message: '#456 older\n\nFirst line\n\x02A\tfake.sql #12345', files: {'old.sql': 'old.sql'}},
    {message: '#456 newer', files: {'new.sql': 'new.sql'}},
    {message: '#123 and #456 and #456', files: {'both.md': 'both.md'}},
    {message: 'body only\n\n#123', files: {'misc.txt': 'misc.txt'}},
    {message: '#１２３ digits', files: {'unicode.txt': 'unicode.txt'}},
  ]);
  const collect = (...args) => run('collect_changes', ['--repo', repo, ...args]);
  function traced(label, ...args) {
    const path = join(repo, '.git', label + '.jsonl');
    const output = run('collect_changes', ['--repo', repo, ...args], undefined, { ...process.env, GIT_TRACE2_EVENT: path });
    const logs = readFileSync(path, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === 'start' && event.argv.includes('log'));
    return { output, logs };
  }
  const history = traced('history', '--issues', '#456,123,123');
  assert.equal(history.logs.length, 1);
  assert.deepEqual(history.output.issues.map(i => i.issue), ['123', '456']);
  const [, group] = history.output.issues;
  assert.deepEqual(group.commits.map(line => line.slice(20)), ['#123 and #456 and #456', '#123 and #456 and #456', '#456 older', '#456 newer']);
  assert.deepEqual(group.sql, ['A old.sql', 'A new.sql']);
  assert.deepEqual(group.doc, ['A both.md']);
  const range = traced('range', '--range', 'HEAD', '--issues', '123,456');
  assert.equal(range.logs.length, 1);
  assert.ok(range.logs[0].argv.includes('#123') && range.logs[0].argv.includes('#456'));
  const full = collect('--range', 'HEAD');
  assert.deepEqual(range.output.issues, full.issues.filter(i => ['123', '456'].includes(i.issue)));
  const longIds = Array.from({ length: 1100 }, (_, index) => String(100000 + index)).concat('456');
  const long = traced('long-argv', '--range', 'HEAD', '--issues', longIds.join(','));
  assert.equal(long.logs.length, 1);
  assert.ok(!long.logs[0].argv.includes('--grep'));
  assert.deepEqual(long.output.issues, full.issues.filter(i => i.issue === '456'));
  assert.deepEqual(collect('--range', 'HEAD', '--issues', '未標號,１２３').issues,
    full.issues.filter(i => ['未標號', '１２３'].includes(i.issue)));
  assert.deepEqual(collect('--issues', '１２３,456').issues.find(i => i.issue === '１２３'),
    full.issues.find(i => i.issue === '１２３'));
  assert.deepEqual(collect('--issues', '12[3],456').issues[0].sql, ['A old.sql', 'A new.sql']);
  const badRange = ['--repo', repo, '--range', 'no-such-ref'];
  const without = invoke('collect_changes', badRange);
  const withIds = invoke('collect_changes', [...badRange, '--issues', '123,456']);
  assert.notEqual(withIds.status, 0);
  for (const field of ['status', 'stdout', 'stderr']) {
    assert.equal(withIds[field], without[field]);
  }
});

test('Angular routes use lazy prefixes, distinguish containers and consume JSON or file arguments', (t) => {
  const repo = workspace(t);
  write(repo, 'CRMAG/app/routes.ts', `
    import { ShellComponent } from './pages/shell.component';
    const routes = [{ path: '', component: ShellComponent },
      { path: 'reports', loadChildren: () => import('./pages/reports/reports.module') }];
  `);
  write(repo, 'CRMAG/app/pages/reports/reports-routing.module.ts', `
    import { SalesComponent } from './sales/sales.component';
    const routes = [{ path: '銷售', component: SalesComponent }, { path: 'daily', component: SalesComponent }];
  `);
  write(repo, 'node_modules/vendor/routes.ts', "import { XComponent } from './x/file'; const r = { path: 'wrong', component: XComponent };");
  const dir = 'CRMAG/app/pages/reports/sales', paths = ['/reports/daily', '/reports/銷售'];
  assert.deepEqual(run('map_features', ['--repo', repo, '--list-all']), {
    route_count: 3, index: { 'CRMAG/app/pages': ['/(預設頁)'], [dir]: paths },
  });
  const source = dir + '/parts/item.ts';
  const changes = { issues: [{ code: ['M ' + source, 'A CRMAG/app/pages/shared/a.ts'], sql: ['M db.sql'], doc: ['M ignored.md'] }] };
  const expected = { repo, routes: [{ app: 'CRMAG', dir, routes: paths, files: [source, source] }], unmapped: ['CRMAG/app/pages/shared/a.ts', 'db.sql'] };
  assert.deepEqual(run('map_features', ['--repo', repo, '--files', source.replaceAll('/', '\\'), '--files-from', '-'], JSON.stringify(changes)), expected);
  write(repo, 'changes.json', JSON.stringify(changes));
  assert.deepEqual(run('map_features', ['--files-from', join(repo, 'changes.json'), '--files', source, '--repo', repo]), expected);
});

test('compact route groups preserve file order, duplicates and the exact repo-relative spelling', t => {
  const repo = workspace(t);
  write(repo, 'Portal/routes.ts', `
    import { AComponent } from './alpha/index';
    import { BComponent } from './訂單/index';
    const routes = [{path:'a',component:AComponent},{path:'查詢',component:BComponent}];
  `);
  const dir = 'Portal/訂單';
  const nested = '明細//sub/../列 🙂.ts';
  const args = ['--repo', repo, '--files', 'Portal\\訂單\\頁.ts', 'zz.cs', '--files-from', '-'];
  const input = JSON.stringify({ issues: [{ code: [
    'M Portal/alpha/a.ts', 'M ' + dir + '/' + nested, 'M ' + dir + '/頁.ts', 'A aa.cs', 'M zz.cs',
  ] }] });
  const expected = { repo, routes: [
    { app: 'Portal', dir: 'Portal/alpha', routes: ['/a'], files: ['Portal/alpha/a.ts'] },
    { app: 'Portal', dir, routes: ['/查詢'], files: [dir + '/頁.ts', dir + '/' + nested, dir + '/頁.ts'] },
  ], unmapped: ['aa.cs', 'zz.cs'] };
  assert.equal(invoke('map_features', args, input).stdout, JSON.stringify(expected, null, 1) + '\n');
  const compact = invoke('map_features', [...args, '--compact'], input);
  assert.equal(compact.status, 0, compact.stderr);
  const actual = JSON.parse(compact.stdout);
  assert.equal(compact.stdout, JSON.stringify(actual) + '\n');
  assert.deepEqual(actual.routes.map(group => group.relative_files), [['a.ts'], ['頁.ts', nested, '頁.ts']]);
  for (const group of actual.routes) {
    assert.ok(!Object.hasOwn(group, 'files'));
    group.files = group.relative_files.map(file => group.dir + '/' + file);
    delete group.relative_files;
  }
  assert.deepEqual(actual, expected);

  const all = ['--repo', repo, '--list-all'];
  const index = run('map_features', all);
  assert.equal(invoke('map_features', [...all, '--compact']).stdout, JSON.stringify(index) + '\n');
  const unmapped = ['--repo', repo, '--files', 'zz.cs', 'aa.cs', 'zz.cs', '--compact'];
  assert.deepEqual(run('map_features', unmapped), { repo, routes: [], unmapped: ['aa.cs', 'zz.cs'] });
});

test('route discovery runs only when the request can use the index', t => {
  const repo = workspace(t);
  write(repo, 'app/routes.ts', "import { PageComponent } from './leaf/page'; const r = {path:'page',component:PageComponent};");
  const trace = join(repo, 'directory-read-count');
  const hook = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readdirSync;
    let calls = 0;
    fs.readdirSync = (...args) => { calls++; return read(...args); };
    syncBuiltinESMExports();
    process.on('exit', () => fs.writeFileSync(process.env.ROUTE_READ_TRACE, String(calls)));`;
  const script = fileURLToPath(new URL('../scripts/map_features.mjs', import.meta.url));
  function traced(args, input) {
    const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
      script, '--repo', repo, ...args], { input, encoding: 'utf8', env: { ...process.env, ROUTE_READ_TRACE: trace } });
    assert.ifError(result.error);
    return { ...result, scans: Number(readFileSync(trace, 'utf8')) };
  }
  const roots = traced(['--files', '.\\package.json', '--compact', '--files-from', '-'],
    JSON.stringify({ issues: [{ build: ['M package.json'], config: ['M ./web.config'], sql: ['A schema.sql'] }] }));
  assert.equal(roots.status, 0, roots.stderr);
  assert.equal(roots.stdout, JSON.stringify({ repo, routes: [], unmapped: ['package.json', 'schema.sql', 'web.config'] }) + '\n');
  assert.equal(roots.scans, 0);
  for (const issues of [[], [{ doc: ['M docs/guide.md'] }]]) {
    write(repo, 'changes.json', JSON.stringify({ issues }));
    const empty = traced(['--files-from', join(repo, 'changes.json')]);
    assert.equal(empty.status, 1);
    assert.equal(empty.stdout, '');
    assert.equal(empty.stderr.trim(), '請提供 --files 或 --files-from，或改用 --list-all。');
    assert.equal(empty.scans, 0);
  }
  const invalid = traced(['--files-from', '-'], '{');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /JSON/i);
  assert.equal(invalid.scans, 0);
  const mixed = traced(['--files', 'package.json', '--files-from', '-'], JSON.stringify({ issues: [{ sql: ['M app/leaf/schema.sql'] }] }));
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.deepEqual(JSON.parse(mixed.stdout), { repo, routes: [
    { app: 'app', dir: 'app/leaf', routes: ['/page'], files: ['app/leaf/schema.sql'] },
  ], unmapped: ['package.json'] });
  assert.ok(mixed.scans > 0);
  const all = traced(['--list-all', '--files-from', '-'], 'invalid JSON');
  assert.equal(all.status, 0, all.stderr);
  assert.deepEqual(JSON.parse(all.stdout), { route_count: 1, index: { 'app/leaf': ['/page'] } });
  assert.ok(all.scans > 0);
});

test('lazy routes take the closest directory prefix, including an explicitly empty prefix', t => {
  const repo = workspace(t);
  write(repo, 'app/routes.ts', `
    import { OuterComponent } from './mod/reports/index';
    import { NestedComponent } from './mod/deep/page/index';
    import { SiblingComponent } from './modular/page/index';
    const r = [{ path: 'outer', loadChildren: () => import('./mod/index') },
      { path: '', loadChildren: () => import('./mod/deep/index') },
      { path: 'report', component: OuterComponent }, { path: 'leaf', component: NestedComponent },
      { path: 'sibling', component: SiblingComponent }];`);
  const result = run('map_features', ['--repo', repo, '--list-all']);
  assert.deepEqual(result.index, {
    'app/mod/reports': ['/outer/report'], 'app/mod/deep/page': ['/leaf'], 'app/modular/page': ['/sibling'],
  });
});

test('release file parsing streams rename destinations and classifies repeated paths once', t => {
  const repo = workspace(t);
  execFileSync('git', ['init', '-qb', 'main', repo]);
  const stream = Array.from({length: 6}, (_, i) => {
    const subject = '#123 #123 #456 release ' + i;
    return 'commit refs/heads/main\ncommitter Test <t@example.invalid> ' + (1600000000+i) +
      ' +0000\ndata ' + subject.length + '\n' + subject + '\nM 100644 inline recurring.sql\ndata 1\n' + i + '\n\n';
  }).join('');
  execFileSync('git', ['-C', repo, 'fast-import', '--quiet'], {input: stream+'done\n'});
  const hook = `
    const split = String.prototype.split, test = RegExp.prototype.test;
    let classified = 0;
    String.prototype.split = function(delim, ...args) {
      if (delim === '\t' && this.endsWith('recurring.sql')) throw Error('split full name-status row');
      return split.call(this, delim, ...args);
    };
    RegExp.prototype.test = function(value) {
      if (value === 'recurring.sql' && this.source.includes('sql') && ++classified > 1) throw Error('reclassified the same path');
      return test.call(this, value);
    };`;
  const result = runWithHook('collect_changes', hook, ['--repo', repo, '--issues', '123,456']);
  assert.deepEqual(result.issues.map(row => row.commits.length), [12,6]);
  for (const row of result.issues) assert.deepEqual(row.sql, ['M recurring.sql', 'A recurring.sql']);
});

test('route summaries count duplicate mapped files and preserve unmapped paths for evidence', t => {
  const repo = workspace(t);
  write(repo, 'app/routes.ts', "import { PComponent } from './page/index'; const r={path:'p',component:PComponent};");
  const files = ['app/page/a.ts', 'app/page/a.ts', 'app/page/shared/new.ts', 'other/x.ts', 'other/x.ts', 'root.sql'];
  const result = run('map_features', ['--repo', repo, '--summary', '--compact', '--files', ...files]);
  assert.deepEqual(result, {repo, routes:[{app:'app', dir:'app/page', routes:['/p'], file_count:3}],
    unmapped:['other/x.ts','root.sql']});
  const full = run('map_features', ['--repo', repo, '--files', ...files]);
  assert.equal(full.routes[0].files.length, result.routes[0].file_count);
  const invalid = invoke('map_features', ['--repo', repo, '--summary', '--list-all']);
  assert.equal(invalid.status, 1);
});

test('sibling paths resolve their shared route ancestor once', t => {
  const repo = workspace(t);
  write(repo, 'app/routes.ts', "import { PComponent } from './page/index'; const r={path:'p',component:PComponent};");
  const files=Array.from({length:12},(_,i)=>'app/page/common/deep/dir-'+i+'/feature.ts');
  const hook = `
    import path from 'node:path';
    const parent=path.posix.dirname; let calls=0;
    path.posix.dirname=function(value) {
      if (value==='app/page/common/deep' && ++calls>1) throw Error('walked sibling prefixes again');
      return parent(value);
    };`;
  const result=runWithHook('map_features',hook,['--repo',repo,'--files',...files]);
  assert.deepEqual(result.routes[0].files,files);
});

test('small route queries format their selected directories and preserve the full index on demand', t => {
  const repo = workspace(t);
  const rows = [];
  for (const dir of ['wanted', 'unused']) {
    rows.push("import { " + dir + "Component } from './" + dir + "/page';");
    for (const name of ['z', 'a']) rows.push("const r={path:'" + dir + "-" + name + "',component:" + dir + "Component};");
  }
  write(repo, 'app/routes.ts', rows.join('\n'));
  write(repo, 'app/lazy/routes.ts', "/* lazy-only fixture */ const r={path:'parent',loadChildren:()=>import('../wanted/lazy')};");
  const hook = `
    const sort=Array.prototype.sort, match=String.prototype.matchAll;
    Array.prototype.sort=function(...args){
      if(this[0]==='/unused-z') throw Error('sorted routes for an unrequested group');
      return sort.apply(this,args);
    };
    String.prototype.matchAll=function(regex){
      if(this.includes('lazy-only fixture') && regex.source.startsWith('import')) throw Error('scanned named imports in a lazy-only file');
      return match.call(this,regex);
    };`;
  const result=runWithHook('map_features',hook,['--repo',repo,'--files','app/wanted/page.ts','--summary']);
  assert.deepEqual(result.routes[0].routes,['/parent/wanted-a','/parent/wanted-z']);
  const all=run('map_features',['--repo',repo,'--list-all']);
  assert.deepEqual(all.index['app/unused'],['/unused-a','/unused-z']);
  assert.equal(all.route_count,4);
});

test('release summary counts the complete grouped evidence with repeated labels, ranks and file statuses', t => {
  const repo=workspace(t);
  importFixtureHistory(repo, [
    {message:'#456 first\n\n#123456', files:{'part.sql':'1','readme.md':'doc'}},
    {message:'#456 next', files:{'part.sql':'2','api.cs':'x'}},
    {message:'#123456 #456 #456 shared', files:{'part.sql':'3'}},
    {message:'#0000 none', files:{'extra.ts':'extra'}},
  ]);
  for(const flags of [['--range','main'],['--issues','123456,456'],['--range','main','--issues','456'],['--issues','0000,999']]){
    const args=['--repo',repo,...flags], full=run('collect_changes',args), compact=run('collect_changes',[...args,'--summary']);
    assert.equal(compact.summary,true);
    assert.deepEqual(compact.issues,full.issues.map(g=>({issue:g.issue,commit_count:g.commits.length,
      file_counts:Object.fromEntries(['sql','config','code','doc','build'].map(k=>[k,g[k].length]))})));
    assert.deepEqual([compact.repo,compact.range,compact.issue_count],[full.repo,full.range,full.issue_count]);
  }
});

test('selected release fields preserve grouped values and commits-only Git skips file stats', t => {
  const repo = workspace(t);
  execFileSync('git', ['init','-qb','main',repo]);
  importFixtureHistory(repo, [
    {message:'#123 #123 #456 first',files:{'a.sql':'select 1','a.js':'code','appsettings.json':'{}'}},
    {message:'#456 second',files:{'a.sql':'select 2','a.js':'changed'}},
  ]);
  for (const scope of [['--range','HEAD'],['--issues','456,123']]) {
    const args = ['--repo',repo,...scope];
    const full = run('collect_changes',args);
    const sql = run('collect_changes',[...args,'--fields','sql']);
    assert.deepEqual(sql.issues, full.issues.map(({issue,sql})=>({issue,sql})));
    const trace = join(repo,'.git','fields-trace-'+scope[0]+'.jsonl');
    const commits = run('collect_changes',[...args,'--fields','commits'],undefined,{...process.env,GIT_TRACE2_EVENT:trace});
    assert.deepEqual(commits.issues, full.issues.map(({issue,commits})=>({issue,commits})));
    const gitLogs = readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.event==='start'&&e.argv?.includes('log'));
    assert.ok(gitLogs.length && gitLogs.every(e=>e.argv.includes('--no-patch')&&!e.argv.includes('--name-status')));
    const summary = run('collect_changes',[...args,'--summary','--fields','commits,sql']);
    assert.deepEqual(summary.issues, full.issues.map(({issue,commits,sql})=>({issue,commit_count:commits.length,file_counts:{sql:sql.length}})));
  }
  assert.notEqual(invoke('collect_changes',['--repo',repo,'--range','HEAD','--fields','unknown']).status,0);
});

test('a saved route index reproduces live mapping and bounds the unmapped evidence', t => {
  const repo = workspace(t);
  write(repo, 'app/routes.ts',
    "import { AComponent } from './page/a'; import { BComponent } from './page/b'; const routes = [{path:'a',component:AComponent},{path:'b',component:BComponent}];");
  const index = join(repo, 'route-index.json');
  writeFileSync(index,JSON.stringify(run('map_features',['--repo',repo,'--list-all'])));
  const paths = ['app/page/one.ts',...Array.from({length:140},(_,i)=>'api/file-'+(139-i)+'.ts'),'api/file-5.ts'];
  const args = ['--repo',repo,'--files',...paths,'--compact'];
  const full = run('map_features',args);
  const noScan = `import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
    fs.readdirSync = () => { throw Error('unexpected filesystem scan'); }; syncBuiltinESMExports();`;
  assert.deepEqual(runWithHook('map_features',noScan,[...args,'--index-from',index]),full);
  for (const n of [0,1,8,120,1000]) {
    const clipped=run('map_features',[...args,'--index-from',index,'--unmapped-limit',String(n)]);
    assert.deepEqual(clipped,{...full,unmapped:full.unmapped.slice(0,n),unmapped_count:full.unmapped.length});
  }
  assert.deepEqual(run('map_features',[...args,'--index-from','-'],readFileSync(index)),full);
  assert.notEqual(invoke('map_features',[...args,'--unmapped-limit','-1']).status,0);
  writeFileSync(index,JSON.stringify({index:{'app/page':[42]}}));
  assert.notEqual(invoke('map_features',[...args,'--index-from',index]).status,0);
});

test('release samples retain first evidence and complete counts across ranked buckets', t => {
  const repo = workspace(t);
  importFixtureHistory(repo, [
    { message: '#456 oldest\n\n#12345', files: {'one.sql':'1', 'two.sql':'2'} },
    { message: '#456 #456 next', files: {'three.sql':'3', 'one.sql':'changed'} },
    { message: '#123 #456 newest', files: {'both.ts':'4'} },
  ]);
  for (const scope of [['--issues','456,123'], ['--range','main']]) {
    const args = ['--repo',repo,...scope,'--fields','commits,sql,code'];
    const full = run('collect_changes', args);
    for (const limit of [0, 1, 20]) {
      const sample = run('collect_changes',[...args,'--limit-per-field',String(limit)]);
      assert.equal(sample.limit_per_field, limit);
      assert.deepEqual(sample.issues, full.issues.map(({issue,commits,sql,code}) => ({
        issue, commits:commits.slice(0,limit), sql:sql.slice(0,limit), code:code.slice(0,limit),
        item_counts:{commits:commits.length,sql:sql.length,code:code.length},
      })));
    }
  }
  for (const extra of [['--limit-per-field','-1'],['--summary','--limit-per-field','1']]) {
    assert.notEqual(invoke('collect_changes',['--repo',repo,'--range','main',...extra]).status,0);
  }
});

test('long numeric history searches share Git walks across argument batches', t => {
  const repo = workspace(t);
  importFixtureHistory(repo, [
    { message:'#100001 older\n\n#101099', files:{'old.sql':'1'} },
    { message:'#101099 #100001 shared', files:{'both.sql':'2'} },
    { message:'#101099 latest', files:{'latest.sql':'3'} },
  ]);
  const ids = Array.from({length:1100},(_,i)=>String(100000+i));
  const args = ['--repo',repo,'--issues'];
  const trace = join(repo,'.git','batched.jsonl');
  const result = run('collect_changes',[...args,ids.join(',')],undefined,{...process.env,GIT_TRACE2_EVENT:trace});
  assert.deepEqual(result,run('collect_changes',[...args,'100001,101099']));
  const logs = readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse).filter(e=>e.event==='start'&&e.argv.includes('log'));
  assert.equal(logs.length,2);
});
