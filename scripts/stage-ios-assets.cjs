'use strict';
// This is an explicit application allowlist, never a copy of the workspace.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '..');
const version = '2.8.0-preview.6';
const webFiles = [
  'app/js/util.js', 'app/js/google-drive.js', 'app/js/mobile.js', 'app/js/version.js', 'app/js/icons.js', 'app/js/db.js',
  'app/js/store.js', 'app/js/ui.js', 'app/js/awake-native.js', 'app/js/awake.js',
  'app/js/templates.js', 'app/js/shell.js', 'app/js/home.js', 'app/js/note.js',
  'app/js/todo.js', 'app/js/board.js', 'app/js/snip.js', 'app/js/search.js',
  'app/js/settings.js', 'app/js/updates.js', 'app/js/update-native.js',
  'app/js/sync.js', 'app/js/source-folder.js', 'app/js/setup.js',
  'app/js/ai-commands.js', 'app/js/ai.js', 'app/js/main.js',
  'app/css/theme.css', 'app/css/shell.css', 'app/css/note.css',
  'app/css/todo.css', 'app/css/board.css', 'app/css/snip.css',
  'app/css/mobile.css', 'app/img/icon.png', 'LICENSE', 'THIRD_PARTY_NOTICES.md'
];
function stage(output) {
  const target = path.resolve(output);
  // Reject using source, a source ancestor, or an existing notebook as output.
  if (target === root || root.startsWith(target + path.sep) || /(?:^|[\\/])Z Note notebook(?:[\\/]|$)/i.test(target)) {
    throw new Error('Choose a dedicated app asset output directory.');
  }
  for (let p = target; p !== path.dirname(p); p = path.dirname(p)) {
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) throw new Error('Asset output must not use symbolic links.');
  }
  const files = new Map();
  for (const file of webFiles) files.set(file, fs.readFileSync(path.join(root, file)));
  files.set('ios.js', fs.readFileSync(path.join(root, 'ios/web/ios.js')));
  files.set('IOS_THIRD_PARTY_NOTICES.md', fs.readFileSync(path.join(root, 'ios/THIRD_PARTY_NOTICES.md')));
  let html = fs.readFileSync(path.join(root, 'Z Note.html'), 'utf8');
  const inline = [...html.matchAll(/<script\s*>([\s\S]*?)<\/script>/g)];
  if (inline.length !== 1 || !inline[0][1].includes("localStorage.getItem('zn.style')")) {
    throw new Error('The early style script changed; review it before packaging.');
  }
  files.set('style-init.js', Buffer.from(inline[0][1]));
  html = html.replace(inline[0][0], '<script src="style-init.js"></script>');
  const anchor = '<script src="app/js/util.js"></script>';
  if (html.split(anchor).length !== 2) throw new Error('The mobile bridge insertion point is missing or ambiguous.');
  html = html.replace(anchor, anchor + '\n<script src="ios.js"></script>\n<script src="app/js/google-drive.js"></script>\n<script src="app/js/mobile.js"></script>');
  html = html.replace('</head>', '<link rel="stylesheet" href="app/css/mobile.css">\n</head>');
  html = html.replace('width=device-width, initial-scale=1', 'width=device-width, initial-scale=1, viewport-fit=cover');
  files.set('index.html', Buffer.from(html));
  files.set('app/js/version.js', Buffer.from(`/* iPhone package version. */\nwindow.ZN.version = '${version}';\n`));
  for (const match of html.matchAll(/(?:src|href)="([^"#]+)"/g)) {
    if (!files.has(match[1])) throw new Error('Unpackaged entry-page resource: ' + match[1]);
  }
  const inventory = Object.fromEntries([...files].sort(([a], [b]) => a.localeCompare(b)).map(([name, bytes]) =>
    [name, crypto.createHash('sha256').update(bytes).digest('hex')]));
  files.set('asset-manifest.json', Buffer.from(JSON.stringify({ version, files: inventory }, null, 2) + '\n'));
  const validateExisting = dir => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name), relative = path.relative(target, full).split(path.sep).join('/');
      if (entry.isSymbolicLink()) throw new Error('Symbolic links cannot be packaged: ' + relative);
      if (entry.isDirectory()) validateExisting(full);
      else if (!files.has(relative)) throw new Error('Unexpected file in asset output; choose an empty directory: ' + relative);
    }
  };
  validateExisting(target);
  for (const [name, bytes] of files) {
    const dest = path.join(target, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
  }
  return { output: target, version, count: files.size, files: [...files.keys()] };
}
module.exports = { stage, webFiles, version };
if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--output') throw new Error('Usage: node scripts/stage-ios-assets.cjs --output <dedicated www directory>');
  const result = stage(args[1]);
  console.log(`Staged ${result.count} application-only assets for iPhone ${result.version}: ${result.output}`);
}
