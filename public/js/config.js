/**
 * GoodSir Tracker Runtime Config
 * - On GitHub Pages: `appsScriptUrl` is injected securely at build time from GitHub Actions Secret `APPS_SCRIPT_URL`.
 * - On localhost / 127.0.0.1: automatically uses local Node.js backend API (/api/*).
 * Zero passwords, zero secrets, and zero live URLs are stored in source control!
 */
window.GOODSIR_CONFIG = {
  appsScriptUrl: '',
  apiMode: 'auto', // 'auto' | 'apps-script' | 'node'
};
