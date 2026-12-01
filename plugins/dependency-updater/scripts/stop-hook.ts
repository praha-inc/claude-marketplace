/**
 * Stop hook that keeps a session from ending before its work is handed on.
 *
 * Both skills of this plugin are long, and run other tools on the way: a package manager,
 * the checks of the project, subagents. A turn tends to end after one of them reports, with
 * actions left unprepared or nothing published, and in CI the end of the turn is the end of
 * the job. So this checks the outcome: when this session started a session of the plugin
 * with plan.ts or fetch-state.ts and left it unfinished, the stop is blocked and Claude is
 * told to go on.
 *
 * Whether a session is unfinished is read from two places:
 * - The transcript, for the `sessionDirectory` that the last run of plan.ts or
 *   fetch-state.ts printed, and for a run of publish.ts after it. Only the output of those
 *   scripts is read, not the rest of the transcript, which holds logs and release notes
 *   that other people wrote.
 * - The session file in that directory. A session is finished when none of its actions is
 *   pending and, where the skill publishes it itself, publish.ts has run. A `fix` session
 *   is unfinished as long as no decision was recorded for it.
 *
 * The hook would rather miss a session that was cut short than push for work that is not
 * wanted, because what it pushes for ends up on GitHub:
 * - A stop that follows a blocked one with no tool use in between goes through: Claude did
 *   not go on, it said why it stopped.
 * - A stop is blocked at most `MAX_BLOCKS` times for one session.
 *
 * Any failure in here lets the stop through: a hook that cannot tell must not hold a session.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { isDirectory, isRecord, PUBLISHED_LINE_PREFIX, readSession, STOP_BLOCKS_FILE_NAME } from './shared.ts';

import type { Session } from './shared.ts';

const MAX_BLOCKS = 3;

const START_SCRIPTS = ['plan.ts', 'fetch-state.ts'];
const PUBLISH_SCRIPT = 'publish.ts';

/**
 * A command that runs one of the scripts with node, as the skills do: `node` is the first
 * word of the command or of one of its parts. A command that only names the file, such as
 * `cat` or `grep`, prints text that is not the script's own, and is not read.
 */
const runs = (command: string, script: string): boolean => {
  return new RegExp(String.raw`(?:^|[;&|(\n])\s*node\s[^|;&\n]*[/\\]${script.replaceAll('.', String.raw`\.`)}`).test(command);
};

/**
 * The `sessionDirectory` property as the scripts print it, with its value as a JSON
 * literal: a string, or `null` when there was nothing to start a session for.
 */
const SESSION_DIRECTORY_PROPERTY = /"sessionDirectory":\s*("(?:[^"\\]|\\.)*"|null)/;

type Block = Record<string, unknown>;

/**
 * The content blocks of the message on one line of the transcript.
 */
const blocksOf = (line: string): Block[] => {
  try {
    const entry: unknown = JSON.parse(line);
    if (!isRecord(entry) || !isRecord(entry['message'])) {
      return [];
    }
    const content = entry['message']['content'];
    return Array.isArray(content) ? content.filter((block) => isRecord(block)) : [];
  } catch {
    // A line that is not JSON, such as one that is still being written, holds nothing to read.
    return [];
  }
};

/**
 * The text of a tool result, which is a string or a list of text blocks.
 */
const textOf = (content: unknown): string => {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) => (isRecord(part) && typeof part['text'] === 'string' ? part['text'] : ''))
    .join('\n');
};

/**
 * The directory in the output of plan.ts or fetch-state.ts: `null` when it started no
 * session, and `undefined` when the output is not that of a run that succeeded.
 */
