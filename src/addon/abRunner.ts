import type { ListeningAddon } from "./addon";
import type { StemController } from "./stems/controller";
import { makeEnhancement, pickMoment, type Enhancement, type Moment } from "./ab";
import { uuid } from "./ids";
import { songToWall } from "./timeline";

export interface AbTrial {
  id: string;
  moment: Moment;
  enhancement: Enhancement;
  enhancedSlot: "A" | "B";
  phase: "ready" | "playing_A" | "gap" | "playing_B" | "await_pick" | "done";
}

/** Blind A/B: same clip twice in random order, original vs enhanced. */
export class AbRunner {
  trial: AbTrial | null = null;
  private timers: number[] = [];
  private listeners = new Set<(trial: AbTrial | null) => void>();
  constructor(
    private addon: ListeningAddon,
    private stems: StemController,
    private random = Math.random,
  ) {}
  subscribe(listener: (trial: AbTrial | null) => void) {
    this.listeners.add(listener);
    listener(this.trial);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async prepare(): Promise<string | null> {
    const engine = this.addon.engine;
    const state = engine.getSnapshot();
    if (!state.isReady || !state.trackId) return "Play a song first.";
    if (!this.stems.active) {
      const error = await this.stems.enter();
      if (error) return error;
    }
    const analysis = this.addon.currentAnalysis();
    const records = await this.addon.store.allRecords();
    const moment = pickMoment(records, state.trackId, state.duration, analysis);
    if (!moment) return "No moment yet. Tap “This hits”, replay or loop a part first.";
    const enhancement = makeEnhancement(records, this.stems.getState()?.names ?? [], analysis, moment, this.random);
    this.trial = {
      id: uuid(),
      moment,
      enhancement,
      enhancedSlot: this.random() < 0.5 ? "A" : "B",
      phase: "ready",
    };
    this.addon.setAbTrial(this.trial.id);
    this.addon.setMode("ab_test");
    this.addon.logAb("ab_present", {
      trial_id: this.trial.id,
      moment,
      enhanced_slot: this.trial.enhancedSlot,
      slot_a: this.trial.enhancedSlot === "A" ? enhancement : "original",
      slot_b: this.trial.enhancedSlot === "B" ? enhancement : "original",
    });
    this.notify();
    return null;
  }
  /** Play A, short gap, then B. `only` replays one slot. */
  play(only?: "A" | "B") {
    const trial = this.trial;
    if (!trial) return;
    this.clearTimers();
    const engine = this.addon.engine;
    const clipMs = songToWall(trial.moment.end - trial.moment.start, engine.getSnapshot().rate) * 1000;
    const slots: ("A" | "B")[] = only ? [only] : ["A", "B"];
    let delay = 0;
    slots.forEach((slot, index) => {
      this.at(delay, () => {
        const enhanced = slot === trial.enhancedSlot;
        this.stems.setOffsets(enhanced ? trial.enhancement.offsets_db : {}, enhanced ? trial.enhancement.trim_db : 0);
        engine.pause();
        this.addon.seekQuietly(trial.moment.start, "ab");
        trial.phase = slot === "A" ? "playing_A" : "playing_B";
        this.addon.logAb("ab_play", { trial_id: trial.id, slot, enhanced });
        this.notify();
        void engine.play();
      });
      delay += clipMs;
      this.at(delay, () => {
        engine.pause();
        trial.phase = index === slots.length - 1 ? "await_pick" : "gap";
        this.notify();
      });
      delay += 700;
    });
  }
  pick(choice: "A" | "B" | "none") {
    const trial = this.trial;
    if (!trial) return;
    this.clearTimers();
    this.addon.engine.pause();
    this.stems.setOffsets({});
    this.addon.logAb("ab_pick", {
      trial_id: trial.id,
      choice,
      picked: choice === "none" ? "no_difference" : choice === trial.enhancedSlot ? "enhanced" : "original",
      enhanced_slot: trial.enhancedSlot,
      enhancement: trial.enhancement,
    });
    trial.phase = "done";
    this.notify();
  }
  close() {
    this.clearTimers();
    if (this.trial && this.trial.phase !== "done") this.addon.engine.pause();
    this.stems.setOffsets({});
    this.trial = null;
    this.addon.setAbTrial(null);
    if (this.addon.getView().mode === "ab_test") this.addon.setMode(this.stems.active ? "stems" : "normal");
    if (this.stems.active && this.stems.atDefault()) void this.stems.exit();
    this.notify();
  }
  private at(ms: number, fn: () => void) {
    this.timers.push(window.setTimeout(fn, ms));
  }
  private clearTimers() {
    this.timers.forEach((t) => clearTimeout(t));
    this.timers = [];
  }
  private notify() {
    const snapshot = this.trial ? { ...this.trial } : null;
    this.listeners.forEach((l) => l(snapshot));
  }
}
