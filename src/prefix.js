import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PREFIX = '!';
export const DEFAULT_PREFIX_FILE =
  process.env.PREFIX_STORE_PATH ||
  fileURLToPath(new URL('../.data/prefixes.json', import.meta.url));

export function validatePrefix(prefix) {
  if (typeof prefix !== 'string') throw new TypeError('Prefix must be a string.');
  const characters = [...prefix];
  if (
    characters.length < 1 ||
    characters.length > 5 ||
    /[\p{White_Space}\p{C}]/u.test(prefix)
  ) {
    throw new TypeError('Prefix must be 1–5 non-whitespace characters.');
  }
  return prefix;
}

export class PrefixStore {
  #file;
  #prefixes = new Map();
  #loadPromise;
  #writes = Promise.resolve();

  constructor({ file = DEFAULT_PREFIX_FILE } = {}) {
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
    return this.#prefixes.get(validGuildId(guildId)) || DEFAULT_PREFIX;
  }

  async set(guildId, prefix) {
    await this.load();
    this.#prefixes.set(validGuildId(guildId), validatePrefix(prefix));
    await this.#save();
    return prefix;
  }

  async reset(guildId) {
    await this.load();
    const removed = this.#prefixes.delete(validGuildId(guildId));
    if (removed) await this.#save();
    return DEFAULT_PREFIX;
  }

  async #read() {
    let data;
    try {
      data = JSON.parse(await readFile(this.#file, 'utf8'));
      if (!data || Array.isArray(data) || typeof data !== 'object') {
        throw new SyntaxError('Invalid prefix store.');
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

    for (const [guildId, prefix] of Object.entries(data)) {
      try {
        this.#prefixes.set(validGuildId(guildId), validatePrefix(prefix));
      } catch {}
    }
  }

  #save() {
    const write = async () => {
      await mkdir(dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      try {
        const data = Object.fromEntries(
          [...this.#prefixes.entries()].sort(([left], [right]) =>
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

function validGuildId(guildId) {
  if (typeof guildId !== 'string' || !guildId) {
    throw new TypeError('Guild ID must be a non-empty string.');
  }
  return guildId;
}
