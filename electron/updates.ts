import { app, BrowserWindow, ipcMain } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { access, constants, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import { promisify } from 'node:util';
import electronUpdater from 'electron-updater';

const { autoUpdater } = electronUpdater;

const LATEST_RELEASE_API = 'https://api.github.com/repos/tommiekleijer/claude-ui/releases/latest';

const isNewerVersion = (latest: string, current: string) => {
  const a = latest.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const b = current.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) {
      return (a[i] ?? 0) > (b[i] ?? 0);
    }
  }
  return false;
};

const formatUpdateError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('app-update.yml') || message.includes('ENOENT')) {
    return 'Update-configuratie (app-update.yml) ontbreekt in deze installatie. Download de nieuwste versie via GitHub.';
  }
  return message;
};

const checkViaGitHub = async () => {
  const response = await fetch(LATEST_RELEASE_API, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': `claude-ui/${app.getVersion()}` },
  });
  if (!response.ok) {
    throw new Error(`GitHub antwoordde met status ${response.status}`);
  }
  const data = (await response.json()) as { tag_name?: string; assets?: { name: string; browser_download_url: string }[] };
  const version = data.tag_name?.replace(/^v/, '') ?? '';
  // Zolang de mac-build van deze release nog loopt is de zip er nog niet; dan bij de volgende check opnieuw.
  const asset = data.assets?.find((a) => a.name === `claude-ui-${version}-mac-${process.arch}.zip`);
  if (version && asset && isNewerVersion(version, app.getVersion())) {
    macZipUrl = asset.browser_download_url;
    publish({ status: 'available', version });
  } else {
    publish({ status: 'none' });
  }
};

export type UpdateState =
  | { status: 'idle' | 'checking' | 'none' | 'ready' | 'dev' }
  | { status: 'available'; version: string }
  | { status: 'downloading'; percent: number }
  | { status: 'error'; message: string };

let state: UpdateState = { status: app.isPackaged ? 'idle' : 'dev' };

const publish = (next: UpdateState) => {
  state = next;
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send('update-state', state);
  }
};

// Squirrel.Mac (autoUpdater) weigert een niet-ondertekende app; op macOS halen we daarom zelf de zip van de release
// en vervangen we de .app-bundel na het afsluiten.
const isMac = process.platform === 'darwin';

let downloadedFile: string | null = null;
let downloadedDir: string | null = null;
let macZipUrl: string | null = null;

const isWritable = (target: string) => access(target, constants.W_OK).then(() => true, () => false);

const downloadMacUpdate = async () => {
  if (!macZipUrl) {
    throw new Error('Geen update beschikbaar.');
  }
  const response = await fetch(macZipUrl);
  if (!response.ok || !response.body) {
    throw new Error(`Downloaden mislukt (status ${response.status})`);
  }
  const total = Number(response.headers.get('content-length')) || 0;
  const dir = await mkdtemp(join(app.getPath('temp'), 'claude-ui-update-'));
  const zip = join(dir, 'update.zip');
  let received = 0;
  let percent = -1;
  publish({ status: 'downloading', percent: 0 });
  await pipeline(
    Readable.fromWeb(response.body as ReadableStream),
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        received += chunk.length;
        const next = total ? Math.round((received / total) * 100) : 0;
        if (next !== percent) {
          percent = next;
          publish({ status: 'downloading', percent });
        }
        yield chunk;
      }
    },
    createWriteStream(zip),
  );
  await promisify(execFile)('ditto', ['-x', '-k', zip, dir]);
  const bundle = (await readdir(dir)).find((name) => name.endsWith('.app'));
  if (!bundle) {
    throw new Error('Geen .app gevonden in de gedownloade update.');
  }
  downloadedFile = join(dir, bundle);
  downloadedDir = dir;
  publish({ status: 'ready' });
};