const parseSessionDirectory = (output: string): string | null | undefined => {
  const literal = SESSION_DIRECTORY_PROPERTY.exec(output)?.[1];
  if (literal === undefined) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(literal);
    return typeof value === 'string' || value === null ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Whether publish.ts published, and did not only say what it would do. */
const isPublished = (output: string): boolean => {
  return output.split('\n').some((line) => line.startsWith(PUBLISHED_LINE_PREFIX) && !line.includes('(dry run)'));
};

/**
 * What the session did: the directory the last run of plan.ts or fetch-state.ts handed
 * out, and whether publish.ts published after that.
 */
const readTranscript = (transcript: string): { directory: string | null | undefined; published: boolean } => {
  // The calls of each script by the id of the tool use, which is what its result refers to.
  const startCalls = new Set<string>();
  const publishCalls = new Set<string>();
  let directory: string | null | undefined;
  let published = false;
  for (const line of transcript.split('\n')) {
    // Most lines are about none of the scripts, and parsing every line of a long transcript is slow.
    if (![...START_SCRIPTS, PUBLISH_SCRIPT, 'sessionDirectory', PUBLISHED_LINE_PREFIX].some((text) => line.includes(text))) {
      continue;
    }
    for (const block of blocksOf(line)) {
      // Whichever tool ran the command: the shell tool has another name on Windows.
      if (block['type'] === 'tool_use' && typeof block['id'] === 'string') {
        const command = isRecord(block['input']) ? block['input']['command'] : undefined;
        if (typeof command !== 'string') {
          continue;
        }
        if (START_SCRIPTS.some((script) => runs(command, script))) {
          startCalls.add(block['id']);
        }
        if (runs(command, PUBLISH_SCRIPT)) {
          publishCalls.add(block['id']);
        }
      } else if (block['type'] === 'tool_result' && typeof block['tool_use_id'] === 'string') {
        const output = textOf(block['content']);
        if (startCalls.has(block['tool_use_id'])) {
          // A run that failed printed no directory, and the one before it still counts.
          const handedOut = parseSessionDirectory(output);
          if (handedOut !== undefined) {
            directory = handedOut;
            published = false;
          }
        }
        if (publishCalls.has(block['tool_use_id']) && isPublished(output)) {
          published = true;
        }
      }
    }
  }
  return { directory, published };
};

/**
 * What is left to do in a session, or `undefined` when it is finished.
 */
const whatIsLeft = (session: Session, directory: string, published: boolean): string | undefined => {
  const pending = session.actions.filter((action) => action.status === 'pending').map((action) => `${action.id} (${action.type})`);
  if (0 < pending.length) {
    return `These actions are not prepared yet: ${pending.join(', ')}. Prepare each with work.ts (begin, then verify for one that opens a pull request, then end), or give it up with "work.ts abandon" and the reason.`;
  }
  if (session.kind === 'fix' && session.actions.length === 0) {
    return 'No decision was recorded for the pull request. Find out why its checks failed, then record the decision with decide.ts.';
  }
  if (session.publish === 'skill' && 0 < session.actions.length && !published) {
    return session.kind === 'fix'
      ? `Every action is prepared, but nothing was published. Run publish.ts on ${directory}, with --pull-request and the pull request the skill was run for.`
      : `Every action is prepared, but nothing was published. Run publish.ts on ${directory}.`;
  }
  return undefined;
};

/**
 * What the hook keeps in the directory of the session: how many stops it blocked, and how
 * long the transcript was at the last one, to tell what happened since.
 */
const readBlocks = (file: string): { blocks: number; transcriptLength: number } => {
  try {
    const [blocks = Number.NaN, transcriptLength = Number.NaN] = readFileSync(file, 'utf8').split(' ').map(Number);
    if (Number.isInteger(blocks) && 0 <= blocks && Number.isInteger(transcriptLength) && 0 <= transcriptLength) {
      return { blocks, transcriptLength };
    }
  } catch {
    // Nothing was blocked yet.
  }
  return { blocks: 0, transcriptLength: 0 };
};

const hasToolUse = (transcript: string): boolean => {
  return transcript.split('\n').some((line) => {
    return line.includes('"tool_use"') && blocksOf(line).some((block) => block['type'] === 'tool_use');
  });
};

const main = (): void => {
  const input: unknown = JSON.parse(readFileSync(0, 'utf8'));
  const transcriptPath = isRecord(input) ? input['transcript_path'] : undefined;
  if (!isRecord(input) || typeof transcriptPath !== 'string') {
    return;
  }

  const transcript = readFileSync(transcriptPath, 'utf8');
  const { directory, published } = readTranscript(transcript);
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || !isDirectory(directory)) {
    return;
  }
  const session = readSession(directory);
  const left = whatIsLeft(session, directory, published);
  if (left === undefined) {
    return;
  }

  const blocksFile = path.join(directory, STOP_BLOCKS_FILE_NAME);
  const { blocks, transcriptLength } = readBlocks(blocksFile);
  if (MAX_BLOCKS <= blocks) {
    return;
  }
  // Claude is going on because a stop was blocked, and has used no tool since this hook
  // blocked one: it answered instead of going on, and asking again would get the same answer.
  if (input['stop_hook_active'] === true && 0 < blocks && !hasToolUse(transcript.slice(transcriptLength))) {
    return;
  }
  // Written before the stop is blocked: if the count cannot be kept, blocking could repeat without end.
  writeFileSync(blocksFile, `${blocks + 1} ${transcript.length}`);

  process.stdout.write(`${JSON.stringify({
    decision: 'block',
    reason: [
      `This session started work with the dependency-updater plugin in ${directory} and has not finished it. This check runs whenever the turn ends in that state, and cannot tell why it ended.`,
      left,
      'If you ended the turn after a command, a check or a subagent reported: that report is not the end of the skill. Go on from where you stopped, in this turn.',
      session.publish === 'caller'
        // Something else publishes the session, such as a job in CI, where a turn that ends is the end of the session.
        ? 'Otherwise do not publish anything because of this message. Nothing wakes this session once it ends its turn: if a subagent or a command is still running in the background, its result will not arrive. Do not wait for it by ending the turn. Give up the action that needs it with "work.ts abandon", and say in the reason that it ran in the background, which CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 in the environment of the job prevents. If the skill told you to stop, or if the work cannot be done, say why in one sentence and stop.'
        : 'Otherwise do not publish anything because of this message. If a subagent or a command is still running in the background, say that you are waiting for it and stop: you go on when it arrives. If the skill told you to stop, if you need an answer from the user, or if the work cannot be done, say why in one sentence and stop.',
    ].join('\n\n'),
  })}\n`);
};

try {
  main();
} catch {
  // See the note at the top: a failure lets the stop through.
}
