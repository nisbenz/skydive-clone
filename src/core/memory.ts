import fs from "node:fs";
import path from "node:path";

export interface MemoryTurn {
  timestamp: number;
  goal: string;
  summary: string;
  actionsCount: number;
}

/**
 * Privacy-respecting local text-only memory store.
 * Stores concise task transcripts (never screenshots or raw audio).
 */
export class LocalMemoryStore {
  private turns: MemoryTurn[] = [];
  private facts: string[] = [];

  constructor(private filePath: string, private persistEnabled = true) {
    if (this.persistEnabled) {
      this.load();
    }
  }

  setPersistEnabled(enabled: boolean): void {
    this.persistEnabled = enabled;
  }

  recordTurn(turn: MemoryTurn): void {
    this.turns.push(turn);
    if (this.turns.length > 50) {
      this.turns = this.turns.slice(-50);
    }
    this.save();
  }

  addFact(fact: string): void {
    const clean = fact.trim();
    if (!clean || this.facts.includes(clean)) return;
    this.facts.push(clean);
    if (this.facts.length > 40) {
      this.facts = this.facts.slice(-40);
    }
    this.save();
  }

  getContextSnippet(maxTurns = 5): string {
    const lines: string[] = [];
    if (this.facts.length > 0) {
      lines.push("User preferences & facts:");
      for (const f of this.facts.slice(-10)) {
        lines.push(`- ${f}`);
      }
    }
    const recent = this.turns.slice(-maxTurns);
    if (recent.length > 0) {
      lines.push("Recent session tasks:");
      for (const t of recent) {
        lines.push(`- Goal: ${t.goal} -> ${t.summary}`);
      }
    }
    return lines.join("\n");
  }

  getRecentTurns(limit = 20): MemoryTurn[] {
    return this.turns.slice(-limit);
  }

  clear(): void {
    this.turns = [];
    this.facts = [];
    try {
      if (fs.existsSync(this.filePath)) fs.unlinkSync(this.filePath);
    } catch {
      // ignore
    }
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const data = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as {
        turns?: MemoryTurn[];
        facts?: string[];
      };
      this.turns = Array.isArray(data.turns) ? data.turns : [];
      this.facts = Array.isArray(data.facts) ? data.facts : [];
    } catch {
      // ignore corrupt memory file
    }
  }

  private save(): void {
    if (!this.persistEnabled) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(
        this.filePath,
        JSON.stringify({ turns: this.turns, facts: this.facts }, null, 2),
        "utf8"
      );
    } catch {
      // ignore write error
    }
  }
}
