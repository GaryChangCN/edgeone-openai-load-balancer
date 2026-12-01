// Preserve upstream bytes. Parse only SSE envelopes, never inspect generated text.
export function createEventParser(maxFrameBytes = 256 * 1024) {
  const decoder = new TextDecoder();
  let pending = '', oversized = false;
  return chunk => {
    pending += decoder.decode(chunk, { stream: true });
    const events = [];
    let match;
    while ((match = /\r\n\r\n|\n\n|\r\r/.exec(pending))) {
      const frame = pending.slice(0, match.index);
      pending = pending.slice(match.index + match[0].length);
      if (oversized || frame.length > maxFrameBytes) { oversized = false; events.push({ type: '__unparsed__' }); continue; }
      const lines = frame.split(/\r\n|\r|\n/);
      const data = lines.filter(x => x.startsWith('data:')).map(x => x.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue; // SSE heartbeat/comments.
      try { events.push(JSON.parse(data)); } catch { events.push({ type: '__unparsed__' }); }
    }
    if (pending.length > maxFrameBytes) { pending = pending.slice(-3); oversized = true; events.push({ type: '__unparsed__' }); }
    return events;
  };
}

export function eventError(event) {
  if (event?.type === 'response.failed') return event.response?.error;
  if (event?.type === 'error' || event?.error) return event.error || event;
  return null;
}

// Only lifecycle metadata may be held back. Any output/tool event commits the
// stream and forbids replay, even when a quota error follows in the same chunk.
const PRELUDE = new Set(['response.created', 'response.in_progress', 'response.queued']);
export async function inspectQuotaStream(response, {
  isQuota, onLateQuota, preludeTimeoutMs = 20000, maxPreludeBytes = 65536,
}) {
  if (!response.body) return { response };
  const reader = response.body.getReader(), parse = createEventParser();
  const chunks = [];
  let size = 0, committed = false, ended = false, pendingRead, quotaObserved = false;
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), preludeTimeoutMs); });
  const process = async (chunk, allowReplay) => {
    for (const event of parse(chunk)) {
      const error = eventError(event);
      if (isQuota(error) && !quotaObserved) {
        quotaObserved = true;
        if (allowReplay && !committed) return error;
        // Already generated/emitted output: mark globally, but never replay.
        try { await onLateQuota(error); } catch { /* caller logs storage failures */ }
      }
      if (!PRELUDE.has(event?.type)) committed = true;
    }
    return null;
  };
  try {
    while (!committed && size < maxPreludeBytes) {
      pendingRead = reader.read();
      const result = await Promise.race([pendingRead, deadline]);
      if (result.timedOut) { committed = true; break; }
      pendingRead = undefined;
      if (result.done) { ended = true; break; }
      chunks.push(result.value); size += result.value.byteLength;
      const quota = await process(result.value, true);
      if (quota) { await reader.cancel().catch(() => {}); return { quota }; }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
  // From here bytes may reach the client; all later failures are non-replayable.
  committed = true;
  const body = new ReadableStream({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); if (ended) controller.close(); },
    async pull(controller) {
      if (ended) return;
      try {
        const result = await (pendingRead || reader.read()); pendingRead = undefined;
        if (result.done) { ended = true; controller.close(); return; }
        await process(result.value, false);
        controller.enqueue(result.value);
      } catch (error) { ended = true; controller.error(error); await reader.cancel().catch(() => {}); }
    },
    cancel(reason) { ended = true; return reader.cancel(reason); },
  });
  return { response: new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers }) };
}
