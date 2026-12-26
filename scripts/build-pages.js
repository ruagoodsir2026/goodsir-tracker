const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.join(__dirname, '..');
const srcDir = path.join(rootDir, 'public');
const outDir = path.join(rootDir, 'dist');

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

if (fs.existsSync(outDir)) {
  fs.rmSync(outDir, { recursive: true, force: true });
}

copyDirRecursive(srcDir, outDir);

// Inject Apps Script Web App URL from CI secret at build time (never committed to Git!)
const appsScriptUrl = String(process.env.APPS_SCRIPT_URL || '').trim();
const configJs = `// Auto-generated at deploy time by scripts/build-pages.js
window.GOODSIR_CONFIG = {
  appsScriptUrl: ${JSON.stringify(appsScriptUrl)},
  apiMode: 'auto',
};
`;
fs.writeFileSync(path.join(outDir, 'js', 'config.js'), configJs, 'utf8');
fs.writeFileSync(path.join(outDir, '.nojekyll'), '', 'utf8');

console.log(
  `✓ Built static PWA bundle into dist/ (APPS_SCRIPT_URL ${appsScriptUrl ? 'injected' : 'empty'})`
);
