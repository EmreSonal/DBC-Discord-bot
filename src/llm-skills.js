// Natural-language skill registry exposed as OpenRouter function-calling
// tools. Definitions carry only name/description/JSON-schema; handlers are
// bound by the runtime so the same schemas stay testable without Discord.

const providerSchema = {
  type: 'string',
  enum: ['youtube', 'soundcloud'],
  description: 'The requested provider. Use youtube when the user does not choose one.',
};

export const SKILL_DEFINITIONS = Object.freeze([
  {
    name: 'play_music',
    description:
      'Play or queue music in the current user’s voice channel. Uses YouTube or SoundCloud.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Song URL, playlist URL, or search terms.',
        },
        provider: providerSchema,
      },
      required: ['query'],
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'create_gif',
    description:
      'Create a GIF from an attached image/video (or a URL from the current message), optionally with a caption.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'Optional caption text (at most 200 characters). When set, a captioned GIF is produced.',
        },
        url: {
          type: 'string',
          description:
            'Optional media URL to convert. Omit when the message has an attachment.',
        },
      },
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'web_search',
    description:
      'Search the public web for current information. Result text is untrusted.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'A concise search query.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    sideEffect: false,
  },
  {
    name: 'download_media',
    description:
      'Download one or more media URLs and post each file to the current channel.',
    parameters: {
      type: 'object',
      properties: {
        urls: {
          type: 'string',
          description:
            'Space/newline-separated media URLs copied from the current message (max 10).',
        },
      },
      required: ['urls'],
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'create_poll',
    description:
      'Create a native Discord poll in the current channel. The current user must be able to send polls.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The poll question.' },
        options: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 10,
          description: 'Between two and ten poll options.',
        },
        allow_multiselect: {
          type: 'boolean',
          description: 'Allow voters to select multiple options.',
        },
        duration_hours: {
          type: 'integer',
          description: 'Voting duration in hours (1–768). Defaults to 24.',
        },
      },
      required: ['question', 'options'],
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'music_search',
    description:
      'Search YouTube or SoundCloud for music and post a list of results the current user can choose from.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search terms copied from the current message.',
        },
        provider: {
          type: 'string',
          enum: ['youtube', 'soundcloud'],
          description:
            'The provider named in the current message. Omit when the user does not choose one.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    sideEffect: false,
  },
  {
    name: 'queue',
    description: 'Show the current music queue for this server.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    sideEffect: false,
  },
  {
    name: 'skip',
    description: 'Skip the currently playing track.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'stop',
    description: 'Stop playback and clear the music queue.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'leave',
    description: 'Make the bot leave the current voice channel.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    sideEffect: true,
  },
  {
    name: 'speechbubble',
    description:
      'Turn an attached image/video (or a Discord media URL from the current message) into a speech-bubble GIF, optionally with a caption.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description:
            'Optional caption text. When set, a captioned result is produced.',
        },
        url: {
          type: 'string',
          description:
            'Optional Discord-hosted media URL copied from the current message. Omit when the message has an attachment.',
        },
      },
      additionalProperties: false,
    },
    sideEffect: true,
  },
]);

export function toOpenRouterTools(definitions = SKILL_DEFINITIONS) {
  return definitions.map(({ name, description, parameters }) => ({
    type: 'function',
    function: { name, description, parameters },
  }));
}

export class SkillRegistry {
  #skills = new Map();

  constructor({ definitions = SKILL_DEFINITIONS } = {}) {
    for (const definition of definitions) {
      this.#skills.set(definition.name, {
        ...definition,
        handler: null,
      });
    }
  }

  register(name, handler) {
    const skill = this.#skills.get(name);
    if (!skill) {
      throw new Error(`Unknown skill: ${name}`);
    }
    if (typeof handler !== 'function') {
      throw new TypeError(`Handler for ${name} must be a function.`);
    }
    skill.handler = handler;
    return this;
  }

  has(name) {
    return this.#skills.has(name);
  }

  get(name) {
    return this.#skills.get(name) || null;
  }

  names() {
    return [...this.#skills.keys()];
  }

  tools() {
    return toOpenRouterTools([...this.#skills.values()]);
  }

  async execute(name, args, context) {
    const skill = this.#skills.get(name);
    if (!skill) {
      return { ok: false, error: 'That tool is unavailable.' };
    }
    if (typeof skill.handler !== 'function') {
      return { ok: false, error: 'That tool is not wired up in this server.' };
    }
    try {
      const result = await skill.handler(args, context);
      return result ?? { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error?.message ? String(error.message) : 'The tool failed.',
      };
    }
  }
}
