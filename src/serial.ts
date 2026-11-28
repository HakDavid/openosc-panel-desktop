import { BrowserWindow, dialog, type SerialPort, type Session, type WebContents } from 'electron';
import type { Translate } from './i18n.ts';
import { isPanelUrl } from './panel-origin.ts';

// Electron exposes numeric USB IDs as decimal strings.
const supported = (port: SerialPort) =>
  port.vendorId === String(0x0483) && port.productId === String(0x572a);

export function configureSerial(session: Session, getPanelContents: () => WebContents | undefined, t: Translate) {
  const allowed = (contents: WebContents | null, url: string) =>
    contents === getPanelContents() && isPanelUrl(url);

  session.setPermissionCheckHandler((contents, permission, origin, details) =>
    permission === 'serial' && details.isMainFrame && allowed(contents, origin));
  session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(permission === 'serial' && details.isMainFrame && allowed(contents, details.requestingUrl)));

  session.on('select-serial-port', (event, ports, contents, callback) => {
    event.preventDefault();
    const parent = BrowserWindow.fromWebContents(contents);
    if (!parent || !allowed(contents, contents.getURL())) {
      callback('');
      return;
    }
    const choices = ports.filter(supported);
    void dialog.showMessageBox(parent, {
      type: choices.length ? 'question' : 'info',
      title: t('connectDevice'),
      message: t(choices.length ? 'choosePort' : 'noPort'),
      detail: choices.length ? undefined : t('checkUsb'),
      buttons: [t('cancel'), ...choices.map((port) => port.displayName ? `${port.displayName} (${port.portName})` : port.portName)],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then(({ response }) => {
      callback(allowed(contents, contents.isDestroyed() ? '' : contents.getURL()) ? choices[response - 1]?.portId ?? '' : '');
    }, (error: unknown) => {
      console.error('Could not display serial-port picker:', error);
      dialog.showErrorBox(t('connectDevice'), t('serialPickerFailed'));
      callback('');
    });
  });
}
