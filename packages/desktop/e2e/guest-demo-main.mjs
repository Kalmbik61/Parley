// Standalone control for guest-demo-browser.spec.ts; never loads production code or the human's profile.
import { app, BrowserWindow } from 'electron';
app.setPath('userData', process.env.PARLEY_DEMO_HOME);
app.whenReady().then(() => {
  new BrowserWindow({ show: false }).loadURL('about:blank');
});
