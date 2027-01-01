import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Where Gemini is installed: for everyone on this Mac or only for this user. */
export const findGeminiApp = ({ home = homedir(), exists = existsSync } = {}) => {
  const shared = '/Applications/Gemini.app', own = join(home, 'Applications/Gemini.app');
  return !exists(shared) && exists(own) ? own : shared;
};

export const GEMINI_APP_PATH = findGeminiApp();
