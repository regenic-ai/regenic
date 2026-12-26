import { contextBridge, ipcRenderer } from "electron";

type Theme = { mode: "light" | "dark"; locale: string; font_scale: number };

const listeners = new Set<(theme: Theme) => void>();

function themeFromLocation(): Theme {
  const params = new URLSearchParams(
    (globalThis as { location?: { search: string } }).location?.search ?? "",
  );
  return {
    mode: params.get("theme") === "dark" ? "dark" : "light",
    locale: params.get("locale") === "en" ? "en" : "zh",
    font_scale: 1,
  };
}

let currentTheme = themeFromLocation();

ipcRenderer.on("regenic:theme", (_event, theme: Theme) => {
  currentTheme = theme;
  for (const listener of listeners) listener(theme);
});

contextBridge.exposeInMainWorld("regenic", {
  openRecord(input: { target: "message" | "thread" | "run"; record_id: string; thread_id?: string; at?: string }) {
    ipcRenderer.send("regenic:extension-open-record", input);
  },
  rememberOutgoing(entries: Array<{ client_id: string; text: string; conversation_id?: string; executor_id?: string; schedule_ref?: string }>): Promise<void> {
    return ipcRenderer.invoke("regenic:extension-remember-outgoing", entries);
  },
  theme(): Theme {
    return currentTheme;
  },
  onThemeChange(listener: (theme: Theme) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
});
