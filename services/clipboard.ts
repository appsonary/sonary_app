export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    const nav = typeof navigator !== 'undefined' ? (navigator as any) : undefined;
    if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
      await nav.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Segue para fallback nativo
  }

  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const rn = require('react-native');
    const nativeClipboard =
      rn?.TurboModuleRegistry?.get?.('Clipboard') ?? rn?.NativeModules?.Clipboard;
    if (nativeClipboard && typeof nativeClipboard.setString === 'function') {
      nativeClipboard.setString(text);
      return true;
    }
    if (rn?.Clipboard && typeof rn.Clipboard.setString === 'function') {
      rn.Clipboard.setString(text);
      return true;
    }
  } catch {
    // Ambiente sem módulo nativo de clipboard
  }

  return false;
}
