import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export class OpportunityStore {
  constructor(filePath) { this.filePath = filePath; this.queue = Promise.resolve(); }
  async init() {
    await mkdir(dirname(this.filePath), { recursive: true });
    try { await readFile(this.filePath, "utf8"); }
    catch { await this.#atomicWrite([]); }
  }
  async list() {
    const data = JSON.parse(await readFile(this.filePath, "utf8"));
    if (!Array.isArray(data)) throw new Error("Opportunity store is corrupt");
    return data;
  }
  async get(id) { return (await this.list()).find(item => item.id === id) ?? null; }
  async upsert(item) {
    const operation = async () => {
      const items = await this.list();
      const index = items.findIndex(x => x.id === item.id);
      if (index >= 0) items[index] = { ...items[index], ...item, updatedAt: new Date().toISOString() };
      else items.push({ ...item, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
      await this.#atomicWrite(items);
      return items.find(x => x.id === item.id);
    };
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }
  async remove(id) {
    const operation = async () => {
      const items = await this.list();
      const next = items.filter(x => x.id !== id);
      await this.#atomicWrite(next);
      return next.length !== items.length;
    };
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }
  async #atomicWrite(value) {
    const temp = `${this.filePath}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, this.filePath);
  }
}