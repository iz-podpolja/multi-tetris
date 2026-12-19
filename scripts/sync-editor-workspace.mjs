import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceFileName = 'multi-tetris.code-workspace';
const workspaceFilePath = join(repoRoot, workspaceFileName);
const checkOnly = process.argv.includes('--check');

const biomeFormatter = { 'editor.defaultFormatter': 'biomejs.biome' };

function unquote(value) {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function readPackageGlobs(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const globs = [];
  let inPackages = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, '  ');
    const trimmed = line.trim();

    if (!inPackages) {
      const inline = trimmed.match(/^packages:\s*\[(.*)\]\s*$/);
      if (inline) {
        return inline[1]
          .split(',')
          .map((entry) => unquote(entry.trim()))
          .filter(Boolean);
      }
      if (trimmed === 'packages:') {
        inPackages = true;
      }
      continue;
    }

    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const item = line.match(/^\s+-\s+(.*)$/);
    if (item) {
      globs.push(unquote(item[1].trim()));
      continue;
    }

    if (/^\S/.test(line)) {
      break;
    }
  }

  if (globs.length === 0) {
    throw new Error('No package globs found in pnpm-workspace.yaml');
  }

  return globs;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function hasPackageJson(path) {
  return existsSync(join(path, 'package.json'));
}

function listDirectories(path) {
  if (!isDirectory(path)) {
    return [];
  }

  return readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name !== 'node_modules')
    .map((entry) => join(path, entry.name));
}

function matchSegment(name, pattern) {
  if (pattern === '*') {
    return true;
  }
  if (!pattern.includes('*')) {
    return name === pattern;
  }

  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(name);
}

function expandGlob(pattern) {
  const parts = pattern.split('/').filter(Boolean);
  const matches = [];

  function walk(currentPath, index) {
    if (index === parts.length) {
      matches.push(currentPath);
      return;
    }

    const part = parts[index];
    if (part === '**') {
      walk(currentPath, index + 1);
      for (const child of listDirectories(currentPath)) {
        walk(child, index);
      }
      return;
    }

    if (part.includes('*')) {
      for (const child of listDirectories(currentPath)) {
        const name = child.slice(currentPath.length + 1);
        if (matchSegment(name, part)) {
          walk(child, index + 1);
        }
      }
      return;
    }

    const nextPath = join(currentPath, part);
    if (isDirectory(nextPath)) {
      walk(nextPath, index + 1);
    }
  }

  walk(repoRoot, 0);
  return matches;
}

function toPosixRelative(path) {
  return relative(repoRoot, path).split(sep).join('/');
}

function discoverMembers(globs) {
  const excluded = new Set();
  const included = new Set();

  for (const glob of globs) {
    const negated = glob.startsWith('!');
    const pattern = negated ? glob.slice(1) : glob;
    for (const match of expandGlob(pattern)) {
      if (!hasPackageJson(match)) {
        continue;
      }
      const relativePath = toPosixRelative(match);
      if (!relativePath || relativePath.startsWith('..')) {
        continue;
      }
      if (negated) {
        excluded.add(relativePath);
      } else {
        included.add(relativePath);
      }
    }
  }

  return [...included].filter((path) => !excluded.has(path));
}

function sortMembers(members) {
  const apps = members.filter((path) => path === 'apps' || path.startsWith('apps/')).sort();
  const packages = members.filter((path) => path === 'packages' || path.startsWith('packages/')).sort();
  const rest = members.filter((path) => !apps.includes(path) && !packages.includes(path)).sort();
  return [...apps, ...packages, ...rest];
}

function buildWorkspace(members) {
  return {
    folders: [{ name: 'multi-tetris', path: '.' }, ...members.map((path) => ({ name: path, path }))],
    settings: {
      'editor.defaultFormatter': 'biomejs.biome',
      '[css]': biomeFormatter,
      '[javascript]': biomeFormatter,
      '[javascriptreact]': biomeFormatter,
      '[json]': biomeFormatter,
      '[jsonc]': biomeFormatter,
      '[typescript]': biomeFormatter,
      '[typescriptreact]': biomeFormatter,
      'typescript.tsdk': 'node_modules/typescript/lib',
      'files.exclude': {
        '**/.history': true,
        '**/.turbo': true,
        '**/dist': true,
        '**/node_modules': true,
        apps: true,
        packages: true,
      },
    },
  };
}

function renderWorkspace(workspace) {
  return `${JSON.stringify(workspace, null, 2)}\n`;
}

function readExpectedWorkspace() {
  const yamlText = readFileSync(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8');
  const members = sortMembers(discoverMembers(readPackageGlobs(yamlText)));
  return renderWorkspace(buildWorkspace(members));
}

const expected = readExpectedWorkspace();

if (checkOnly) {
  if (!existsSync(workspaceFilePath)) {
    console.error(`${workspaceFileName} is missing. Run pnpm sync:editor-workspace.`);
    process.exit(1);
  }

  const actual = readFileSync(workspaceFilePath, 'utf8');
  if (actual !== expected) {
    console.error(`${workspaceFileName} is stale. Run pnpm sync:editor-workspace.`);
    process.exit(1);
  }

  process.exit(0);
}

writeFileSync(workspaceFilePath, expected);
console.log(`Wrote ${workspaceFileName}`);
