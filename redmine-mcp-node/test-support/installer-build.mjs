import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

async function digest(root, names) {
  const hash = createHash('sha256');
  async function visit(name, entry) {
    const path = join(root, name);
    // stat follows links, including Windows junctions. Ordinary entries already have their type.
    const type = !entry || entry.isSymbolicLink() ? await stat(path) : entry;
    if (type.isDirectory()) {
      const children = await readdir(path, {withFileTypes:true});
      children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      for (const child of children) await visit(name + '/' + child.name, child);
    } else {
      const bytes = await readFile(path);
      hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    }
  }
  for (const name of names) await visit(name);
  return hash.digest('hex');
}

function missing(error) {
  if (error.code !== 'ENOENT') throw error;
}

export async function buildDeployment(deployment, cache, build) {
  const inputs = await digest(deployment, ['package.json', 'package-lock.json', 'tsconfig.json', 'src']);
  const manifest = join(cache, 'checksums'), cached = join(cache, 'dist'), output = join(deployment, 'dist');
  const saved = await readFile(manifest, 'utf8').catch(missing);
  const [original, expected] = saved?.split('\n') ?? [];
  if (inputs === original && expected && expected === await digest(cache, ['dist']).catch(missing)) {
    await cp(cached, output, {recursive:true, force:false, errorOnExist:true});
    return 'restored';
  }
  await build();
  // All deployments of this test share its first successful fixture build.
  // A different set of staged inputs always goes through npm.
  if (!original || original === inputs) {
    const checksum = await digest(deployment, ['dist']);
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
