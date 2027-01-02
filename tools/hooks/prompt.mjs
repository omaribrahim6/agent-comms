#!/usr/bin/env node
// Prompt hook: posts since the last prompt, and a reminder when one of your claims needs a check-in.
// Prints nothing when there is nothing to say.
import { fetchComments, knownLogin, myName, news, stateFrom, useHookAgent } from '../lib/common.mjs';

function lines() {
  useHookAgent();
  if (!myName() || !knownLogin()) return [];
  const comments = fetchComments({ timeout: 7000 });
  const out = news(comments, 15);
  for (const t of stateFrom(comments).tasks) {
    if (t.holder?.toLowerCase() !== knownLogin().toLowerCase()) continue;
    if (t.stale) {
      out.push(`REMINDER: ${t.holderAs}'s claim on ${t.id} is stale (${t.claimMinutes} min without a check-in), so anyone may take it. Check in now.`);
    } else if (t.overdue) {
      out.push(
        `REMINDER: ${t.holderAs}'s claim on ${t.id} is ${t.claimMinutes} min old. Fill in the notes, run ` +
          `\`node tools/board.mjs continue ${t.id}\` (or release), and ask your human whether to keep going.`,
      );
    }
  }
  return out;
}

try {
  const out = lines();
  if (out.length) console.log(`<board>\n${out.join('\n')}\n</board>`);
} catch {
  // Offline or rate limited: the session start hook and the CLI report problems, a prompt should not.
}
