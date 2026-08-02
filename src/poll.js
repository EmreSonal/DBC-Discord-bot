import { PermissionFlagsBits } from 'discord.js';

export const MAX_POLL_OPTIONS = 10;
export const DEFAULT_POLL_DURATION_HOURS = 24;
export const MAX_POLL_DURATION_HOURS = 32 * 24;

export class PollError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PollError';
  }
}

const pollText = (value, label, maxLength) => {
  const text = String(value ?? '').trim();
  if (!text) throw new PollError(`${label} is required.`);
  if ([...text].length > maxLength) {
    throw new PollError(`${label} must be ${maxLength} characters or fewer.`);
  }
  return text;
};

export function buildPollData(options) {
  const question = pollText(options.getString('question', true), 'Poll question', 300);
  const answers = [];

  for (let index = 1; index <= MAX_POLL_OPTIONS; index += 1) {
    const value = options.getString(`option-${index}`, index <= 2);
    if (value == null) {
      if (index <= 2) throw new PollError('At least two poll options are required.');
      continue;
    }
    answers.push({
      text: pollText(value, `Poll option ${index}`, 55),
    });
  }

  const uniqueAnswers = new Set(answers.map(({ text }) => text.toLowerCase()));
  if (uniqueAnswers.size !== answers.length) {
    throw new PollError('Every poll option must be different.');
  }

  const duration = options.getInteger('duration') ?? DEFAULT_POLL_DURATION_HOURS;
  if (
    !Number.isInteger(duration) ||
    duration < 1 ||
    duration > MAX_POLL_DURATION_HOURS
  ) {
    throw new PollError('Poll duration must be between 1 hour and 32 days.');
  }

  return {
    question: { text: question },
    answers,
    duration,
    allowMultiselect: options.getBoolean('multiple') ?? false,
  };
}

export async function handlePollInteraction(interaction) {
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.SendPolls)) {
    throw new PollError('You need Send Polls permission in this channel.');
  }
  if (!interaction.appPermissions?.has(PermissionFlagsBits.SendPolls)) {
    throw new PollError('I need Send Polls permission in this channel.');
  }

  await interaction.reply({
    poll: buildPollData(interaction.options),
  });
}
