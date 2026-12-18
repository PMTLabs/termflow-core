// Keep the macOS overlay after Pro and before profile/icon overlays. Tauri
// merges objects recursively but replaces arrays; the overlay supplies the
// complete macOS externalBin list.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cargoTargetDirectory, hostTarget, releaseDirFor, runTauri, targetFor } from './stage-sidecars.mjs';

export { targetFor };

const pro = 'src-tauri/tauri.pro.conf.json';
const macos = 'src-tauri/tauri.pro.macos.conf.json';

export function proArgs(args, target) {
  const result = [...args];
  const end = result.indexOf('--');
  const options = end < 0 ? result : result.slice(0, end);
  const index = options.findIndex((arg, i) =>
    ((options[i - 1] === '--config' || options[i - 1] === '-c') && arg === pro) ||
    arg === `--config=${pro}`);
  if (index < 0) throw new Error('Expected explicit Pro config');
  if (target.endsWith('-apple-darwin')) result.splice(index + 1, 0, '--config', macos);
  return result;
}

function validateHelper(target) {
  const contents = join('src-tauri', 'binaries', 'macos', 'TermFlow Host.app', 'Contents');
  const binary = join(contents, 'MacOS', 'termflow-pty-host');
  accessSync(join(contents, 'Info.plist'), constants.R_OK);
  accessSync(join(contents, 'Resources', 'icon.icns'), constants.R_OK);
  accessSync(binary, constants.X_OK);
  const targetArch = target.split('-')[0];
  const arches = targetArch === 'universal' ? ['arm64', 'x86_64'] :
    [targetArch === 'aarch64' ? 'arm64' : targetArch];
  const check = spawnSync('lipo', [binary, '-verify_arch', ...arches], { stdio: 'inherit' });
  if (check.status !== 0) throw new Error(`Helper missing required architectures: ${arches.join(', ')}`);
}

/** Whether a finished `build` left a macOS .app to sign as a whole bundle. */
export function shouldSignMacBundle(args, target, env) {
  const end = args.indexOf('--');
  const opts = end < 0 ? args : args.slice(0, end);
  return args[0] === 'build' && target.endsWith('-apple-darwin') &&
    !opts.includes('--no-bundle') && env.TERMFLOW_MACOS_SIGN_SKIP !== '1';
}

/** Tauri leaves only the linker's ad-hoc signature (Info.plist not bound), which
 * macOS privacy (Local Network, ...) cannot attach a grant to. Sign each built
 * .app as a whole; scripts/macos-sign-app.sh picks the identity. */
function signMacBundles(args, target) {
  const rootDir = fileURLToPath(new URL('..', import.meta.url));
  const dir = join(releaseDirFor(args, target, cargoTargetDirectory(rootDir)), 'bundle', 'macos');
  const apps = existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith('.app')) : [];
  if (apps.length === 0) throw new Error(`No .app bundle to sign in ${dir}`);
  for (const app of apps) {
    const sign = spawnSync('bash', [join(rootDir, 'scripts', 'macos-sign-app.sh'), join(dir, app)], { stdio: 'inherit' });
    if (sign.status !== 0) throw new Error(`Signing failed: ${join(dir, app)}`);
  }
}

function main() {
  const args = process.argv.slice(2);
  const target = targetFor(args, process.env, hostTarget);
  const forwarded = proArgs(args, target);
  if (target.endsWith('-apple-darwin')) validateHelper(target);
  // Stages every sidecar beside the built app afterwards (see stage-sidecars.mjs).
  const status = runTauri(forwarded, target);
  if (status === 0 && shouldSignMacBundle(forwarded, target, process.env)) {
    try {
      signMacBundles(forwarded, target);
    } catch (e) {
      console.error(String(e.message ?? e));
      process.exit(1);
    }
  }
  process.exit(status);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
