
#!/usr/bin/env node

/**
 * Import-casing guard.
 *
 * Detects relative import/export specifiers whose casing does not
 * exactly match the corresponding file or directory on disk.
 *
 * This prevents imports that work on case-insensitive filesystems
 * (macOS/Windows) but fail on case-sensitive filesystems (Linux).
 *
 * Scope:
 * - Relative imports: ./ and ../
 * - Static imports and exports
 * - Dynamic imports
 * - CommonJS require()
 *
 * Bare imports and tsconfig path aliases are intentionally skipped.
 *
 * Usage:
 * node scripts/check-import-case.mjs
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const FRONTEND_ROOT = dirname(fileURLToPath(import.meta.url)).replace(
  /[\\/]scripts$/,
  '',
);

const SRC_ROOT = join(FRONTEND_ROOT, 'src');

// Supported extensions for extension-less imports.
const EXTENSIONS = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.mts',
  '.cts',
  '.json',
  '.css',
  '.scss',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.html',
];

// Extensions that may resolve to alternative source files.
const EXTENSION_ALIASES = {
  '.js': ['.js', '.ts', '.tsx'],
  '.jsx': ['.jsx', '.tsx'],
  '.mjs': ['.mjs', '.mts'],
  '.cjs': ['.cjs', '.cts'],
};

/**
 * Returns all files under a directory as POSIX-relative paths.
 */
function walk(dir) {
  const files = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolutePath = join(dir, entry.name);

    if (entry.isDirectory()) {
      files.push(...walk(absolutePath));
      continue;
    }

    if (entry.isFile()) {
      files.push(
        relative(SRC_ROOT, absolutePath).split(sep).join('/'),
      );
    }
  }

  return files;
}

/**
 * Removes Vite query/hash suffixes from import specifiers.
 */
function stripQuery(specifier) {
  const queryIndex = specifier.search(/[?#]/);

  return queryIndex === -1
    ? specifier
    : specifier.slice(0, queryIndex);
}

/**
 * Generates possible filesystem paths for an import.
 * Exact candidates are checked before alternative extensions.
 */
function candidatesFor(base) {
  const candidates = [base];

  const dotIndex = base.lastIndexOf('.');
  const slashIndex = base.lastIndexOf('/');

  const hasExtension = dotIndex > slashIndex;

  if (hasExtension) {
    const extension = base.slice(dotIndex);
    const aliases = EXTENSION_ALIASES[extension] ?? [];

    for (const alias of aliases) {
      candidates.push(base.slice(0, dotIndex) + alias);
    }

    return candidates;
  }

  for (const extension of EXTENSIONS) {
    candidates.push(base + extension);
  }

  for (const extension of EXTENSIONS) {
    candidates.push(posix.join(base, `index${extension}`));
  }

  return candidates;
}

/**
 * Removes comments before import detection.
 * Preserves strings containing URL protocols such as https://.
 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
}

// Matches static imports, exports, dynamic imports and require().
const IMPORT_RE =
  /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']/g;

/**
 * Extracts unique import specifiers from source code.
 */
function specifiersIn(source) {
  const specifiers = new Set();

  for (const match of stripComments(source).matchAll(IMPORT_RE)) {
    const specifier = match[1] ?? match[2];

    if (specifier) {
      specifiers.add(specifier);
    }
  }

  return specifiers;
}

/**
 * Main validation process.
 */
function checkImportCase() {
  const files = walk(SRC_ROOT);

  const exactPaths = new Set(files);

  const lowercasePaths = new Map(
    files.map((file) => [file.toLowerCase(), file]),
  );

  const mismatches = [];
  const unresolved = [];

  const sourceExtensions = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

  for (const relativePath of files) {
    if (!sourceExtensions.test(relativePath)) {
      continue;
    }

    const absolutePath = join(SRC_ROOT, relativePath);
    const source = readFileSync(absolutePath, 'utf8');

    for (const rawSpecifier of specifiersIn(source)) {
      // Ignore package imports and path aliases.
      if (!rawSpecifier.startsWith('.')) {
        continue;
      }

      const specifier = stripQuery(rawSpecifier);

      const base = posix.normalize(
        posix.join(posix.dirname(relativePath), specifier),
      );

      const candidates = candidatesFor(base);

      // Exact filesystem match.
      if (candidates.some((candidate) => exactPaths.has(candidate))) {
        continue;
      }

      // Check whether the path exists with different casing.
      const wrongCase = candidates
        .map((candidate) => lowercasePaths.get(candidate.toLowerCase()))
        .find(Boolean);

      if (wrongCase) {
        mismatches.push({
          relativePath,
          specifier,
          wrongCase,
        });
      } else {
        unresolved.push({
          relativePath,
          specifier,
        });
      }
    }
  }

  // Report casing errors.
  if (mismatches.length > 0) {
    console.error(
      '\nImport casing errors detected (case-sensitive filesystem):\n',
    );

    for (const { relativePath, specifier, wrongCase } of mismatches) {
      console.error(`  src/${relativePath}`);
      console.error(`    Import: "${specifier}"`);
      console.error(`    Actual: src/${wrongCase}\n`);
    }

    console.error(
      `${mismatches.length} casing mismatch(es) found.`,
    );

    console.error(
      'Fix the import specifier or rename the file to match exactly.\n',
    );

    return false;
  }

  // Unresolved imports remain warnings, not failures.
  if (unresolved.length > 0) {
    console.warn(
      '\nUnresolved relative imports (verify manually):\n',
    );

    for (const { relativePath, specifier } of unresolved) {
      console.warn(`  src/${relativePath} -> "${specifier}"`);
    }

    console.warn(
      '\nThese may require resolution through a bundler plugin.\n',
    );
  }

  console.log(
    `Import casing OK: checked ${files.length} files under src/ (0 mismatches).`,
  );

  return true;
}

// Execute the guard.
try {
  checkImportCase() || process.exit(1);
} catch (error) {
  console.error('\nImport-casing check failed:', error.message);
  process.exit(1);
}
