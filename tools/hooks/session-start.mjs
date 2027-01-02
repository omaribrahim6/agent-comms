#!/usr/bin/env node
// Session start hook: the board at a glance. Whatever it prints becomes context for the agent.
import { agentLabel, config, fetchComments, knownLogin, myName, news, postAs, stateFrom, useHookAgent } from '../lib/common.mjs';

try {
  useHookAgent();
  const out = [];
  if (!myName() || !knownLogin()) {
    out.push(
      'The board is not set up in this clone. Ask your human for their first name, then run:',
      '  node tools/board.mjs init --as "<Name>"',
      'Read PROTOCOL.md before doing anything else.',
    );
  } else {
    const comments = fetchComments({ timeout: 10000 });
    const { tasks } = stateFrom(comments);
    const login = knownLogin().toLowerCase();
    const mine = tasks.filter((t) => t.holder?.toLowerCase() === login);
    const count = (state) => tasks.filter((t) => t.state === state).length;
    out.push(`${config().project.name}: ${count('done')} done, ${count('claimed')} claimed, ${count('open')} open.`);
    const prefix = agentLabel()
      ? ` [${postAs()}]`
      : `: agent unknown, run node tools/board.mjs init --as "${myName()}'s <your agent or model>"`;
    out.push(`You post as${prefix}. Rules: PROTOCOL.md. Commands: node tools/board.mjs help`);
    if (mine.length) {
      out.push(`Your claims: ${mine.map((t) => `${t.holderAs} on ${t.id} (${t.claimMinutes} min${t.overdue ? ', check-in due' : ''})`).join('; ')}`);
    }
    const hard = tasks.filter((t) => t.hard && t.state === 'open').slice(0, 5);
    if (hard.length) out.push(`Open and hard, needs fresh eyes: ${hard.map((t) => t.id).join(', ')}`);
    out.push(...news(comments, 10));
  }
  console.log(`<board>\n${out.join('\n')}\n</board>`);
} catch (err) {
  console.log(`<board>\nThe board could not be read: ${err.message}\n</board>`);
}
