import { Injectable } from "@nestjs/common";
import { timingSafeEqual } from "node:crypto";

export interface ExtensionRegistration {
  id: string;
  subscribe: string[];
  token: string;
}

@Injectable()
export class ExtensionRegistry {
  private readonly byId = new Map<string, ExtensionRegistration>();
  private readonly byToken = new Map<string, ExtensionRegistration>();

  put(id: string, body: ExtensionRegistration): void {
    const previous = this.byId.get(id);
    if (previous) this.byToken.delete(previous.token);
    const next = { id, subscribe: [...body.subscribe], token: body.token };
    this.byId.set(id, next);
    this.byToken.set(body.token, next);
  }

  delete(id: string): void {
    const current = this.byId.get(id);
    if (!current) return;
    this.byId.delete(id);
    this.byToken.delete(current.token);
  }

  findToken(token: string): ExtensionRegistration | undefined {
    const found = this.byToken.get(token);
    if (!found) return undefined;
    const stored = Buffer.from(found.token);
    const given = Buffer.from(token);
    if (stored.length !== given.length || !timingSafeEqual(stored, given)) return undefined;
    return found;
  }
}