// Wacht tot deze app echt dicht is, vervangt dan de bundel (bijv. /Applications/Claude UI.app) en start de nieuwe.
const installMacUpdate = async (newBundle: string, tempDir: string) => {
  const currentBundle = resolve(process.execPath, '../../..');
  if (!currentBundle.endsWith('.app')) {
    publish({ status: 'error', message: 'Kan de huidige app-bundel niet bepalen.' });
    return;
  }
  if (currentBundle.startsWith('/Volumes/') || currentBundle.includes('/AppTranslocation/')) {
    publish({ status: 'error', message: 'Sleep Claude UI eerst naar Programma’s om vanuit de app bij te werken.' });
    return;
  }
  const replaceScript = [
    'backup="$1.bak"',
    'rm -rf "$backup"',
    'mv "$1" "$backup" || exit 1',
    'if mv "$2" "$1"; then',
    '  xattr -cr "$1" 2>/dev/null',
    '  rm -rf "$backup" "$3"',
    'else',
    '  mv "$backup" "$1"',
    '  exit 1',
    'fi',
  ].join('\n');

  const writable = (await isWritable(dirname(currentBundle))) && (await isWritable(currentBundle));
  if (writable) {
    spawn(
      '/bin/sh',
      [
        '-c',
        `while kill -0 "$0" 2>/dev/null; do sleep 0.2; done\n${replaceScript}\nopen "$1"`,
        String(process.pid),
        currentBundle,
        newBundle,
        tempDir,
      ],
      { detached: true, stdio: 'ignore' },
    ).unref();
  } else {
    const scriptPath = join(tempDir, 'install.sh');
    await writeFile(scriptPath, `#!/bin/sh\n${replaceScript}\n`, { mode: 0o700 });
    const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const cmd = `${quote(scriptPath)} ${quote(currentBundle)} ${quote(newBundle)} ${quote(tempDir)}`;
    const appleScript = `do shell script "${cmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges`;
    spawn(
      '/bin/sh',
      [
        '-c',
        'while kill -0 "$0" 2>/dev/null; do sleep 0.2; done; osascript -e "$1" && open "$2"',
        String(process.pid),
        appleScript,
        currentBundle,
      ],
      { detached: true, stdio: 'ignore' },
    ).unref();
  }
  app.quit();
};

// Electron draait op Linux met no_new_privs, waardoor pkexec (setuid) vanuit de app faalt met exit 127.
// Daarom installeren we de .deb vanuit een los systemd-proces (zonder die vlag) en starten daarna de app opnieuw.
const installDebOutsideApp = (file: string) => {
  spawn('systemd-run', ['--user', '--collect', '--quiet', '/bin/sh', '-c', 'pkexec dpkg -i "$0"; exec "$1"', file, process.execPath], {
    detached: true,
    stdio: 'ignore',
  }).unref();
  app.quit();
};

const check = async () => {
  if (!app.isPackaged) {
    return;
  }
  publish({ status: 'checking' });
  try {
    if (isMac) {
      await checkViaGitHub();
    } else {
      await autoUpdater.checkForUpdates();
    }
  } catch (error) {
    publish({ status: 'error', message: formatUpdateError(error) });
  }
};

export const setupUpdates = () => {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('update-available', (info) => publish({ status: 'available', version: info.version }));
  autoUpdater.on('update-not-available', () => publish({ status: 'none' }));
  autoUpdater.on('download-progress', (progress) => publish({ status: 'downloading', percent: Math.round(progress.percent) }));
  autoUpdater.on('update-downloaded', (event) => {
    downloadedFile = event.downloadedFile;
    publish({ status: 'ready' });
  });
  autoUpdater.on('error', (error) => publish({ status: 'error', message: formatUpdateError(error) }));

  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.handle('update-state', () => state);
  ipcMain.handle('update-check', check);
  ipcMain.handle('update-install', async () => {
    try {
      await (isMac ? downloadMacUpdate() : autoUpdater.downloadUpdate());
    } catch (error) {
      publish({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  });
  ipcMain.handle('update-restart', () =>
    isMac && downloadedFile && downloadedDir
      ? installMacUpdate(downloadedFile, downloadedDir)
      : process.platform === 'linux' && !process.env.APPIMAGE && downloadedFile?.endsWith('.deb')
      ? installDebOutsideApp(downloadedFile)
      : autoUpdater.quitAndInstall(),
  );

  // Stil controleren kort na het opstarten en daarna elk kwartier; de gebruiker beslist zelf over installeren.
  // Staat er al een update klaar of loopt de download, dan niet opnieuw zoeken (dat zou de knop terugzetten).
  if (app.isPackaged) {
    const quietCheck = () => {
      if (state.status !== 'available' && state.status !== 'downloading' && state.status !== 'ready') {
        void check();
      }
    };
    setTimeout(quietCheck, 10_000);
    setInterval(quietCheck, 15 * 60_000);
  }
};
