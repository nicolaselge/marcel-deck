// The order of the messages of a session. Before it goes out, a message waits for an async step (the name finder), and
// the messages of one session must still go out in the order they were sent.
// A message waits for the previous one to be handed over, never for the end of the turn it starts: a message sent while
// Claude works must reach the open input, or the queue, at once.

/**
 * prepare(s, text): the async step. deliver(s, text): hands the message over; its promise may last a whole turn.
 * starting: session id -> promise of a turn that starts but cannot take messages yet.
 * The returned function gives the promise of `deliver`, so the sender still sees its error.
 */
export function orderedSender({ prepare, deliver, starting }) {
  const chains = new Map();
  return function sendMessage(s, text) {
    const prev = chains.get(s.id) || Promise.resolve();
    // `turn` is wrapped in an object: a bare promise would make the chain wait for the whole turn.
    const handed = prev.then(() => prepare(s, text)).then(async () => {
      while (starting.has(s.id)) await starting.get(s.id);
      return { turn: deliver(s, text) };
    });
    const tail = handed.then(() => {}, () => {});
    chains.set(s.id, tail);
    tail.then(() => { if (chains.get(s.id) === tail) chains.delete(s.id); });
    return handed.then(x => x.turn);
  };
}
