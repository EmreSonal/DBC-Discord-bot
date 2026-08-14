import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_LLM_CONFIG_ROOT =
  process.env.LLM_CONFIG_ROOT ||
  fileURLToPath(new URL('../.data/llm', import.meta.url));

function validateId(value, name) {
  if (typeof value !== 'string' || !value) {
    throw new TypeError(`${name} must be a non-empty string.`);
  }
  return value;
}

// Per-guild LLM runtime configuration (persisted model slug). Runtime model
// resolution order: persisted model -> LLM_MODEL env -> default model.
export class LlmConfigStore {
  #root;
  #writes = new Map();

  constructor({ rootDir = DEFAULT_LLM_CONFIG_ROOT } = {}) {
    this.#root = rootDir;
  }

  get root() {
    return this.#root;
  }

  async load() {
    await mkdir(this.#root, { recursive: true });
    return this;
  }

  #file(guildId) {
    return join(this.#root, validateId(guildId, 'Guild'), 'config.json');
  }

  async get(guildId) {
    let data;
    try {
      data = JSON.parse(await readFile(this.#file(guildId), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    return data && typeof data === 'object' && !Array.isArray(data)
      ? { model: typeof data.model === 'string' ? data.model : null }
      : null;
  }

  async getModel(guildId) {
    const config = await this.get(guildId);
    return config?.model || null;
  }

  async setModel(guildId, slug) {
    const model = validateId(slug, 'Model slug');
    return this.#queue(guildId, async () => {
      const file = this.#file(guildId);
      const current = await this.get(guildId);
      const data = { model };
      await mkdir(dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        await rename(temporary, file);
      } finally {
        await unlink(temporary).catch(() => {});
      }
      return { previous: current?.model || null, model };
    });
  }

  #queue(guildId, write) {
    const previous = this.#writes.get(guildId) || Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    this.#writes.set(guildId, next);
    return next;
  }
}
