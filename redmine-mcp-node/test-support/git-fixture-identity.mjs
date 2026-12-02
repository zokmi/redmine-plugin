import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export function configureFixtureIdentity(repo) {
  appendFileSync(join(repo, '.git', 'config'), '\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[commit]\n\tgpgsign = false\n');
}
