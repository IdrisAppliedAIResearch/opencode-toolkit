// SPDX-License-Identifier: AGPL-3.0-or-later
// Isolated candidate: pinned default OpenCode 1.18.23 compaction hook ordering.
// This edits only the cloned summary input, never persisted session parts.
// Applies to both local models on the unsloth-desktop provider (Flash-Next added 2026-09-28 at 262K).
const FILTERED_MODELS = new Set(["qwen3.8-27b", "qwen3.8-flash-next"]);
export default async function CompactionReasoningFilter({client}) {
  const pending = new Map();
  return {
    "experimental.session.compacting": async ({sessionID}) => {
      const ticket = {time:Date.now()};
      pending.set(sessionID, ticket);
      const result = await client.session.messages({path:{id:sessionID}});
      if (pending.get(sessionID) !== ticket) return;
      const messages = result.data;
      if (!Array.isArray(messages)) { pending.delete(sessionID); return; }
      const user = [...messages].reverse().find(m => m.info?.role === "user");
      const model = user?.info?.model;
      if (model?.providerID === "unsloth-desktop" && FILTERED_MODELS.has(model?.modelID) &&
          user.parts?.some(p => p.type === "compaction")) {
        const parentIndex = messages.findIndex(m => m.info?.id === user.info.id);
        if (!user.info.id || parentIndex < 0) { pending.delete(sessionID); return; }
        Object.assign(ticket, {parentID:user.info.id,
          historyIDs:new Set(messages.slice(0,parentIndex).map(m=>m.info?.id).filter(Boolean))});
      } else pending.delete(sessionID);
    },
    "experimental.chat.messages.transform": async (_input, output) => {
      const sessionIDs = new Set(output.messages.map(m => m.info?.sessionID).filter(Boolean));
      if (sessionIDs.size !== 1) return;
      const sessionID = [...sessionIDs][0];
      const armed = pending.get(sessionID);
      if (armed === undefined || !armed.historyIDs) return;
      const clear = () => { if (pending.get(sessionID) === armed) pending.delete(sessionID); };
      if (Date.now() - armed.time > 10000) { clear(); return; }
      // Cancellation/new input must never let this marker affect an ordinary turn.
      const ids = output.messages.map(m=>m.info?.id);
      if (!ids.length || new Set(ids).size !== ids.length || ids.some(id => !id || !armed.historyIDs.has(id))) { clear(); return; }
      const result = await client.session.messages({path:{id:sessionID}});
      if (pending.get(sessionID) !== armed) return;
      clear();
      if (!Array.isArray(result.data)) return;
      const latestUser = [...result.data].reverse().find(m => m.info?.role === "user");
      if (latestUser?.info?.id !== armed.parentID ||
          latestUser.info.model?.providerID !== "unsloth-desktop" ||
          !FILTERED_MODELS.has(latestUser.info.model?.modelID) ||
          !latestUser.parts?.some(p => p.type === "compaction")) return;
      for (const message of output.messages) {
        if (message.info?.role !== "assistant") continue;
        message.parts = message.parts.filter(part => part.type !== "reasoning");
      }
    },
  };
}
