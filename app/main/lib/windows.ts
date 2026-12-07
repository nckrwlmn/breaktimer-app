import { app, BrowserWindow, screen, Display, Rectangle } from "electron";
import log from "electron-log";
import path from "path";
import { endPopupBreak } from "./breaks";
import { getSettings } from "./store";

let settingsWindow: BrowserWindow | null = null;
let soundsWindow: BrowserWindow | null = null;
let breakWindows: BrowserWindow[] = [];
const breakWindowDisplays = new Map<number, Display>();

// The display a break window was created for. Use this rather than looking it
// up from window bounds, which can be wrong on mixed-DPI multi-monitor setups.
export function getBreakWindowDisplay(win: BrowserWindow): Display | undefined {
  return breakWindowDisplays.get(win.id);
}

const getBrowserWindowUrl = (
  page: "settings" | "sounds" | "break",
  windowId?: number,
): string => {
  const windowParam = windowId !== undefined ? `&windowId=${windowId}` : "";
  if (process.env.NODE_ENV === "development") {
    return `http://localhost:1212/?page=${page}${windowParam}`;
  } else {
    return `file://${path.join(
      __dirname,
      "../../../dist/renderer/index.html",
    )}?page=${page}${windowParam}`;
  }
};

export function getWindows(): BrowserWindow[] {
  const windows = [];
  if (settingsWindow !== null) {
    windows.push(settingsWindow);
  }
  if (soundsWindow !== null) {
    windows.push(soundsWindow);
  }
  windows.push(...breakWindows);
  return windows;
}

export function createSettingsWindow(): void {
  if (settingsWindow) {
    settingsWindow.show();
    return;
  }

  settingsWindow = new BrowserWindow({
    title: "BreakTimer — Settings",
    show: false,
    width: 580,
    minWidth: 580,
    height: 625 + (process.platform === "win32" ? 40 : 0),
    minHeight: 625 + (process.platform === "win32" ? 40 : 0),
    autoHideMenuBar: true,
    icon:
      process.env.NODE_ENV === "development"
        ? path.join(__dirname, "../../../resources/tray/icon.png")
        : path.join(process.resourcesPath, "app/resources/tray/icon.png"),
    webPreferences: {
      devTools: true,
      preload: path.join(__dirname, "../../renderer/preload.js"),
    },
  });

  settingsWindow.loadURL(getBrowserWindowUrl("settings"));

  // Force enable devtools keyboard shortcuts
  settingsWindow.webContents.on("before-input-event", (event, input) => {
    if (
      input.key === "F12" ||
      (input.control && input.shift && input.key === "I")
    ) {
      settingsWindow?.webContents.toggleDevTools();
    }
  });

  settingsWindow.on("ready-to-show", () => {
    if (!settingsWindow) {
      throw new Error('"settingsWindow" is not defined');
    }
    settingsWindow.show();
    settingsWindow.focus();
  });

  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
}

export function createSoundsWindow(): void {
  soundsWindow = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: {
      devTools: false,
      preload: path.join(__dirname, "../../renderer/preload.js"),
    },
  });

  soundsWindow.loadURL(getBrowserWindowUrl("sounds"));
}

function overlaps(a: Rectangle, b: Rectangle): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

// Some setups (mirrored screens, virtual/ghost displays, mixed DPI) report
// displays whose bounds overlap. Keep only one display per screen area,
// preferring the primary display, so break windows aren't duplicated.
function getDistinctDisplays(): Display[] {
  const primaryId = screen.getPrimaryDisplay().id;
  const sorted = [...screen.getAllDisplays()].sort(
    (a, b) => Number(b.id === primaryId) - Number(a.id === primaryId),
  );
  const kept: Display[] = [];
  for (const display of sorted) {
    if (!kept.some((k) => overlaps(k.bounds, display.bounds))) {
      kept.push(display);
    }
  }
  return kept;
}

export function createBreakWindows(): void {
  const settings = getSettings();

  let buttonCount = 1;
  if (settings.postponeBreakEnabled) buttonCount++;
  if (settings.skipBreakEnabled) buttonCount++;

  const notificationWidth =
    450 + (buttonCount - 1) * 50 + (buttonCount === 3 ? 20 : 0);

  const displays = getDistinctDisplays();
  // Only show the notification on the display the user is working on. The
  // other displays' windows stay hidden until the break itself starts.
  const activeDisplayId = screen.getDisplayNearestPoint(
    screen.getCursorScreenPoint(),
  ).id;
  breakWindowDisplays.clear();
  for (let windowIndex = 0; windowIndex < displays.length; windowIndex++) {
    const display = displays[windowIndex];
    const notificationHeight = 80;
    const notificationBounds = {
      x: Math.round(
        display.bounds.x + display.bounds.width / 2 - notificationWidth / 2,
      ),
      y: display.bounds.y + 50,
      width: notificationWidth,
      height: notificationHeight,
    };
    const breakWindow = new BrowserWindow({
      show: false,
      autoHideMenuBar: true,
      frame: false,
      ...notificationBounds,
      resizable: false,
      focusable: false,
      transparent: true,
      hasShadow: false,
      webPreferences: {
        devTools: true,
        // Hidden windows on other displays must keep their timers in sync.
        backgroundThrottling: false,
        preload: path.join(__dirname, "../../renderer/preload.js"),
      },
    });

    breakWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    breakWindow.setAlwaysOnTop(true);
    breakWindow.setFullScreenable(false);
    breakWindow.moveTop();

    if (process.platform === "darwin") {
      // setVisibleOnAllWorkspaces seems to have a bug that causes the dock to
      // unhide when called.
      app.dock?.hide();
    }

    breakWindow.loadURL(getBrowserWindowUrl("break", windowIndex));

    breakWindow.on("ready-to-show", () => {
      if (!breakWindow) {
        throw new Error('"breakWindow" is not defined');
      }

      // Show as inactive to avoid stealing focus
      if (display.id === activeDisplayId) {
        // Re-apply bounds: on mixed-DPI setups the initial position can be off.
        breakWindow.setBounds(notificationBounds);
        breakWindow.showInactive();
      }
    });

    breakWindow.on("closed", () => {
      if (process.platform === "darwin") {
        // Ensure that focus is returned to the previous app when break windows
        // close.
        app.hide();
      }

      for (const win of breakWindows) {
        if (!win.isDestroyed()) {
          try {
            win.close();
          } catch (err) {
            log.warn(err);
          }
        }
      }
      breakWindows = [];
      breakWindowDisplays.clear();
      endPopupBreak();
    });

    breakWindowDisplays.set(breakWindow.id, display);
    breakWindows.push(breakWindow);
  }
}

export function closeBreakWindows(): void {
  const firstWin = breakWindows[0];
  if (!firstWin) return;
  if (!firstWin.closable) return;

  // The window's `.close` cleanup function will do everything else we need
  firstWin.close();
}
