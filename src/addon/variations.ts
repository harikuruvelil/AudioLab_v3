import type { ListeningAddon } from "./addon";
import type { StemController } from "./stems/controller";
import { gridAt } from "./timeline";
import { uuid } from "./ids";

export const VARIATIONS_KEY = "variations_enabled";

/**
 * Optional, OFF by default. In stem mode, at the start of a section the app
 * may apply a small change (a few dB on one stem) for that section only.
 * Every variation is recorded in the state snapshot and as start/end events.
 */
export class Variations {
  enabled = false;
  probability = 0.2;
  maxDb = 2;
  private lastSection: number | null = null;
  private active: { id: string; section: number; stem: string } | null = null;
  constructor(
    private addon: ListeningAddon,
    private stems: StemController,
    private random = Math.random,
  ) {
    addon.variationTick = () => this.tick();
  }
  async init() {
    this.enabled = (await this.addon.store.get<boolean>(VARIATIONS_KEY)) === true;
  }
  async setEnabled(enabled: boolean) {
    this.enabled = enabled;
    await this.addon.store.set(VARIATIONS_KEY, enabled);
    if (!enabled) this.end();
  }
  tick() {
    const state = this.stems.getState();
    if (!this.enabled || !this.stems.active || !state || this.addon.getView().mode !== "stems") {
      this.end();
      return;
    }
    const position = this.addon.engine.getPosition();
    const grid = gridAt(this.addon.currentAnalysis(), position);
    if (grid.section_index === null || grid.section_index === this.lastSection) return;
    this.lastSection = grid.section_index;
    this.end();
    if (this.random() >= this.probability) return;
    const stem = state.names[Math.floor(this.random() * state.names.length)];
    const db = Math.round((this.random() * 2 - 1) * this.maxDb * 2) / 2 || this.maxDb;
    this.active = { id: uuid(), section: grid.section_index, stem };
    this.stems.setOffsets({ [stem]: db });
    this.addon.setVariation({
      variation_id: this.active.id,
      kind: "stem_gain",
      stem,
      db,
      section_index: grid.section_index,
      section_label: grid.section_label,
    });
  }
  end() {
    if (!this.active) return;
    this.active = null;
    this.stems.setOffsets({});
    this.addon.setVariation(null);
  }
}
