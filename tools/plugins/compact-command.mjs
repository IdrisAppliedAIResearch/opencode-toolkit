// SPDX-License-Identifier: AGPL-3.0-or-later
const COMMAND = "compact";
const CONFIRM = "Session compacted. Reply with one short sentence confirming, and do not add new work.";

export default async function CompactCommand({ client, directory }) {
  return {
    "command.execute.before": async ({ command, sessionID }, output) => {
      if (command !== COMMAND) return;

      const listed = await client.session.messages({
        path: { id: sessionID },
        query: { directory, limit: 1 },
      });
      const messages = Array.isArray(listed.data) ? listed.data : [];
      const last = messages.at(-1)?.info;
      const model = last?.role === "user"
        ? last.model
        : last && { providerID: last.providerID, modelID: last.modelID };

      const providerID = model?.providerID;
      const modelID = model?.modelID ?? model?.id;
      if (!providerID || !modelID) {
        throw new Error("Compact command: the session has no model to summarize with.");
      }

      await client.session.summarize({
        path: { id: sessionID },
        body: { providerID, modelID },
        query: { directory },
      });

      output.parts = [{ type: "text", text: CONFIRM }];
    },
  };
}
