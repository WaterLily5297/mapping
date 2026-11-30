/** Supported systems: Linux and Windows (native, 10 or newer). */
export type PlatformCheck = { ok: true } | { ok: false; reason: string };

export const SUPPORTED_MESSAGE = 'maniamap runs on Linux and Windows.';

/** Is this a supported system? */
export function checkPlatform(platform: string, procVersion = '', env: Record<string, string | undefined> = {}): PlatformCheck {
  if (platform === 'win32') return { ok: true };
  if (platform === 'cygwin') return { ok: false, reason: `${SUPPORTED_MESSAGE} Under Cygwin, use the Windows version instead (install.ps1).` };
  if (platform !== 'linux') return { ok: false, reason: `${SUPPORTED_MESSAGE} (found: ${platform})` };
  // WSL: the Linux side cannot open the Windows browser or use its audio; the Windows version can
  if (/microsoft|wsl/i.test(procVersion) || env.WSL_DISTRO_NAME || env.WSL_INTEROP) {
    return { ok: false, reason: `${SUPPORTED_MESSAGE} Under WSL, install the Windows version instead (install.ps1 in the Windows release).` };
  }
  return { ok: true };
}

/** the browser app: is the page opened on a supported system? (the local server is what checks) */
export function checkBrowserPlatform(_nav: { userAgent?: string; platform?: string; userAgentData?: { platform?: string } }): PlatformCheck {
  return { ok: true };
}
