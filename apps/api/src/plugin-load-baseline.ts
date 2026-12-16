import { Injectable } from "@nestjs/common";
import type { PluginEntry } from "@regenic/plugin-manager";
import { pluginSnapshot, type PluginSnapshot } from "./plugin-apply-journal";

@Injectable()
export class PluginLoadBaseline {
  private loaded: PluginSnapshot = {};

  get snapshot(): PluginSnapshot {
    return this.loaded;
  }

  replace(snapshot: PluginSnapshot): void {
    this.loaded = snapshot;
  }

  /** Hot registrations update only their own entry in the boot baseline. */
  noteHotApplied(id: string, entry: PluginEntry): void {
    const loaded = { ...this.loaded };
    delete loaded[id];
    this.loaded = { ...loaded, ...pluginSnapshot({ [id]: entry }) };
  }
}
