// bundled fonts (Latin glyphs; Japanese ornaments use the system's Japanese font): no network needed
import '@fontsource/barlow-condensed/latin-500.css';
import '@fontsource/barlow-condensed/latin-600.css';
import '@fontsource/barlow-condensed/latin-700.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
/** Entry of the browser app. */
import { checkBrowserPlatform } from '../platform';

const check = checkBrowserPlatform(navigator as Navigator & { userAgentData?: { platform?: string } });
if (!check.ok) {
  document.body.innerHTML = '';
  const box = document.createElement('div');
  box.id = 'platform-block';
  box.style.cssText = 'position:fixed;inset:0;display:grid;place-items:center;padding:16px;background:#0e0e14;color:#ccc;font:15px system-ui;text-align:center';
  box.textContent = check.reason;
  document.body.appendChild(box);
} else {
  void import('./main');
}
