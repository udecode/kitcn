import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import path from 'node:path';

const PROJECT_ROOT = path.resolve(import.meta.dir, '..');
const SOURCE_DIR = path.join(
  PROJECT_ROOT,
  'packages',
  'kitcn',
  'skills',
  'kitcn'
);
const SKILLS_DIR = path.join(PROJECT_ROOT, '.agents', 'skills');
const CLAUDE_SKILLS_DIR = path.join(PROJECT_ROOT, '.claude', 'skills');
const TARGET_DIR = path.join(SKILLS_DIR, 'kitcn');

if (!existsSync(SOURCE_DIR)) {
  throw new Error(`Missing kitcn skill source: ${SOURCE_DIR}`);
}

rmSync(TARGET_DIR, {
  force: true,
  recursive: true,
});

mkdirSync(SKILLS_DIR, {
  recursive: true,
});

cpSync(SOURCE_DIR, TARGET_DIR, {
  recursive: true,
});

const localSkills = readdirSync(SKILLS_DIR, { withFileTypes: true })
  .filter(
    (entry) =>
      !entry.name.startsWith('.') &&
      (entry.isDirectory() || entry.isSymbolicLink()) &&
      existsSync(path.join(SKILLS_DIR, entry.name, 'SKILL.md'))
  )
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b));

mkdirSync(CLAUDE_SKILLS_DIR, {
  recursive: true,
});

for (const name of localSkills) {
  const linkPath = path.join(CLAUDE_SKILLS_DIR, name);
  const expectedTarget = `../../.agents/skills/${name}`;
  let linked = false;
  try {
    const stat = lstatSync(linkPath);
    linked = stat.isSymbolicLink() && readlinkSync(linkPath) === expectedTarget;
  } catch {
    linked = false;
  }
  if (linked) continue;
  rmSync(linkPath, { force: true, recursive: true });
  symlinkSync(expectedTarget, linkPath);
}

const expected = new Set(localSkills);
for (const entry of readdirSync(CLAUDE_SKILLS_DIR)) {
  if (entry.startsWith('.') || expected.has(entry)) continue;
  const entryPath = path.join(CLAUDE_SKILLS_DIR, entry);
  if (!lstatSync(entryPath).isSymbolicLink()) continue;
  rmSync(entryPath, { force: true });
}

process.stdout.write(
  `Synced packages/kitcn/skills/kitcn and .claude/skills symlinks (${localSkills.join(', ')})\n`
);
