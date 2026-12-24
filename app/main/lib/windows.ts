import { app, BrowserWindow, screen, Display, Rectangle } from "electron";
import log from "electron-log";
import path from "path";
import { endPopupBreak } from "./breaks";
import { getSettings } from "./store";

let settingsWindow: BrowserWindow | null = null;
let soundsWindow: BrowserWindow | null = null;
let breakWindows: BrowserWindow[] = [];
const breakWindowDisplays = new Map<number, Display>();
const resizedBreakWindows = new WeakSet<BrowserWindow>();

const getBrowserWindowUrl = (
  page: "settings" | "sounds" | "break",
  windowId?: number,
  hideNotification = false,
): string => {
  const windowParam =
    (windowId !== undefined ? `&windowId=${windowId}` : "") +
    (hideNotification ? "&hideNotification=true" : "");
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

// True when the rectangles share at least half of the smaller one's area.
function mostlyOverlaps(a: Rectangle, b: Rectangle): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (width <= 0 || height <= 0) return false;
  const smallerArea = Math.min(a.width * a.height, b.width * b.height);
  return width * height >= smallerArea / 2;
}

// Mirrored, virtual or ghost displays can report the same area as another
// display. Keep only one display per screen area, preferring the primary
// display, so break windows aren't duplicated. Slight overlaps are kept: they
// can be real screens whose bounds were rounded on mixed-DPI setups.
function getDistinctDisplays(): Display[] {
  const primaryId = screen.getPrimaryDisplay().id;
  const sorted = [...screen.getAllDisplays()].sort(
    (a, b) => Number(b.id === primaryId) - Number(a.id === primaryId),
  );
  const kept: Display[] = [];
  for (const display of sorted) {
    if (!kept.some((k) => mostlyOverlaps(k.bounds, display.bounds))) {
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
  log.info(
    `Creating break windows [covering=${displays.map((d) => d.id).join(",")}] [displays=${JSON.stringify(
      screen
        .getAllDisplays()
        .map(({ id, bounds, scaleFactor }) => ({ id, bounds, scaleFactor })),
    )}]`,
  );
  // Only show the notification on the display the user is working on. The
  // other displays get a tiny, fully transparent window until the break starts.
  // Don't create those hidden instead: on Windows, a transparent window that is
  // first shown when the break starts blocks clicks but never draws its content.
  const activeDisplayId = screen.getDisplayNearestPoint(
    screen.getCursorScreenPoint(),
  ).id;
  breakWindowDisplays.clear();
  for (let windowIndex = 0; windowIndex < displays.length; windowIndex++) {
    const display = displays[windowIndex];
    const isActiveDisplay = display.id === activeDisplayId;
    const initialWidth = isActiveDisplay ? notificationWidth : 10;
    const initialHeight = isActiveDisplay ? 80 : 10;
    const notificationBounds = {
      x: Math.round(
        display.bounds.x + display.bounds.width / 2 - initialWidth / 2,
      ),
      y: display.bounds.y + 50,
      width: initialWidth,
      height: initialHeight,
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
        // Windows on other displays must keep their timers in sync.
        backgroundThrottling: false,
        preload: path.join(__dirname, "../../renderer/preload.js"),
      },
    });

    breakWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // "screen-saver" keeps the break above the taskbar and other topmost windows
    breakWindow.setAlwaysOnTop(true, "screen-saver");
    breakWindow.setFullScreenable(false);
    breakWindow.moveTop();

    if (process.platform === "darwin") {
      // setVisibleOnAllWorkspaces seems to have a bug that causes the dock to
      // unhide when called.
      app.dock?.hide();
    }

    breakWindow.loadURL(
      getBrowserWindowUrl("break", windowIndex, !isActiveDisplay),
    );

    breakWindow.on("ready-to-show", () => {
      if (!breakWindow) {
        throw new Error('"breakWindow" is not defined');
      }

      // Show as inactive to avoid stealing focus
      // If the break already started, it has been sized and shown.
      if (!resizedBreakWindows.has(breakWindow)) {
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

export function resizeBreakWindow(window: BrowserWindow): void {
  const { showBackdrop } = getSettings();
  // Prefer the display the window was created for: looking it up from the
  // window's bounds can be wrong on mixed-DPI multi-monitor setups.
  const { bounds } =
    breakWindowDisplays.get(window.id) ??
    screen.getDisplayMatching(window.getBounds());

  const width = showBackdrop ? bounds.width : 500;
  const height = showBackdrop ? bounds.height : 300;
  const target = {
    x: Math.round(bounds.x + (bounds.width - width) / 2),
    y: Math.round(bounds.y + (bounds.height - height) / 2),
    width,
    height,
  };

  resizedBreakWindows.add(window);
  window.setBounds(target);

  // Normally already visible, unless the break started before ready-to-show.
  if (!window.isVisible()) {
    window.showInactive();
  }

  // Re-apply: moving to a display with a different DPI can rescale the window.
  window.setBounds(target);
  window.moveTop();

  log.info(
    `Break window resized [showBackdrop=${showBackdrop}] [target=${JSON.stringify(target)}] [actual=${JSON.stringify(window.getBounds())}] [visible=${window.isVisible()}]`,
  );
}

export function closeBreakWindows(): void {
  const firstWin = breakWindows[0];
  if (!firstWin) return;
  if (!firstWin.closable) return;

  // The window's `.close` cleanup function will do everything else we need
  firstWin.close();
}
