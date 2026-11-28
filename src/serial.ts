import { BrowserWindow, dialog, type SerialPort, type Session, type WebContents } from 'electron';
import { isPanelUrl } from './panel-origin.ts';

// Electron exposes numeric USB IDs as decimal strings.
const supported = (port: SerialPort) =>
  port.vendorId === String(0x0483) && port.productId === String(0x572a);

export function configureSerial(session: Session, getPanelContents: () => WebContents | undefined) {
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
      title: 'Connect OpenOSC device',
      message: choices.length ? 'Choose an OpenOSC serial port.' : 'No supported OpenOSC serial port was found.',
      detail: choices.length ? undefined : 'Check the USB cable and enable USB on the device, then try again.',
      buttons: ['Cancel', ...choices.map((port) => port.displayName ? `${port.displayName} (${port.portName})` : port.portName)],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then(({ response }) => {
      callback(allowed(contents, contents.isDestroyed() ? '' : contents.getURL()) ? choices[response - 1]?.portId ?? '' : '');
    }, (error: unknown) => {
      console.error('Could not display serial-port picker:', error);
      callback('');
    });
  });
}
