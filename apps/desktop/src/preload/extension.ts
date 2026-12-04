import { contextBridge, ipcRenderer } from "electron";

type Theme = { mode: "light" | "dark"; locale: string; font_scale: number };

const listeners = new Set<(theme: Theme) => void>();

ipcRenderer.on("regenic:theme", (_event, theme: Theme) => {
  for (const listener of listeners) listener(theme);
});

contextBridge.exposeInMainWorld("regenic", {
  openRecord(input: { target: "message" | "thread" | "run"; record_id: string; thread_id?: string; at?: string }) {
    ipcRenderer.send("regenic:extension-open-record", input);
  },
  theme(): Theme {
    const params = new URLSearchParams(
      (globalThis as { location?: { search: string } }).location?.search ?? "",
    );
    const mode = params.get("theme") === "dark" ? "dark" : "light";
    return { mode, locale: "zh", font_scale: 1 };
  },
  onThemeChange(listener: (theme: Theme) => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
});
