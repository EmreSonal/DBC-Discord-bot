import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_AI_CHANNEL_FILE =
  process.env.AI_CHANNEL_STORE_PATH ||
  fileURLToPath(new URL('../.data/ai-channels.json', import.meta.url));

export function validateGuildId(guildId) {
  return validateId(guildId, 'Guild');
}

export function validateChannelId(channelId) {
  return validateId(channelId, 'Channel');
}

export class AiChannelStore {
  #channels = new Map();
  #file;
  #loadPromise;
  #writes = Promise.resolve();

  constructor({ file = DEFAULT_AI_CHANNEL_FILE } = {}) {
    this.#file = file;
  }

  get file() {
    return this.#file;
  }

  async load() {
    this.#loadPromise ||= this.#read();
    await this.#loadPromise;
    return this;
  }

  get(guildId) {
    return this.#channels.get(validateGuildId(guildId)) || null;
  }

  entries() {
    return [...this.#channels.entries()];
  }

  async set(guildId, channelId) {
    await this.load();
    const channel = validateChannelId(channelId);
    this.#channels.set(validateGuildId(guildId), channel);
    await this.#save();
    return channel;
  }

  async clear(guildId) {
    await this.load();
    const removed = this.#channels.delete(validateGuildId(guildId));
    if (removed) await this.#save();
    return removed;
  }

  async #read() {
    let data;
    try {
      data = JSON.parse(await readFile(this.#file, 'utf8'));
      if (!data || Array.isArray(data) || typeof data !== 'object') {
        throw new SyntaxError('Invalid AI channel store.');
      }
    } catch (error) {
      if (error.code === 'ENOENT') return;
      if (!(error instanceof SyntaxError)) throw error;
      await mkdir(dirname(this.#file), { recursive: true });
      await rename(
        this.#file,
        `${this.#file}.corrupt-${Date.now()}-${process.pid}`,
      );
      return;
    }

    for (const [guildId, channelId] of Object.entries(data)) {
      try {
        this.#channels.set(
          validateGuildId(guildId),
          validateChannelId(channelId),
        );
      } catch {}
    }
  }

  #save() {
    const write = async () => {
      await mkdir(dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      try {
        const data = Object.fromEntries(
          [...this.#channels.entries()].sort(([left], [right]) =>
            left.localeCompare(right),
          ),
        );
        await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
        await rename(temporary, this.#file);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    };

    this.#writes = this.#writes.catch(() => {}).then(write);
    return this.#writes;
  }
}

function validateId(value, name) {
  if (typeof value !== 'string' || !value) {
    throw new TypeError(`${name} ID must be a non-empty string.`);
  }
  return value;
}
