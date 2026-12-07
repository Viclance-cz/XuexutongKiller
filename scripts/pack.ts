import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..');
const pkgPath = path.join(rootDir, 'package.json');
const distDir = path.join(rootDir, 'dist');
const releaseDir = path.join(rootDir, 'release');

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
const version = pkg.version ?? '0.1.0';
const zipName = `viclance-learning-assistant-v${version}.zip`;
const zipPath = path.join(releaseDir, zipName);

const buildRes = spawnSync(process.execPath, ['run', 'build'], {
  cwd: rootDir,
  stdio: 'inherit',
});

if (buildRes.status !== 0) {
  console.error('vite build failed, aborting package.');
  process.exit(buildRes.status ?? 1);
}

const manifestPath = path.join(distDir, 'manifest.json');
if (!existsSync(manifestPath)) {
  console.error(`Missing built manifest at ${manifestPath}`);
  process.exit(1);
}

if (!existsSync(releaseDir)) {
  mkdirSync(releaseDir, { recursive: true });
}

if (existsSync(zipPath)) {
  rmSync(zipPath, { force: true });
}

const packRes =
  process.platform === 'win32'
    ? spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          `Compress-Archive -Path '${distDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
        ],
        { cwd: rootDir, stdio: 'inherit' },
      )
    : spawnSync('zip', ['-r', zipPath, '.'], { cwd: distDir, stdio: 'inherit' });

if (packRes.status !== 0 || !existsSync(zipPath)) {
  console.error('Failed to create release zip archive.');
  process.exit(packRes.status ?? 1);
}

const sizeKB = (statSync(zipPath).size / 1024).toFixed(2);
console.log(`Packaged extension: ${zipPath} (${sizeKB} KB)`);
