import { existsSync } from "node:fs";
import { join } from "node:path";
import { protocol, session, shell, WebContentsView, type BrowserWindow } from "electron";
import {
  EXTENSION_SCHEME,
  extensionBrowserLink,
  extensionOriginAllowed,
  extensionSchemeOriginAllowed,
} from "./extension-protocol";

export interface ExtensionPageTheme {
  mode: "light" | "dark";
  locale: "en" | "zh";
  font_scale: number;
}

/**
 * Where the page comes from. A loopback page is the app process on this computer.
 * A kernel page is served by the kernel page proxy; `forward` answers every request
 * the partition makes on the app scheme.
 */
export type ExtensionPageSource =
  | { kind: "loopback"; port: number; pageSecret: string }
  | { kind: "kernel"; id: string; forward: (request: Request) => Promise<Response> };

/** Must run before the app is ready; Chromium reads scheme privileges once. */
export function registerExtensionScheme(): void {
  protocol.registerSchemesAsPrivileged([{
    scheme: EXTENSION_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  }]);
}

/**
 * The extension's mounted page. The request hook is installed once for the
 * partition. The web view exists only while the page is on screen, and leaving
 * closes that page process.
 */
export class ExtensionPage {
  private view: WebContentsView | null = null;
  private hookInstalled = false;

  constructor(
    private readonly partition: string,
    private readonly source: ExtensionPageSource,
  ) {}

  async show(window: BrowserWindow, url: string, theme: ExtensionPageTheme): Promise<void> {
    this.installHook();
    const view = this.ensureView(window);
    const target = new URL(url);
    target.searchParams.set("theme", theme.mode);
    target.searchParams.set("locale", theme.locale);
    try {
      await view.webContents.loadURL(target.toString());
    } catch (error) {
      if (this.view !== view || view.webContents.isDestroyed()) return;
      throw error;
    }
    if (this.view !== view || view.webContents.isDestroyed()) return;
    this.publishTheme(theme);
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }): void {
    this.view?.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
  }

  publishTheme(theme: ExtensionPageTheme): void {
    const contents = this.view?.webContents;
    if (!contents || contents.isDestroyed()) return;
    contents.send("regenic:theme", theme);
  }

  /** Take the page off screen and close its renderer. The request hook stays. */
  unmount(window: BrowserWindow | null): void {
    const view = this.view;
    if (!view) return;
    this.view = null;
    try {
      if (window && !view.webContents.isDestroyed()) window.contentView.removeChildView(view);
    } finally {
      if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false });
    }
  }

  matches(contents: { id: number }): boolean {
    return this.view?.webContents.id === contents.id;
  }

  /** Drop the page and the partition's request hook. Used when the extension stops. */
  dispose(window: BrowserWindow | null): void {
    this.unmount(window);
    this.removeHook();
  }

  private allowed(url: string): boolean {
    return this.source.kind === "loopback"
      ? extensionOriginAllowed(this.source.port, url)
      : extensionSchemeOriginAllowed(this.source.id, url);
  }

  private ensureView(window: BrowserWindow): WebContentsView {
    if (this.view && !this.view.webContents.isDestroyed()) return this.view;
    const view = new WebContentsView({
      webPreferences: {
        preload: extensionPreload(),
        partition: this.partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    view.setBackgroundColor("#f6f7f9");
    view.webContents.setWindowOpenHandler(({ url }) => {
      if (extensionBrowserLink(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    view.webContents.on("will-navigate", (event, url) => {
      if (!this.allowed(url)) event.preventDefault();
    });
    view.webContents.on("will-redirect", (event, url) => {
      if (!this.allowed(url)) event.preventDefault();
    });
    window.contentView.addChildView(view);
    this.view = view;
    return view;
  }

  private installHook(): void {
    if (this.hookInstalled) return;
    this.hookInstalled = true;
    const target = session.fromPartition(this.partition);
    const source = this.source;
    if (source.kind === "kernel") {
      if (target.protocol.isProtocolHandled(EXTENSION_SCHEME)) target.protocol.unhandle(EXTENSION_SCHEME);
      target.protocol.handle(EXTENSION_SCHEME, (request) => source.forward(request));
      return;
    }
    target.webRequest.onBeforeSendHeaders(
      { urls: [`http://127.0.0.1:${source.port}/*`] },
      (details, callback) => {
        const requestHeaders = { ...details.requestHeaders };
        for (const key of Object.keys(requestHeaders)) {
          const lower = key.toLowerCase();
          if (lower === "x-regenic-plugin-token" || lower === "x-regenic-personal-key") {
            delete requestHeaders[key];
          }
        }
        requestHeaders["X-Regenic-Page-Secret"] = source.pageSecret;
        callback({ requestHeaders });
      },
    );
  }

  private removeHook(): void {
    if (!this.hookInstalled) return;
    this.hookInstalled = false;
    const target = session.fromPartition(this.partition);
    if (this.source.kind === "kernel") {
      if (target.protocol.isProtocolHandled(EXTENSION_SCHEME)) target.protocol.unhandle(EXTENSION_SCHEME);
      return;
    }
    target.webRequest.onBeforeSendHeaders(
      { urls: [`http://127.0.0.1:${this.source.port}/*`] },
      null,
    );
  }
}

function extensionPreload(): string {
  return [".cjs", ".js", ".mjs"]
    .map((suffix) => join(__dirname, `../preload/extension${suffix}`))
    .find((path) => existsSync(path))
    ?? join(__dirname, "../preload/extension.cjs");
}
