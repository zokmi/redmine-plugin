import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

function digest(root, names) {
  const hash = createHash('sha256');
  function visit(name, entry) {
    const path = join(root, name);
    // stat follows links, including Windows junctions. Ordinary entries already have their type.
    const type = !entry || entry.isSymbolicLink() ? statSync(path) : entry;
    if (type.isDirectory()) {
      const children = readdirSync(path, {withFileTypes:true});
      children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const child of children) visit(name + '/' + child.name, child);
    } else {
      const bytes = readFileSync(path);
      hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    }
  }
  for (const name of names) visit(name);
  return hash.digest('hex');
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error;
}

export async function buildDeployment(deployment, cache, build) {
  const inputs = digest(deployment, ['package.json', 'package-lock.json', 'tsconfig.json', 'src']);
  const manifest = join(cache, 'checksums'), cached = join(cache, 'dist'), output = join(deployment, 'dist');
  const saved = await readFile(manifest, 'utf8').catch(missing);
  const [original, expected] = saved?.split('\n') ?? [];
  let restored = false;
  if (inputs === original && expected) {
    try { restored = expected === digest(cache, ['dist']); }
    catch (error) { missing(error); }
  }
  if (restored) {
    await cp(cached, output, {recursive:true, force:false, errorOnExist:true});
    return 'restored';
  }
  await build();
  // All deployments of this test share its first successful fixture build.
  // A different set of staged inputs always goes through npm.
  if (!original || original === inputs) {
    const checksum = digest(deployment, ['dist']);
    await mkdir(cache, {recursive:true});
    await rm(cached, {recursive:true, force:true});
    await cp(output, cached, {recursive:true});
    await writeFile(manifest, inputs + '\n' + checksum);
  }
  return 'built';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await buildDeployment(process.cwd(), process.argv[2], () =>
    execFileSync(process.env.ComSpec, ['/d', '/c', 'npm.cmd run build'], {stdio:'inherit'}));
  console.log('Fixture build ' + result + ' ' + basename(process.cwd()));
}
