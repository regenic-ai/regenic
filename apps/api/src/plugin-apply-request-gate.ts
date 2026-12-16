import { Injectable } from "@nestjs/common";

@Injectable()
export class PluginApplyRequestGate {
  private holdingWrites = false;
  private writes = 0;
  private applyResponses = 0;

  get hasApplyResponses(): boolean {
    return this.applyResponses > 0;
  }

  beginWrite(apply: boolean): (() => void) | null {
    if (this.holdingWrites && !apply) return null;
    if (apply) this.applyResponses++;
    else this.writes++;

    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      if (apply) this.applyResponses--;
      else this.writes--;
    };
  }

  holdWrites(): void {
    this.holdingWrites = true;
  }

  releaseWrites(): void {
    this.holdingWrites = false;
  }

  async drainWrites(deadline: number): Promise<void> {
    while (this.writes > 0) {
      if (Date.now() > deadline) throw new Error("Requests are still running. Apply changes later.");
      await new Promise((done) => setTimeout(done, 50));
    }
  }
}
